import { bundleSourceOf } from "@arbory/core";
import { scanTextForSecrets } from "@arbory/scanner";
import { describe, expect, it } from "vitest";
import { BorderScan, compact } from "./border-scan.js";
import { importBundleToBuzzPack, streamBuzzPack } from "./index.js";
import { bundleOf, candidate } from "./stream-cases.js";

const makeAwsToken = (): string => ["AKIA", "Z9K8M7N6P5Q4R3S2"].join("");
const makeGhpToken = (): string => ["ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
const makeNpmToken = (): string => ["npm_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("");
const makeAuthPrefix = (): string => ["_auth", "Token="].join("");
const makePasswordLine = (): string =>
  [["pass", "word = \""].join(""), ["Tr0ub4d0r", "Secret99!x\""].join("")].join("");
const makePem = (): string =>
  [
    ["-----BEGIN ", "OPENSSH PRIVATE KEY-----"].join(""),
    ["b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAA", "AAAAAAABAAAAMwAAAAtzc2gtZW"].join(""),
    ["-----END ", "OPENSSH PRIVATE KEY-----"].join(""),
  ].join("\n");

const makeBundle = (text: string) =>
  bundleOf({
    source: { runtime: "openclaw", runtime_agent_id: "border-scan" },
    agent: { name: "border-scan", display_name: "Border Scan" },
    candidates: [
      candidate("workspace/memory/notes.md", "memory/notes.md", "memory_engram", text, {
        engram_slug: "mem/notes",
      }),
    ],
  });

const getEngramParts = (text: string): string[] => {
  const out = importBundleToBuzzPack(makeBundle(text), { targetMode: "pack" });
  return out.engrams
    .filter((e): e is { slug: string; value: string } => e.slug.startsWith("mem/notes") && "value" in e && typeof e.value === "string")
    .map((e) => e.value);
};

const assertRefusedWithoutLeak = async (text: string, secret: string, label: string) => {
  const b = makeBundle(text);
  let syncErr: unknown;
  try {
    importBundleToBuzzPack(b, { targetMode: "pack" });
  } catch (e) {
    syncErr = e;
  }
  expect(syncErr, `${label} (sync)`).toBeInstanceOf(Error);
  expect(String(syncErr), `${label} (sync leak)`).not.toContain(secret);

  let streamErr: unknown;
  try {
    await streamBuzzPack(bundleSourceOf(b));
  } catch (e) {
    streamErr = e;
  }
  expect(streamErr, `${label} (stream)`).toBeInstanceOf(Error);
  expect(String(streamErr), `${label} (stream leak)`).not.toContain(secret);
};

const makeLcg = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
};

describe("compact", () => {
  it("strips NULs and shortens blank runs longer than 1,024 while keeping line breaks and indentation", () => {
    const plain = "hello world\n  indented line\n";
    expect(compact(plain)).toBe(plain);

    const exact = `a${" ".repeat(1024)}b`;
    expect(compact(exact)).toBe(exact);

    const overByOne = `a${" ".repeat(1025)}b`;
    expect(compact(overByOne)).toBe(`a${" ".repeat(1024)}b`);

    const overByOneBreak = `a${" ".repeat(512)}\n${" ".repeat(512)}b`;
    expect(compact(overByOneBreak)).toBe(`a${" ".repeat(512)}\n${" ".repeat(512)}b`);

    const withCr = `a${" ".repeat(512)}\r${" ".repeat(512)}b`;
    expect(compact(withCr)).toBe(`a${" ".repeat(512)}\n${" ".repeat(512)}b`);

    const hugeWithIndent = `a${" ".repeat(60_000)}\n${" ".repeat(40_000)}\n${"  \t"}b`;
    const compactedIndent = compact(hugeWithIndent);
    expect(compactedIndent.length).toBeLessThan(1100);
    expect(compactedIndent).toMatch(/\n  \tb$/);
    expect(compactedIndent.startsWith(`a${" ".repeat(512)}`)).toBe(true);

    // Indentation of exactly 512 chars after the last line break is preserved.
    const exactIndent = `a${" ".repeat(2000)}\n${" ".repeat(512)}b`;
    const compactedExactIndent = compact(exactIndent);
    expect(compactedExactIndent).toBe(`a${" ".repeat(512)}\n${" ".repeat(512)}b`);

    // NULs between blanks merge them into a single blank run before shortening.
    expect(compact("ab\0cd\0\0ef")).toBe("abcdef");
    expect(compact(`${" ".repeat(600)}\0${" ".repeat(600)}`)).toBe(" ".repeat(1024));
  });

  it("handles 1 MiB blank-only and repeated blank+char inputs quickly", () => {
    const start = Date.now();
    const allBlanks = " \t\r\n".repeat(256 * 1024);
    expect(compact(allBlanks).length).toBe(1025);

    const repeated = `${" ".repeat(1000)}x`.repeat(1024);
    expect(compact(repeated)).toBe(repeated);
    expect(Date.now() - start).toBeLessThan(2000);
  });
});

describe("border scan review regressions", () => {
  it("refuses _authToken= separated from its token by 40,000 or 200,000 spaces", async () => {
    const authPrefix = makeAuthPrefix();
    const token = makeNpmToken();

    const text40k = `${"note ".repeat(8000)}${authPrefix}${" ".repeat(40_000)}${token}`;
    expect(scanTextForSecrets("full", text40k).length).toBeGreaterThan(0);
    await assertRefusedWithoutLeak(text40k, token, "40k spaces");

    const text200k = `${"note ".repeat(8000)}${authPrefix}${" ".repeat(200_000)}${token}`;
    expect(scanTextForSecrets("full", text200k).length).toBeGreaterThan(0);
    await assertRefusedWithoutLeak(text200k, token, "200k spaces");
  });

  it("refuses a token interleaved with NULs across the border or split by 30,000 NULs", async () => {
    const token = makeAwsToken();
    const base = "harmless note ".repeat(12_000);
    const parts = getEngramParts(base);
    expect(parts.length).toBe(3);
    const border = parts[0]!.length;

    const interleaved = token.split("").join("\0");
    const pos1 = border - Math.floor(interleaved.length / 2);
    const textInterleaved = `${base.slice(0, pos1)} ${interleaved} ${base.slice(pos1 + interleaved.length + 2)}`;
    expect(scanTextForSecrets("full", textInterleaved).length).toBeGreaterThan(0);
    await assertRefusedWithoutLeak(textInterleaved, token, "NUL-interleaved across border");

    const midSplit = `${token.slice(0, 10)}${"\0".repeat(30_000)}${token.slice(10)}`;
    const pos2 = border - 10;
    const textHugeNul = `${base.slice(0, pos2)} ${midSplit} ${base.slice(pos2 + 12)}`;
    expect(scanTextForSecrets("full", textHugeNul).length).toBeGreaterThan(0);
    await assertRefusedWithoutLeak(textHugeNul, token, "30k NULs in token middle");
  });

  it("does not report false findings for AWS-shaped substrings inside a 200 KiB run without whitespace", async () => {
    const lookAlike = makeAwsToken();
    const runLen = 200 * 1024;
    const base = "a".repeat(runLen);
    const parts = getEngramParts(base);
    expect(parts.length).toBeGreaterThanOrEqual(3);
    const border12 = parts[0]!.length;
    const border23 = border12 + parts[1]!.length;

    const offsets = [
      49_117,
      border12 - 16 * 1024 - 5,
      border12 - 16 * 1024,
      border12 - 16 * 1024 + 5,
      border12 + 16 * 1024 - 5,
      border12 + 16 * 1024,
      border12 + 16 * 1024 + 5,
      border23 - 16 * 1024,
      border23 + 16 * 1024,
    ].filter((off) => off > 0 && off + lookAlike.length < runLen);

    for (const off of offsets) {
      const text = base.slice(0, off) + lookAlike + base.slice(off + lookAlike.length);
      expect(scanTextForSecrets("full", text), `full clean at offset ${off}`).toEqual([]);

      const b = makeBundle(text);
      expect(() => importBundleToBuzzPack(b, { targetMode: "pack" }), `sync accepted at offset ${off}`).not.toThrow();
      const streamed = await streamBuzzPack(bundleSourceOf(b));
      for await (const _ of streamed.files) {
        // drain
      }
    }
  });
});

describe("BorderScan differential test", () => {
  const words = ["alpha", "bravo", "charlie", "delta", "echo", "memory", "entry", "context", "record", "notes"];
  const authValue = (): string => ["mQ7xR2kL9vN4pW8z", "B6cD3fH1jK5mT0yA"].join("");
  const secrets = [
    makeGhpToken(),
    makeAwsToken(),
    `${makeAuthPrefix()}  ${authValue()}`,
    makePem(),
    makePasswordLine(),
  ];
  const lookAlikes = [makeAwsToken(), makeGhpToken(), makeNpmToken()];
  const mixedAlphabet = "abcdefghijklmnopqrstuvwxyz0123456789";

  const makeChunksWithCuts = (text: string, requiredCuts: number[], rand: () => number): string[] => {
    const sorted = [...new Set(requiredCuts.filter((c) => c > 0 && c < text.length))].sort((a, b) => a - b);
    const cuts: number[] = [];
    let pos = 0;
    for (const target of sorted) {
      while (pos + 40_000 < target) {
        pos += 11_000 + (rand() % (40_000 - 11_000 + 1));
        if (pos < target) cuts.push(pos);
      }
      cuts.push(target);
      pos = target;
    }
    while (pos < text.length) {
      const next = pos + 11_000 + (rand() % (40_000 - 11_000 + 1));
      if (next >= text.length) break;
      cuts.push(next);
      pos = next;
    }
    const chunks: string[] = [];
    let start = 0;
    for (const cut of cuts) {
      chunks.push(text.slice(start, cut));
      start = cut;
    }
    if (start < text.length) chunks.push(text.slice(start));
    return chunks;
  };

  const buildBody = (targetLen: number, rand: () => number, allowRuns: boolean): string => {
    let out = "";
    while (out.length < targetLen) {
      const roll = rand() % 20;
      if (allowRuns && roll < 3) {
        const len = 500 + (rand() % 4_000);
        out += "a".repeat(len);
      } else if (roll < 5) {
        const len = 200 + (rand() % 3_000);
        out += (rand() % 2 === 0 ? " " : " \t\n").repeat(Math.ceil(len / 3)).slice(0, len);
      } else if (roll < 6) {
        out += "\0".repeat(1 + (rand() % 20));
      } else {
        const lineWords = 3 + (rand() % 12);
        const parts: string[] = [];
        for (let i = 0; i < lineWords; i++) parts.push(words[rand() % words.length]!);
        out += `${parts.join(" ")}\n`;
      }
    }
    return out.slice(0, targetLen);
  };

  const buildMixedRun = (len: number, rand: () => number): string => {
    let out = "";
    for (let i = 0; i < len; i++) {
      out += mixedAlphabet[rand() % mixedAlphabet.length]!;
    }
    return out;
  };

  const runBorderScan = (chunks: string[]) => {
    const scanner = new BorderScan();
    let found = false;
    const windowResults: boolean[] = [];
    const partResults: boolean[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const part = chunks[i]!;
      const partClean = scanTextForSecrets(`p${i}`, part).length === 0;
      partResults.push(partClean);
      if (!partClean) found = true;
      if (i > 0) {
        const win = scanner.window(part);
        const winClean = win === null || scanTextForSecrets(`w${i}`, win).length === 0;
        windowResults.push(winClean);
        if (!winClean) found = true;
      }
      scanner.push(part);
    }
    return { found, partResults, windowResults };
  };

  it("matches full-text findings for planted secrets and stays clean for look-alikes inside long runs", () => {
    const rand = makeLcg(0x5eed1234);
    const positiveCases = 60;
    const negativeCases = 60;
    let positiveChecked = 0;
    let missedByParts = 0;
    let negativeChecked = 0;

    for (let i = 0; i < positiveCases; i++) {
      const len = 40_000 + (rand() % 80_000);
      const base = buildBody(len, rand, true);
      const isGappedAuth = i % 6 === 5;
      let secret: string;
      let gapRange: [number, number] | null = null;
      if (isGappedAuth) {
        const authPrefix = makeAuthPrefix();
        const gapLen = 2_000 + (rand() % (60_000 - 2_000 + 1));
        const useNul = i % 12 === 11;
        const gap = useNul
          ? "\0".repeat(gapLen)
          : (rand() % 2 === 0 ? " " : " \t").repeat(Math.ceil(gapLen / 2)).slice(0, gapLen);
        secret = `${authPrefix}${gap}${authValue()}`;
        gapRange = [authPrefix.length, authPrefix.length + gapLen];
      } else {
        secret = secrets[i % secrets.length]!;
      }

      const insertAt = 1 + (rand() % (base.length - 2));
      const text = `${base.slice(0, insertAt)} ${secret} ${base.slice(insertAt)}`;
      const secretStart = insertAt + 1;

      const requiredCuts: number[] = [];
      if (gapRange) {
        const [gStart, gEnd] = gapRange;
        const cutCount = rand() % 2 === 0 ? 1 : 2;
        for (let c = 0; c < cutCount; c++) {
          requiredCuts.push(secretStart + gStart + 1 + (rand() % (gEnd - gStart - 1)));
        }
      } else {
        const cutOffset = 1 + (rand() % (secret.length - 1));
        requiredCuts.push(secretStart + cutOffset);
      }

      if (scanTextForSecrets("full", text).length > 0) {
        positiveChecked++;
        const chunks = makeChunksWithCuts(text, requiredCuts, rand);
        const res = runBorderScan(chunks);
        if (res.partResults.every(Boolean)) missedByParts++;
        expect(res.found, `positive case ${i} missed secret (gapped=${isGappedAuth})`).toBe(true);
      }
    }

    expect(positiveChecked).toBeGreaterThanOrEqual(50);
    expect(missedByParts).toBeGreaterThanOrEqual(Math.ceil(positiveChecked / 3));

    for (let i = 0; i < negativeCases; i++) {
      const len = 45_000 + (rand() % 75_000);
      let text = i % 2 === 0 ? "a".repeat(len) : buildMixedRun(len, rand);
      const borderPos = 20_000 + (rand() % (len - 40_000));
      const lookAlike = lookAlikes[i % lookAlikes.length]!;
      const half = Math.floor(lookAlike.length / 2);
      const offsets = [
        borderPos - 16 * 1024 - half,
        borderPos + 16 * 1024 - half,
        Math.max(5, Math.min(len - lookAlike.length - 5, 5 + (rand() % (len - lookAlike.length - 10)))),
      ];
      for (const off of offsets) {
        text = text.slice(0, off) + lookAlike + text.slice(off + lookAlike.length);
      }
      if (scanTextForSecrets("full", text).length === 0) {
        const chunks = makeChunksWithCuts(text, [borderPos], rand);
        const res = runBorderScan(chunks);
        if (res.partResults.every(Boolean)) {
          negativeChecked++;
          expect(res.windowResults.every(Boolean), `negative case ${i} produced false finding`).toBe(true);
        }
      }
    }

    expect(negativeChecked).toBeGreaterThanOrEqual(50);
  }, 60_000);
});
