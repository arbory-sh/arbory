/**
 * Pure UTF-16-safe text slicing and linear-time memory splitting for OpenBot limits.
 */

export function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

export function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Slices `text` to at most `max` UTF-16 code units without breaking a surrogate pair.
 */
export function sliceUtf16Safe(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  let end = max;
  if (isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end -= 1;
  }
  return text.slice(0, end);
}

function isWhitespaceAt(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c || code === 0x0b) {
    return true;
  }
  if (code < 0x80) return false;
  return /\s/.test(text.charAt(index));
}

function isAsciiSentenceEnd(code: number): boolean {
  return code === 0x2e /* . */ || code === 0x21 /* ! */ || code === 0x3f /* ? */ || code === 0x2026 /* … */;
}

function isCjkSentenceEnd(code: number): boolean {
  return code === 0x3002 /* 。 */ || code === 0xff01 /* ！ */ || code === 0xff1f /* ？ */;
}

function safeCutEnd(text: string, start: number, maxEnd: number): number {
  let end = Math.min(maxEnd, text.length);
  if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end -= 1;
  }
  // Ensure forward progress when max === 1 and the chunk starts with a surrogate pair.
  if (end <= start) {
    end =
      start + 1 < text.length && isHighSurrogate(text.charCodeAt(start)) && isLowSurrogate(text.charCodeAt(start + 1))
        ? start + 2
        : Math.min(start + 1, text.length);
  }
  return end;
}

/**
 * Splits a single sentence longer than `max` UTF-16 units in linear time.
 * Prefers the last whitespace boundary that fits; otherwise cuts at `max` without splitting a surrogate pair.
 * Only whitespace at a split is dropped.
 */
function splitLongText(text: string, max: number): string[] {
  const out: string[] = [];
  let chunkStart = 0;
  let lastWsStart = -1;
  let lastWsEnd = -1;
  let inWs = false;

  for (let i = 0; i < text.length; i++) {
    if (i < chunkStart) continue;

    if (i - chunkStart >= max) {
      if (isWhitespaceAt(text, i)) {
        const trimEnd = inWs ? lastWsStart : i;
        let next = i + 1;
        while (next < text.length && isWhitespaceAt(text, next)) next++;
        if (trimEnd > chunkStart) {
          out.push(text.slice(chunkStart, trimEnd));
        }
        chunkStart = next;
        lastWsStart = -1;
        lastWsEnd = -1;
        inWs = false;
        i = next - 1;
        continue;
      }

      if (lastWsStart > chunkStart) {
        out.push(text.slice(chunkStart, lastWsStart));
        chunkStart = lastWsEnd;
        lastWsStart = -1;
        lastWsEnd = -1;
        inWs = false;
      } else {
        const cut = safeCutEnd(text, chunkStart, chunkStart + max);
        out.push(text.slice(chunkStart, cut));
        chunkStart = cut;
        lastWsStart = -1;
        lastWsEnd = -1;
        inWs = false;
        if (i < chunkStart) {
          i = chunkStart - 1;
          continue;
        }
      }
    }

    if (isWhitespaceAt(text, i)) {
      if (!inWs) {
        lastWsStart = i;
        inWs = true;
      }
      lastWsEnd = i + 1;
    } else {
      inWs = false;
    }
  }

  if (chunkStart < text.length) {
    out.push(text.slice(chunkStart));
  }
  return out;
}

/**
 * Splits memory text into parts of at most `max` UTF-16 code units in linear time.
 *
 * - Packs as many whole sentences as fit in each part.
 * - Sentence ends are `.`, `!`, `?`, `…` followed by whitespace, or `。`, `！`, `？` without whitespace.
 * - A sentence longer than `max` splits at the last whitespace that fits, or at `max` without splitting a surrogate pair.
 * - Only whitespace at a split is removed; all other text stays in order.
 */
export function splitMemoryText(text: string, max: number): string[] {
  if (text.length === 0) return [];
  if (max <= 0 || text.length <= max) return [text];

  const parts: string[] = [];
  let buf = "";
  let pendingSep = "";

  const flush = () => {
    if (buf.length > 0) {
      parts.push(buf);
      buf = "";
      pendingSep = "";
    }
  };

  const pushSentence = (sent: string, sep: string) => {
    if (buf.length > 0) {
      if (buf.length + pendingSep.length + sent.length <= max) {
        buf += pendingSep + sent;
        pendingSep = sep;
        return;
      }
      flush();
    }
    if (sent.length <= max) {
      buf = sent;
      pendingSep = sep;
      return;
    }
    const chunks = splitLongText(sent, max);
    for (let k = 0; k < chunks.length - 1; k++) {
      parts.push(chunks[k]!);
    }
    buf = chunks[chunks.length - 1] ?? "";
    pendingSep = sep;
  };

  let sentStart = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (isCjkSentenceEnd(code)) {
      let afterSep = i + 1;
      while (afterSep < text.length && isWhitespaceAt(text, afterSep)) afterSep++;
      if (afterSep < text.length) {
        pushSentence(text.slice(sentStart, i + 1), text.slice(i + 1, afterSep));
        sentStart = afterSep;
        i = afterSep - 1;
      } else {
        break;
      }
    } else if (isAsciiSentenceEnd(code) && i + 1 < text.length && isWhitespaceAt(text, i + 1)) {
      let afterSep = i + 2;
      while (afterSep < text.length && isWhitespaceAt(text, afterSep)) afterSep++;
      if (afterSep < text.length) {
        pushSentence(text.slice(sentStart, i + 1), text.slice(i + 1, afterSep));
        sentStart = afterSep;
        i = afterSep - 1;
      } else {
        break;
      }
    }
  }

  if (sentStart < text.length) {
    pushSentence(text.slice(sentStart), "");
  }
  flush();
  return parts;
}
