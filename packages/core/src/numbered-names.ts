/**
 * Finds the first free integer suffix n >= 2 for a candidate name without re-scanning numbers
 * already taken in the same family. Safe whenever the set of taken names only grows, so a
 * rejected candidate never becomes free again.
 */
export class NumberedNames {
  private readonly cursors = new Map<string, number>();

  /**
   * Searches 2..9 with `familyOf(1)`, 10..99 with `familyOf(2)`, and so on.
   * `familyOf(digits)` identifies everything in the candidate name except the number itself
   * (including any truncation that depends on the digit width).
   */
  firstFree(familyOf: (digits: number) => string, isFree: (n: number, family: string) => boolean): number {
    let digits = 1;
    let lo = 2;
    let hi = 9;
    while (lo <= Number.MAX_SAFE_INTEGER) {
      const family = familyOf(digits);
      const key = `${digits}\0${family}`;
      const start = this.cursors.get(key) ?? lo;
      if (start <= hi) {
        for (let n = start; n <= hi; n++) {
          if (isFree(n, family)) {
            // Keep the cursor at n so a caller that does not reserve n gets the same answer.
            this.cursors.set(key, n);
            return n;
          }
        }
        this.cursors.set(key, hi + 1);
      }
      digits++;
      lo = hi + 1;
      hi = hi * 10 + 9;
    }
    throw new Error("Exhausted safe integer range while numbering names.");
  }
}
