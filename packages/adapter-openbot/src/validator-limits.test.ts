import { Inflate, zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import {
  exportFromOpenBotZip,
  OPENBOT_IMPORT_FORMAT,
  OPENBOT_IMPORT_MANIFEST,
  OPENBOT_IMPORT_VERSION,
  OPENBOT_MAX_AVATAR_BYTES,
  OPENBOT_MAX_ZIP_ENTRIES,
  OPENBOT_MAX_ZIP_ENTRY_BYTES,
  OPENBOT_MAX_ZIP_TOTAL_BYTES,
  OPENBOT_TRANSFER_FORMAT,
  OPENBOT_TRANSFER_MANIFEST,
  OPENBOT_TRANSFER_VERSION,
  OPENBOT_VALIDATOR_LIMITS,
  validateOpenBotImportZip,
} from "./index.js";

const enc = new TextEncoder();

function makeNoise(bytes: number, seed = 0x12345678): Uint8Array {
  const out = new Uint8Array(bytes);
  let x = seed | 0;
  for (let i = 0; i < bytes; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) | 0;
    out[i] = x >>> 24;
  }
  return out;
}

function makeTransferManifest(agentKey = "bot-one"): Uint8Array {
  return enc.encode(
    JSON.stringify({
      format: OPENBOT_TRANSFER_FORMAT,
      version: OPENBOT_TRANSFER_VERSION,
      source: { app: "OpenBot", appVersion: "0.95.0", exportedAt: "2026-12-22T00:00:00.000Z" },
      agents: [{ key: agentKey, name: "Bot One", skills: [], files: null, routines: [], memories: [] }],
      channels: [],
    }),
  );
}

function makeImportManifest(
  overrides?: Partial<{
    key: string;
    skills: string[];
    avatar: string | null;
    pad: string;
  }>,
): Uint8Array {
  const key = overrides?.key ?? "bot-one";
  return enc.encode(
    JSON.stringify({
      format: OPENBOT_IMPORT_FORMAT,
      version: OPENBOT_IMPORT_VERSION,
      source: { app: "arbory", exportedAt: "2026-12-22T00:00:00.000Z" },
      agents: [
        {
          key,
          name: "Bot One",
          title: "",
          description: "Synthetic test agent.",
          avatar: overrides?.avatar ?? null,
          skills: overrides?.skills ?? [],
          files: null,
          routines: [],
          memories: [],
        },
      ],
      channels: [],
      ...(overrides?.pad ? { pad: overrides.pad } : {}),
    }),
  );
}

function findEocdOffset(zipBytes: Uint8Array): number {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  for (let i = zipBytes.length - 22; i >= Math.max(0, zipBytes.length - 65_557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) return i;
  }
  throw new Error("EOCD not found");
}

function findCdEntryOffset(zipBytes: Uint8Array, entryName: string): number {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const decoder = new TextDecoder();
  const eocd = findEocdOffset(zipBytes);
  const cdSize = view.getUint32(eocd + 12, true);
  let cursor = view.getUint32(eocd + 16, true);
  const cdEnd = cursor + cdSize;
  while (cursor + 46 <= cdEnd) {
    if (view.getUint32(cursor, true) !== 0x02014b50) break;
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const name = decoder.decode(zipBytes.subarray(cursor + 46, cursor + 46 + nameLen));
    if (name === entryName) return cursor;
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error(`Central directory entry not found: ${entryName}`);
}

describe("validateOpenBotImportZip — OpenBot v0.95.0 limits and streaming reader", () => {
  it("accepts a transfer archive with a 25 MiB noise asset and does not retain it in memory", () => {
    const assetBytes = 25 * 1024 * 1024;
    const bigNoise = makeNoise(assetBytes, 0xabcdef01);
    const deflatedNoise = makeNoise(512 * 1024, 0x2468ace0);
    const zip = zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: makeTransferManifest(),
      "agents/bot-one/workspace/large.bin": [bigNoise, { level: 0 }],
      "agents/bot-one/workspace/mid.bin": [deflatedNoise, { level: 1 }],
    });

    let maxInflateChunk = 0;
    let maxAllocated = 0;
    let maxSliced = 0;

    const origPush = Inflate.prototype.push;
    const pushSpy = vi.spyOn(Inflate.prototype, "push").mockImplementation(function (
      this: Inflate,
      chunk: Uint8Array,
      final?: boolean,
    ) {
      if (chunk.byteLength > maxInflateChunk) maxInflateChunk = chunk.byteLength;
      return origPush.call(this, chunk, final);
    });

    const OrigUint8Array = globalThis.Uint8Array;
    const ProxiedUint8Array = new Proxy(OrigUint8Array, {
      construct(target, args, newTarget) {
        if (typeof args[0] === "number" && args[0] > maxAllocated) {
          maxAllocated = args[0];
        }
        return Reflect.construct(target, args, newTarget);
      },
    });
    const origSlice = OrigUint8Array.prototype.slice;
    const sliceSpy = vi.spyOn(OrigUint8Array.prototype, "slice").mockImplementation(function (
      this: Uint8Array,
      start?: number,
      end?: number,
    ) {
      const res = origSlice.call(this, start, end);
      if (res.byteLength > maxSliced) maxSliced = res.byteLength;
      return res;
    });

    try {
      globalThis.Uint8Array = ProxiedUint8Array;
      const result = validateOpenBotImportZip(zip);
      expect(result).toEqual({ valid: true, errors: [] });
    } finally {
      globalThis.Uint8Array = OrigUint8Array;
      pushSpy.mockRestore();
      sliceSpy.mockRestore();
    }

    expect(maxInflateChunk).toBeGreaterThan(0);
    expect(maxInflateChunk).toBeLessThanOrEqual(16 * 1024);
    expect(maxAllocated).toBeLessThan(1024 * 1024);
    expect(maxSliced).toBeLessThan(1024 * 1024);
  });

  it("accepts a transfer archive with 6,000 small files", () => {
    const entries: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = {
      [OPENBOT_TRANSFER_MANIFEST]: makeTransferManifest(),
    };
    const content = enc.encode("x");
    for (let i = 0; i < 6_000; i++) {
      entries[`agents/bot-one/workspace/f-${i}.txt`] = [content, { level: 0 }];
    }
    const zip = zipSync(entries);
    expect(validateOpenBotImportZip(zip)).toEqual({ valid: true, errors: [] });
  });

  it("keeps exportFromOpenBotZip reader limits unchanged (10 MiB + 1, 50 MiB total, 5,000 entries)", () => {
    // 1. Entry > 10 MiB
    const overEntry = zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: makeTransferManifest(),
      "agents/bot-one/workspace/too-big.bin": [makeNoise(OPENBOT_MAX_ZIP_ENTRY_BYTES + 1, 1), { level: 0 }],
    });
    expect(() => exportFromOpenBotZip(overEntry)).toThrow(new RegExp(String(OPENBOT_MAX_ZIP_ENTRY_BYTES)));

    // 2. Total > 50 MiB with each entry <= 10 MiB
    const chunk = makeNoise(9 * 1024 * 1024, 2);
    const overTotalEntries: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = {
      [OPENBOT_TRANSFER_MANIFEST]: makeTransferManifest(),
    };
    for (let i = 0; i < 6; i++) {
      overTotalEntries[`agents/bot-one/workspace/part-${i}.bin`] = [chunk, { level: 0 }];
    }
    const overTotal = zipSync(overTotalEntries);
    expect(() => exportFromOpenBotZip(overTotal)).toThrow(new RegExp(String(OPENBOT_MAX_ZIP_TOTAL_BYTES)));

    // 3. Entries > 5,000
    const manyEntries: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = {
      [OPENBOT_TRANSFER_MANIFEST]: makeTransferManifest(),
    };
    const oneByte = enc.encode("a");
    for (let i = 0; i < OPENBOT_MAX_ZIP_ENTRIES + 5; i++) {
      manyEntries[`agents/bot-one/workspace/e-${i}.txt`] = [oneByte, { level: 0 }];
    }
    const tooMany = zipSync(manyEntries);
    expect(() => exportFromOpenBotZip(tooMany)).toThrow(new RegExp(String(OPENBOT_MAX_ZIP_ENTRIES)));
  });

  it("refuses ratio bombs, total > 4 GiB - 1, size mismatches, corrupt entries, unsupported methods, unsafe paths, symlinks, and ZIP64", () => {
    // 1. Compression ratio bomb (> 200:1)
    const bombZip = zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: makeTransferManifest(),
      "agents/bot-one/workspace/bomb.txt": new Uint8Array(2 * 1024 * 1024),
    });
    expect(validateOpenBotImportZip(bombZip).valid).toBe(false);
    expect(validateOpenBotImportZip(bombZip).errors[0]).toMatch(/compression ratio/i);

    // 2. Central directory total > 4 GiB - 1 (patched headers, tiny archive)
    const smallForTotal = zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: makeTransferManifest(),
      "agents/bot-one/workspace/a.bin": [makeNoise(150_000, 10), { level: 0 }],
      "agents/bot-one/workspace/b.bin": [makeNoise(150_000, 11), { level: 0 }],
    });
    // Actually patch compressedSize high enough too so ratio check passes (2_200_000_000 / 20_000_000 = 110 < 200)
    const totalView = new DataView(smallForTotal.buffer, smallForTotal.byteOffset, smallForTotal.byteLength);
    for (const name of ["agents/bot-one/workspace/a.bin", "agents/bot-one/workspace/b.bin"]) {
      const cd = findCdEntryOffset(smallForTotal, name);
      totalView.setUint32(cd + 20, 20_000_000, true);
      totalView.setUint32(cd + 24, 2_200_000_000, true);
    }
    const overTotalRes = validateOpenBotImportZip(smallForTotal);
    expect(overTotalRes.valid).toBe(false);
    expect(overTotalRes.errors[0]).toMatch(new RegExp(String(OPENBOT_VALIDATOR_LIMITS.maxTotalBytes)));

    // 3. Entry unpacks to MORE bytes than it declares (patched declared uncompressedSize smaller)
    const expandsMore = zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: makeTransferManifest(),
      "agents/bot-one/workspace/payload.txt": [enc.encode("abcdefghij".repeat(50)), { level: 6 }],
    });
    const moreView = new DataView(expandsMore.buffer, expandsMore.byteOffset, expandsMore.byteLength);
    moreView.setUint32(findCdEntryOffset(expandsMore, "agents/bot-one/workspace/payload.txt") + 24, 10, true);
    const moreRes = validateOpenBotImportZip(expandsMore);
    expect(moreRes.valid).toBe(false);
    expect(moreRes.errors[0]).toMatch(/declared size/i);

    // 4. Entry unpacks to FEWER bytes than it declares (patched declared uncompressedSize larger)
    const expandsLess = zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: makeTransferManifest(),
      "agents/bot-one/workspace/payload.txt": [enc.encode("abcdefghij".repeat(50)), { level: 6 }],
    });
    const lessView = new DataView(expandsLess.buffer, expandsLess.byteOffset, expandsLess.byteLength);
    lessView.setUint32(findCdEntryOffset(expandsLess, "agents/bot-one/workspace/payload.txt") + 24, 5_000, true);
    const lessRes = validateOpenBotImportZip(expandsLess);
    expect(lessRes.valid).toBe(false);
    expect(lessRes.errors[0]).toMatch(/declared/i);

    // 5. Damaged deflate entry
    const damaged = zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: makeTransferManifest(),
      "agents/bot-one/workspace/corrupt.txt": [enc.encode("this payload will be corrupted!".repeat(10)), { level: 9 }],
    });
    const damagedView = new DataView(damaged.buffer, damaged.byteOffset, damaged.byteLength);
    const corruptCd = findCdEntryOffset(damaged, "agents/bot-one/workspace/corrupt.txt");
    const lh = damagedView.getUint32(corruptCd + 42, true);
    const dataStart = lh + 30 + damagedView.getUint16(lh + 26, true) + damagedView.getUint16(lh + 28, true);
    for (let i = 0; i < 8; i++) damaged[dataStart + i] = 0xff;
    expect(validateOpenBotImportZip(damaged).valid).toBe(false);

    // 6. Unsupported compression method (method 12 in both CD and local header)
    const badMethod = zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: makeTransferManifest(),
      "agents/bot-one/workspace/data.txt": [enc.encode("hello"), { level: 0 }],
    });
    const methodView = new DataView(badMethod.buffer, badMethod.byteOffset, badMethod.byteLength);
    const methodCd = findCdEntryOffset(badMethod, "agents/bot-one/workspace/data.txt");
    const methodLh = methodView.getUint32(methodCd + 42, true);
    methodView.setUint16(methodCd + 10, 12, true);
    methodView.setUint16(methodLh + 8, 12, true);
    const methodRes = validateOpenBotImportZip(badMethod);
    expect(methodRes.valid).toBe(false);
    expect(methodRes.errors[0]).toMatch(/compression method/i);

    // 7. Unsafe path
    const unsafeZip = zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: makeTransferManifest(),
      "../escape.txt": enc.encode("no"),
    });
    expect(validateOpenBotImportZip(unsafeZip).valid).toBe(false);

    // 8. Symlink entry
    const symlinkZip = zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: makeTransferManifest(),
      "agents/bot-one/workspace/link.md": [enc.encode("/etc/passwd"), { os: 3, attrs: 0o120777 << 16 }],
    });
    const symlinkRes = validateOpenBotImportZip(symlinkZip);
    expect(symlinkRes.valid).toBe(false);
    expect(symlinkRes.errors[0]).toMatch(/symlink/i);

    // 9. ZIP64 markers (EOCD entry count, EOCD cdSize, CD uncompressedSize, CD localHeaderOffset)
    const baseZip = zipSync({ [OPENBOT_TRANSFER_MANIFEST]: makeTransferManifest() });

    const zip64EocdEntries = new Uint8Array(baseZip);
    new DataView(zip64EocdEntries.buffer).setUint16(findEocdOffset(zip64EocdEntries) + 10, 0xffff, true);
    expect(validateOpenBotImportZip(zip64EocdEntries).errors[0]).toMatch(/ZIP64/i);

    const zip64EocdCdSize = new Uint8Array(baseZip);
    new DataView(zip64EocdCdSize.buffer).setUint32(findEocdOffset(zip64EocdCdSize) + 12, 0xffffffff, true);
    expect(validateOpenBotImportZip(zip64EocdCdSize).errors[0]).toMatch(/ZIP64/i);

    const zip64EntrySize = new Uint8Array(baseZip);
    new DataView(zip64EntrySize.buffer).setUint32(
      findCdEntryOffset(zip64EntrySize, OPENBOT_TRANSFER_MANIFEST) + 24,
      0xffffffff,
      true,
    );
    expect(validateOpenBotImportZip(zip64EntrySize).errors[0]).toMatch(/ZIP64/i);

    const zip64LocalOffset = new Uint8Array(baseZip);
    new DataView(zip64LocalOffset.buffer).setUint32(
      findCdEntryOffset(zip64LocalOffset, OPENBOT_TRANSFER_MANIFEST) + 42,
      0xffffffff,
      true,
    );
    expect(validateOpenBotImportZip(zip64LocalOffset).errors[0]).toMatch(/ZIP64/i);
  });

  it("refuses manifests over 64 MiB, SKILL.md over 10 MiB, and avatars over 512 KiB, naming the limit", () => {
    // Manifest > 64 MiB: patch declared uncompressedSize; compressedSize ~340 KiB keeps ratio < 200:1
    const bigManifestZip = zipSync({
      [OPENBOT_IMPORT_MANIFEST]: [makeImportManifest(), { level: 0 }],
    });
    const manView = new DataView(bigManifestZip.buffer, bigManifestZip.byteOffset, bigManifestZip.byteLength);
    const manCd = findCdEntryOffset(bigManifestZip, OPENBOT_IMPORT_MANIFEST);
    manView.setUint32(manCd + 20, 350 * 1024, true);
    manView.setUint32(manCd + 24, OPENBOT_VALIDATOR_LIMITS.manifestMaxBytes + 1, true);
    const manRes = validateOpenBotImportZip(bigManifestZip);
    expect(manRes.valid).toBe(false);
    expect(manRes.errors[0]).toMatch(new RegExp(String(OPENBOT_VALIDATOR_LIMITS.manifestMaxBytes)));

    // SKILL.md > 10 MiB: real stored entry so verifyRemaining passes and only the skill-limit error is reported
    const skillPath = "agents/bot-one/skills/s1/SKILL.md";
    const skillHeader = enc.encode("---\nname: s1\ndescription: d\n---\n");
    const bigSkillMd = makeNoise(OPENBOT_VALIDATOR_LIMITS.skillMaxBytes + 1, 0x7777);
    bigSkillMd.set(skillHeader, 0);
    const bigSkillZip = zipSync({
      [OPENBOT_IMPORT_MANIFEST]: makeImportManifest({ skills: ["agents/bot-one/skills/s1"] }),
      [skillPath]: [bigSkillMd, { level: 0 }],
    });
    const skillRes = validateOpenBotImportZip(bigSkillZip);
    expect(skillRes.valid).toBe(false);
    expect(skillRes.errors).toEqual([
      `Agent bot-one skill "agents/bot-one/skills/s1" is larger than OpenBot accepts (${OPENBOT_VALIDATOR_LIMITS.skillMaxFiles} files, 10 MiB)`,
    ]);

    // Avatar > 512 KiB: existing avatar error text preserved
    const bigAvatar = new Uint8Array(OPENBOT_MAX_AVATAR_BYTES + 1);
    bigAvatar.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const bigAvatarZip = zipSync({
      [OPENBOT_IMPORT_MANIFEST]: makeImportManifest({ avatar: "agents/bot-one/avatar.png" }),
      "agents/bot-one/avatar.png": [bigAvatar, { level: 0 }],
    });
    const avatarRes = validateOpenBotImportZip(bigAvatarZip);
    expect(avatarRes.valid).toBe(false);
    expect(avatarRes.errors[0]).toMatch(/512 KiB/);
  });

  it("still validates a wrapped openbot-import.json archive", () => {
    const wrapped = zipSync({
      "wrapper/openbot-import.json": makeImportManifest({ skills: ["agents/bot-one/skills/s1"] }),
      "wrapper/agents/bot-one/skills/s1/SKILL.md": enc.encode("---\nname: s1\ndescription: valid skill\n---\n"),
      "wrapper/agents/bot-one/workspace/note.txt": enc.encode("hello"),
    });
    expect(validateOpenBotImportZip(wrapped)).toEqual({ valid: true, errors: [] });
  });

  it("checks every physical entry when an archive has duplicate entry names", () => {
    const concatZips = (zipA: Uint8Array, zipB: Uint8Array): Uint8Array => {
      const viewA = new DataView(zipA.buffer, zipA.byteOffset, zipA.byteLength);
      const viewB = new DataView(zipB.buffer, zipB.byteOffset, zipB.byteLength);
      const eocdA = findEocdOffset(zipA);
      const eocdB = findEocdOffset(zipB);
      const countA = viewA.getUint16(eocdA + 10, true);
      const cdSizeA = viewA.getUint32(eocdA + 12, true);
      const cdOffsetA = viewA.getUint32(eocdA + 16, true);
      const countB = viewB.getUint16(eocdB + 10, true);
      const cdSizeB = viewB.getUint32(eocdB + 12, true);
      const cdOffsetB = viewB.getUint32(eocdB + 16, true);

      const out = new Uint8Array(cdOffsetA + cdOffsetB + cdSizeA + cdSizeB + 22);
      out.set(zipA.subarray(0, cdOffsetA), 0);
      out.set(zipB.subarray(0, cdOffsetB), cdOffsetA);
      out.set(zipA.subarray(cdOffsetA, cdOffsetA + cdSizeA), cdOffsetA + cdOffsetB);
      const cdBStart = cdOffsetA + cdOffsetB + cdSizeA;
      out.set(zipB.subarray(cdOffsetB, cdOffsetB + cdSizeB), cdBStart);

      const outView = new DataView(out.buffer);
      let cursor = cdBStart;
      const cdBEnd = cdBStart + cdSizeB;
      while (cursor + 46 <= cdBEnd) {
        const nameLen = outView.getUint16(cursor + 28, true);
        const extraLen = outView.getUint16(cursor + 30, true);
        const commentLen = outView.getUint16(cursor + 32, true);
        outView.setUint32(cursor + 42, outView.getUint32(cursor + 42, true) + cdOffsetA, true);
        cursor += 46 + nameLen + extraLen + commentLen;
      }

      const eocdStart = cdBStart + cdSizeB;
      out.set(zipA.subarray(eocdA, eocdA + 22), eocdStart);
      outView.setUint16(eocdStart + 8, countA + countB, true);
      outView.setUint16(eocdStart + 10, countA + countB, true);
      outView.setUint32(eocdStart + 12, cdSizeA + cdSizeB, true);
      outView.setUint32(eocdStart + 16, cdOffsetA + cdOffsetB, true);
      return out;
    };

    const dupName = "agents/bot-one/workspace/dup.txt";
    const first = zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: makeTransferManifest(),
      [dupName]: [enc.encode("first copy"), { level: 0 }],
    });
    const second = zipSync({
      [dupName]: [enc.encode("second copy"), { level: 0 }],
    });

    const validDup = concatZips(first, second);
    expect(validateOpenBotImportZip(validDup)).toEqual({ valid: true, errors: [] });

    const badFirst = new Uint8Array(validDup);
    const badView = new DataView(badFirst.buffer);
    const firstCd = findCdEntryOffset(badFirst, dupName);
    const firstLh = badView.getUint32(firstCd + 42, true);
    badView.setUint16(firstCd + 10, 12, true);
    badView.setUint16(firstLh + 8, 12, true);
    const badRes = validateOpenBotImportZip(badFirst);
    expect(badRes.valid).toBe(false);
    expect(badRes.errors[0]).toMatch(/compression method/i);
  });

  it("enforces skill total size (10 MiB) and file count (200) for both archive types", () => {
    const skillRoot = "agents/bot-one/skills/s1";
    const skillMd = enc.encode("---\nname: s1\ndescription: valid skill\n---\n");
    const overAsset = makeNoise(OPENBOT_VALIDATOR_LIMITS.skillMaxBytes + 1, 0x3333);
    const expectedErr = `Agent bot-one skill "${skillRoot}" is larger than OpenBot accepts (${OPENBOT_VALIDATOR_LIMITS.skillMaxFiles} files, 10 MiB)`;
    const transferWithSkill = enc.encode(
      JSON.stringify({
        format: OPENBOT_TRANSFER_FORMAT,
        version: OPENBOT_TRANSFER_VERSION,
        source: { app: "OpenBot", appVersion: "0.95.0", exportedAt: "2026-12-22T00:00:00.000Z" },
        agents: [{ key: "bot-one", name: "Bot One", skills: [skillRoot], files: null, routines: [], memories: [] }],
        channels: [],
      }),
    );

    // Asset over 10 MiB inside listed skill: refused for both archive types.
    const importOverSkill = zipSync({
      [OPENBOT_IMPORT_MANIFEST]: makeImportManifest({ skills: [skillRoot] }),
      [`${skillRoot}/SKILL.md`]: skillMd,
      [`${skillRoot}/asset.bin`]: [overAsset, { level: 0 }],
    });
    expect(validateOpenBotImportZip(importOverSkill)).toEqual({ valid: false, errors: [expectedErr] });

    const transferOverSkill = zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: transferWithSkill,
      [`${skillRoot}/SKILL.md`]: skillMd,
      [`${skillRoot}/asset.bin`]: [overAsset, { level: 0 }],
    });
    expect(validateOpenBotImportZip(transferOverSkill)).toEqual({ valid: false, errors: [expectedErr] });

    // Same asset outside of a skill: accepted for both archive types.
    const importOutside = zipSync({
      [OPENBOT_IMPORT_MANIFEST]: makeImportManifest({ skills: [skillRoot] }),
      [`${skillRoot}/SKILL.md`]: skillMd,
      "agents/bot-one/workspace/asset.bin": [overAsset, { level: 0 }],
    });
    expect(validateOpenBotImportZip(importOutside)).toEqual({ valid: true, errors: [] });

    const transferOutside = zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: transferWithSkill,
      [`${skillRoot}/SKILL.md`]: skillMd,
      "agents/bot-one/workspace/asset.bin": [overAsset, { level: 0 }],
    });
    expect(validateOpenBotImportZip(transferOutside)).toEqual({ valid: true, errors: [] });

    // 200 files accepted, 201 files refused (including SKILL.md).
    const makeSkillCountZip = (fileCount: number, isTransfer: boolean) => {
      const entries: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = {
        [isTransfer ? OPENBOT_TRANSFER_MANIFEST : OPENBOT_IMPORT_MANIFEST]: isTransfer
          ? transferWithSkill
          : makeImportManifest({ skills: [skillRoot] }),
        [`${skillRoot}/SKILL.md`]: skillMd,
      };
      const tiny = enc.encode("x");
      for (let i = 1; i < fileCount; i++) {
        entries[`${skillRoot}/f-${i}.txt`] = [tiny, { level: 0 }];
      }
      return zipSync(entries);
    };

    expect(validateOpenBotImportZip(makeSkillCountZip(200, false))).toEqual({ valid: true, errors: [] });
    expect(validateOpenBotImportZip(makeSkillCountZip(201, false))).toEqual({ valid: false, errors: [expectedErr] });
    expect(validateOpenBotImportZip(makeSkillCountZip(200, true))).toEqual({ valid: true, errors: [] });
    expect(validateOpenBotImportZip(makeSkillCountZip(201, true))).toEqual({ valid: false, errors: [expectedErr] });
  });
});
