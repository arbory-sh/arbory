const MAX_BLANK_RUN = 1024;
const BLANK_KEEP_HALF = MAX_BLANK_RUN / 2;
const CONTEXT_CHARS = 16 * 1024;

function isBlankCode(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isLineBreakCode(code: number): boolean {
  return code === 0x0a || code === 0x0d;
}

function isOnlyBlank(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (!isBlankCode(text.charCodeAt(i))) return false;
  }
  return true;
}

/**
 * Removes NUL characters and shortens runs of blank characters longer than
 * 1,024 chars (keeping 512 on each side and one `\n` if the removed middle
 * contained a line break). Returns the original string if nothing changed.
 */
export function compact(text: string): string {
  const cleaned = text.includes("\0") ? text.replace(/\0+/g, "") : text;
  const len = cleaned.length;
  if (len <= MAX_BLANK_RUN) return cleaned;

  let out = "";
  let copiedUpTo = 0;
  let i = 0;
  while (i < len) {
    if (!isBlankCode(cleaned.charCodeAt(i))) {
      i++;
      continue;
    }
    const runStart = i;
    i++;
    while (i < len && isBlankCode(cleaned.charCodeAt(i))) {
      i++;
    }
    if (i - runStart > MAX_BLANK_RUN) {
      const midStart = runStart + BLANK_KEEP_HALF;
      const midEnd = i - BLANK_KEEP_HALF;
      let hasBreak = false;
      for (let j = midStart; j < midEnd; j++) {
        if (isLineBreakCode(cleaned.charCodeAt(j))) {
          hasBreak = true;
          break;
        }
      }
      out += cleaned.slice(copiedUpTo, midStart);
      if (hasBreak) out += "\n";
      copiedUpTo = midEnd;
    }
  }
  if (copiedUpTo === 0) return cleaned;
  return out + cleaned.slice(copiedUpTo);
}

/**
 * Tracks a compact tail across chunked parts of a single memory file so border
 * windows contain only complete lines (or end at a part boundary) and never
 * split a long token into a false positive. The scanner allows arbitrary
 * blanks between a name and its value and ignores NULs; compacting preserves
 * those matches, and 1,024 exceeds the distances line rules count (256).
 */
export class BorderScan {
  private pieces: string[] = [];
  private totalLength = 0;

  push(part: string): void {
    const c = compact(part);
    if (!c) return;
    if (this.pieces.length > 0 && isOnlyBlank(c)) {
      const lastIdx = this.pieces.length - 1;
      const prev = this.pieces[lastIdx]!;
      const merged = compact(prev + c);
      this.pieces[lastIdx] = merged;
      this.totalLength += merged.length - prev.length;
    } else {
      this.pieces.push(c);
      this.totalLength += c.length;
    }
    while (this.pieces.length > 1 && this.totalLength - this.pieces[0]!.length >= CONTEXT_CHARS) {
      this.totalLength -= this.pieces.shift()!.length;
    }
  }

  window(part: string): string | null {
    if (this.pieces.length === 0) return null;
    let before = this.pieces.length === 1 ? this.pieces[0]! : this.pieces.join("");
    if (before.length > CONTEXT_CHARS) {
      const cut = before.lastIndexOf("\n", before.length - CONTEXT_CHARS);
      if (cut >= 0) {
        before = before.slice(cut + 1);
      }
    }
    let after = compact(part);
    if (after.length > CONTEXT_CHARS) {
      const cut = after.indexOf("\n", CONTEXT_CHARS);
      if (cut >= 0) {
        after = after.slice(0, cut);
      }
    }
    return before + after;
  }
}
