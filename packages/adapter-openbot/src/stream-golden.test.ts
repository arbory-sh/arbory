/**
 * EP-8689: what `importBundleToOpenBotZip` gave BEFORE the archive was written file by file. The digests were
 * taken from the old builder, with a fixed clock, so that "the same as before" is proved by them and not only
 * by "the stream equals the synchronous function".
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importBundleToOpenBotZip } from "./index.js";
import { digestOfImport, OPENBOT_CASES } from "./stream-cases.js";

// The DOS time of an archive is local time, and the manifest holds a UTC time: one zone makes both fixed.
const ZONE = process.env.TZ;
process.env.TZ = "UTC";
const CLOCK = new Date(Date.UTC(2026, 0, 1, 12, 0, 0));

// Filled from the old builder (see the commit that added this file).
// EP-8851 updated digests for convert-path cases that now write workspace/AGENTS.md, split long memories,
// move overflow memories to memories-over-the-limit.md, use moreSkills (32 + 224), and emit limit/executable warnings.
// The "record of an export …" and "record source …" cases did NOT change.
export const GOLDEN: Record<string, { zip: string; rest: string }> = {
  // EP-8852: in the next two cases, jobs arrive switched off, and jobs that cannot move stay behind with a warning.
  // EP-8851: AGENTS.md, split/overflow memories, executable skill warning, name/title notices
  "openclaw agent with every slot, truncation and collisions": { zip: "bc39737d7bf51dc073c3434fe9c900c83a0a5fcf6c207e10e6ef574273c6ba52", rest: "dee8dcf405ab6fea25f2cb76b4d9a48edfe22d7fbb7f9c9a43088d78182ade8f" },
  // EP-8851: same with memoryLimit: 3 (overflow file + AGENTS.md pointer)
  "the same with a small memory limit": { zip: "845c502aed768c21f0a7b7644605e9aa0d18d4d82036bbc9f9f7efba687325a0", rest: "193b349724200cc5abc6f59b70d827242d2e38e3b95ff8f8090508fc93bba05e" },
  "openbot source with tags and equal skill names": { zip: "4a93cd7e3fa9300c5c56557cdd0eec6081a85626321a3a0ff115295e34f24bdb", rest: "7c5bd836bb1c3faa3ba1c190fcfd552110d3492827963e07c504c0abc42b1c72" },
  // EP-8851: 36 skills now packed as 32 in skills + 4 in moreSkills with limit notice
  "more skills than OpenBot takes": { zip: "3d517eb456fe99e4f49c1efdc3a997f27b3a5f22deed26db158a1b8c47f3fdeb", rest: "8c7ff6b445500036d39d03992bb91a4ff39b37f6020ff713efd83ffbd4b40c8d" },
  // EP-8851: persona moved to workspace/AGENTS.md, description points to AGENTS.md
  "buzz source": { zip: "85604d9fefb38c9fa8739d566d4703dd76ce85e27665f04d616e81a202e6df4c", rest: "ef4a35725f0f11ff5965fbeb808314438809d4913349b6442783a4182f195d84" },
  // EP-8851: AGENTS.md written to workspace, description points to AGENTS.md
  "memories read from the connection": { zip: "338ef07228e22487a924514bc69ea36a5bcc9acb30c6d4417763d9c34fbce4a3", rest: "351bf55a31f5ccffd75f41a0e4de801b863547faaf7e402a2e3abc77941fa508" },
  // EP-8851: AGENTS.md written to workspace, description points to AGENTS.md
  "record that cannot be read": { zip: "c4746ea3485d63c3dd514500a706b599a8ffa6cef4b30f1d3b634d0cd6c9beb5", rest: "5106f8de013ba200237f5102635d3a4007bd0c7449fe81abe538c9ef47df8b66" },
  "record of an export, files off": { zip: "42a552c953e5c66d5571306e0b2c5e8621b8b884d8c72cc337d8d2f673e13d04", rest: "ecb61c45f52b67cecec03343c45f135f8df5f5301d1740d40bab35629dfc6d77" },
  "record of an export, files on": { zip: "55783211b933dc69c76b3d20d1bc7be7f80260ae2bd63c730a42cd57bfef57db", rest: "082935279ea973bb0c3ef33ee50a0a6724935e5887d8cf4d9eaa00054dec2d4a" },
  "record of an export with folder files": { zip: "4836e95e4013a314dd3016ff42f07a782dec0818fb2dcd237d9a4f5c543e63fb", rest: "c675041aa03dd62ef8657d2f46c72321c5c3a44b50af5aa82e8fedf5d483a2ed" },
  "record source with bare folders, packs, nested and special roots, and own skills": { zip: "2081949fc53f1b6e8e808370f2f296f7d67257cad688f979ac2144d95d6bf4e2", rest: "2a93cacc7599980fc6abe1dbd4ffc7d4e5d045da26fb34e711b4ef90e6b7279f" },
  // EP-8851: AGENTS.md written to workspace, description points to AGENTS.md
  "openclaw source with repeated runtime path, case and file-vs-folder clashes": { zip: "ec6d0eba8b4ab0a48207de83c6ebb9cdaae267a7a5111261a99d2609158f9117", rest: "a6f6ab07e7c5821947b4a5f81582e643ccd664751fb5227c4e7d44ffe39fafc8" },
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(CLOCK);
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(() => {
  if (ZONE === undefined) delete process.env.TZ;
  else process.env.TZ = ZONE;
});

describe("importBundleToOpenBotZip gives what it gave before", () => {
  for (const testCase of OPENBOT_CASES) {
    it(testCase.name, () => {
      const digest = digestOfImport(importBundleToOpenBotZip(testCase.bundle(), testCase.options));
      if (process.env.PRINT_GOLDEN) console.log(`GOLDEN ${JSON.stringify(testCase.name)}: ${JSON.stringify(digest)},`);
      expect(digest).toEqual(GOLDEN[testCase.name]);
    });
  }
});
