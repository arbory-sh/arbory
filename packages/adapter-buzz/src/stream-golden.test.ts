/**
 * EP-8689: what `importBundleToBuzzPack` gave BEFORE the pack was streamed file by file. The digests were
 * taken from the old builder, with a fixed clock, so that "the same as before" is proved by them and not only
 * by "the stream equals the synchronous function".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importBundleToBuzzPack } from "./index.js";
import { BUZZ_CASES, digestOfBuzzPack } from "./stream-cases.js";

const CLOCK = new Date(Date.UTC(2026, 0, 1, 12, 0, 0));

// Filled from the old builder (see the commit that added this file).
export const GOLDEN: Record<string, { files: string; rest: string }> = {
  "all slots with chunked memory and collisions (pack)": { files: "faf8f08b1ba0af8b7cbdca4e38040e6231c5e82423008fca5e88b7a086459733", rest: "9cc3ee518dc203313896d6a2eb7d4477f8b0adc3c6ad4847cb1232094347e6f5" },
  "all slots with chunked memory and collisions (relay)": { files: "1ffd85e68699f918947ce31672f4dbc8da2b07fc61ff0b4b6d63528c636bbbfe", rest: "a10547742c1e4941007d186a4dba54457745f39d4c55b5c8fe7035081f77e967" },
  "truncated prompt, NIP-AP and core profile (pack)": { files: "00ec46469f4d5e9672548c7f07e44f6e641b79005266331078d7375e4d7d9901", rest: "b7ad860f4a051b18cc39f816ebffda04ab37a6dc05dcee403077d8f9fbae56b8" },
  "truncated prompt, NIP-AP and core profile (relay)": { files: "00ec46469f4d5e9672548c7f07e44f6e641b79005266331078d7375e4d7d9901", rest: "526ed6d4d26c6f913ada369092dac240e7f119f8c707a4ae90bea3fbb9c5a32d" },
  "buzz persona source with frontmatter and nip-ap metadata": { files: "f0beece1e3087ab7e0822fbf94d8f7159c701447b645be8994429aa17355d887", rest: "89d132532eff3119cf5429e838358089b03a969b406b535d03e9f04e2b0c4c84" },
  "minimal empty bundle": { files: "b4bcf9203035fac2cb99cfef935afc63229ef3917ff2ee643fcc1a899cad858e", rest: "09f2e6192d82df817f88d88df40d31064ca7f7c199106bc154200b5b11122fce" },
  "skill and memory slug collisions, long names, and colliding chunk parts (pack)": { files: "0f3387d055617d966de8af98715562b9a1b559a43d92fca99f08204344675fb3", rest: "599813e14d2789208398bfed8b3a0a70ee3005d44ea6b5772f07daec1add494b" },
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(CLOCK);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("importBundleToBuzzPack gives what it gave before", () => {
  for (const testCase of BUZZ_CASES) {
    it(testCase.name, () => {
      const digest = digestOfBuzzPack(importBundleToBuzzPack(testCase.bundle(), { targetMode: testCase.targetMode }));
      if (process.env.PRINT_GOLDEN) console.log(`GOLDEN ${JSON.stringify(testCase.name)}: ${JSON.stringify(digest)},`);
      expect(digest).toEqual(GOLDEN[testCase.name]);
    });
  }
});
