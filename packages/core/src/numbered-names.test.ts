import { describe, expect, it } from "vitest";
import { NumberedNames } from "./numbered-names.js";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function refFirstFree(isFree: (n: number) => boolean): number {
  let n = 2;
  while (!isFree(n)) n++;
  return n;
}

describe("NumberedNames", () => {
  it("matches a plain loop from 2 across thousands of random names with truncation and pre-used slots", () => {
    const rand = mulberry32(123456);
    const maxLen = 10;
    const stems = [
      "a",
      "ab",
      "abcdefghij",
      "abcdefghix",
      "abcdefghyy",
      "0\0zero",
      "x-",
      "notes.md",
      "notes",
    ];
    const usedFast = new Set<string>();
    const usedRef = new Set<string>();
    const numbered = new NumberedNames();

    // Seed some pre-existing numbered names to create holes and pre-filled ranges.
    for (let i = 0; i < 60; i++) {
      const s = stems[Math.floor(rand() * stems.length)]!;
      const n = 2 + Math.floor(rand() * 120);
      const suffix = `-${n}`;
      const name = `${s.slice(0, maxLen - suffix.length)}${suffix}`;
      usedFast.add(name);
      usedRef.add(name);
    }

    for (let i = 0; i < 4_000; i++) {
      const raw = stems[Math.floor(rand() * stems.length)]!;
      const makeCandidate = (n: number) => {
        const suffix = `-${n}`;
        const prefix = raw.slice(0, Math.max(1, maxLen - suffix.length));
        return `${prefix}${suffix}`;
      };
      const familyOf = (digits: number) => {
        const prefix = raw.slice(0, Math.max(1, maxLen - (digits + 1)));
        return `${prefix}-`;
      };

      const got = numbered.firstFree(familyOf, (n) => !usedFast.has(makeCandidate(n)));
      const want = refFirstFree((n) => !usedRef.has(makeCandidate(n)));
      expect(got).toBe(want);

      // Occasionally leave the slot unused to verify re-querying returns the same number.
      if (rand() > 0.1) {
        usedFast.add(makeCandidate(got));
        usedRef.add(makeCandidate(want));
      }
    }
  });

  it("uses a linear number of isFree calls for 10,000 equal names", () => {
    const used = new Set<string>(["item"]);
    const numbered = new NumberedNames();
    let calls = 0;

    for (let i = 0; i < 10_000; i++) {
      const n = numbered.firstFree(
        () => "item-",
        (candidate) => {
          calls++;
          return !used.has(`item-${candidate}`);
        },
      );
      expect(n).toBe(i + 2);
      used.add(`item-${n}`);
    }

    expect(calls).toBeLessThan(25_000);
  });

  it("separates families that contain NUL bytes or share a prefix across digit widths", () => {
    const numbered = new NumberedNames();
    const used = new Set<string>();
    const pick = (base: string, maxLen: number) => {
      const n = numbered.firstFree(
        (d) => `${base.slice(0, maxLen - (d + 1))}\0-`,
        (k) => !used.has(`${base.slice(0, maxLen - (String(k).length + 1))}-${k}`),
      );
      const name = `${base.slice(0, maxLen - (String(n).length + 1))}-${n}`;
      used.add(name);
      return name;
    };

    const results: string[] = [];
    for (let i = 0; i < 12; i++) results.push(pick("abcdefgh", 8));
    expect(results.slice(0, 8)).toEqual([
      "abcdef-2",
      "abcdef-3",
      "abcdef-4",
      "abcdef-5",
      "abcdef-6",
      "abcdef-7",
      "abcdef-8",
      "abcdef-9",
    ]);
    expect(results.slice(8)).toEqual(["abcde-10", "abcde-11", "abcde-12", "abcde-13"]);
  });
});
