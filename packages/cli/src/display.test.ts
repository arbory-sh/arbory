import { describe, expect, it } from "vitest";
import {
  BlockError,
  blockSink,
  displayBlock,
  displayError,
  displayFields,
  displayLine,
  escapeUnsafeChar,
  lineSink,
  safeJson,
} from "./display.js";
import { printableName } from "./scan-protocol.js";

function fakeSkToken(head = "sk-ant-api03-", tail = "9kLm2nPq7rSt4vWx8yZa3bCd6eFg1hIj"): string {
  return [head, tail].join("");
}

describe("display formatting", () => {
  it("escapes C0, DEL, C1, bidi, U+2028, U+2029, CSI, and OSC into one line", () => {
    const raw = "a\nb\rc\td\u0000\u001B[31mred\u001B[0m\u001B]0;evil\u0007\u007F\u009B2J\u202Etxt\u2028x\u2029y";
    const out = displayLine(raw);
    expect(out).not.toMatch(/[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/);
    expect(out).toBe(
      "a\\nb\\rc\\td\\u0000\\u001B[31mred\\u001B[0m\\u001B]0;evil\\u0007\\u007F\\u009B2J\\u202Etxt\\u2028x\\u2029y",
    );
    expect(escapeUnsafeChar("\u0007")).toBe("\\u0007");
    expect(escapeUnsafeChar("\u001b")).toBe("\\u001B");
  });

  it("keeps real newlines and tabs in displayBlock while escaping CR and other controls", () => {
    const raw = "line1\tcol2\r\nline2 \u001B[31mred\u001B[0m \u202Ebidi\nline3\u009B31m";
    const out = displayBlock(raw);
    expect(out).toBe("line1\tcol2\\r\nline2 \\u001B[31mred\\u001B[0m \\u202Ebidi\nline3\\u009B31m");
  });

  it("is idempotent", () => {
    const sample = `name \u001B[31mred\u001B[0m\nforged\r\t\u202E\u009B\u007F ${fakeSkToken()}`;
    expect(displayLine(displayLine(sample))).toBe(displayLine(sample));
    expect(displayBlock(displayBlock(sample))).toBe(displayBlock(sample));
  });

  it("redacts secrets split by ANSI CSI, OSC, zero-length control, or bidi chars", () => {
    const splitCsi = ["sk-ant-ap", "\u001B[0m", "i03-9kLm2nPq7rSt4vWx8yZa3bCd6eFg1hIj"].join("");
    const splitOsc = ["sk-ant-ap", "\u001B]0;title\u0007", "i03-9kLm2nPq7rSt4vWx8yZa3bCd6eFg1hIj"].join("");
    const splitOscSt = ["sk-ant-ap", "\u001B]0;title\u001B\\", "i03-9kLm2nPq7rSt4vWx8yZa3bCd6eFg1hIj"].join("");
    const splitCtrl = ["sk-ant-ap", "\u0000", "i03-9kLm2nPq7rSt4vWx8yZa3bCd6eFg1hIj"].join("");
    const splitBidi = ["sk-ant-ap", "\u202E", "i03-9kLm2nPq7rSt4vWx8yZa3bCd6eFg1hIj"].join("");
    const splitNewline = ["sk-ant-ap", "\n", "i03-9kLm2nPq7rSt4vWx8yZa3bCd6eFg1hIj"].join("");

    for (const s of [splitCsi, splitOsc, splitOscSt, splitCtrl, splitBidi, splitNewline]) {
      const out = displayLine(`token=${s}`);
      expect(out).not.toContain("9kLm2nPq7rSt4vWx8yZa3bCd6eFg1hIj");
      expect(out).toMatch(/^(?:token=\[REDACTED\]|\[line removed: possible secret\])$/);
    }

    // One hidden secret removes the line; a plain one is redacted in place.
    const both = `${fakeSkToken()} and ${splitCsi}`;
    const outBoth = displayLine(both);
    expect(outBoth).not.toContain("9kLm2nPq7rSt4vWx8yZa3bCd6eFg1hIj");
    expect(outBoth).toBe("[line removed: possible secret]");
    expect(displayLine(`${fakeSkToken()} \u001B[31mred`)).toBe("[REDACTED] \\u001B[31mred");

    // displayBlock checks variants per line and keeps newlines.
    const blockOut = displayBlock(`ok\n${splitCsi}\ndone`);
    expect(blockOut).toBe("ok\n[line removed: possible secret]\ndone");

    // JSON-escaped and pre-escaped (without redaction) forms are redacted too.
    const jsonEscaped = JSON.stringify(splitCsi);
    expect(displayLine(jsonEscaped)).not.toContain("9kLm2nPq7rSt4vWx8yZa3bCd6eFg1hIj");
    expect(displayLine(jsonEscaped)).toBe("[line removed: possible secret]");

    const preEscaped = displayLine(splitCsi, (s) => s);
    expect(preEscaped).toContain("\\u001B[0m");
    expect(displayLine(preEscaped)).not.toContain("9kLm2nPq7rSt4vWx8yZa3bCd6eFg1hIj");
    expect(displayLine(preEscaped)).toBe("[line removed: possible secret]");

    // Normal text with textual escapes or Windows-style paths stays unchanged.
    const winPath = "C:\\new\\table\\u0041";
    expect(displayLine(winPath)).toBe(winPath);
  });

  it("redacts split secrets that were escaped before the formatter", () => {
    const tail = "9kLm2nPq7rSt4vWx8yZa3bCd6eFg1hIj";
    const splitters = ["\u001B[0m", "\u001B]0;t\u0007", "\u001B]0;t\u001B\\", "\u009D0;t\u009C", "\u202E", "\u0000", "\n"];
    for (const splitter of splitters) {
      let text = `sk-ant-ap${splitter}i03-${tail}`;
      for (let depth = 0; depth < 3; depth++) {
        text = JSON.stringify(text);
        const out = displayLine(`blob entry ${text} is not a base64 string`);
        expect(out).not.toContain(tail);
        expect(out).toBe("[line removed: possible secret]");
        expect(displayLine(out)).toBe(out);
      }
    }
  });

  it("hides several secrets that are split and escaped in different ways", () => {
    const key = fakeSkToken();
    const views = ["\u001B[0m", "\u001B]0;t\u001B\\", "\u202E"].flatMap((splitter) =>
      [4, 9, 20, 30].flatMap((at) => {
        const split = key.slice(0, at) + splitter + key.slice(at);
        return [split, JSON.stringify(split), JSON.stringify(JSON.stringify(split))];
      }),
    );
    for (const a of views) {
      for (const b of [key, ...views]) {
        expect(displayLine(`${a} and ${b}`)).toBe("[line removed: possible secret]");
      }
    }
  });

  it("hides a secret inside a sequence, split by any control, at each escape depth", () => {
    const key = fakeSkToken();
    const splitters = ["\u0000", "\u202E", "\u001B[0m", "\u009B0m", "\u001B(B", "\u001B7", "\u001B]0;t\u0007", "\u001BPq\u001B\\"];
    const wrappers = [["", ""], ["\u001B]0;", "\u0007"], ["\u009D0;", "\u009C"], ["\u001BP", "\u001B\\"], ["\u001B_", "\u0007"]];
    for (const splitter of splitters) {
      for (const [open, close] of wrappers) {
        let text = `${open}${key.slice(0, 9)}${splitter}${key.slice(9)}${close}`;
        for (let depth = 0; depth <= 3; depth++) {
          expect(displayLine(text), JSON.stringify(text)).not.toContain(key.slice(-12));
          expect(printableName(text), JSON.stringify(text)).toBe("(name not shown)");
          text = JSON.stringify(text);
        }
      }
    }
  });

  it("handles long unterminated OSC sequences in linear time", () => {
    const start = process.cpuUsage();
    const hostile = `\u001B]${"a".repeat(200_000)}`;
    const out = displayLine(hostile);
    const cpu = process.cpuUsage(start);
    expect(out.startsWith("\\u001B]aaaa")).toBe(true);
    expect((cpu.user + cpu.system) / 1_000).toBeLessThan(1_000);
  });

  it("deep-copies plain objects/arrays with displayFields", () => {
    const input = {
      name: "Atlas\nforged",
      list: [{ path: "a\u001B[31mb", count: 2 }],
      unchanged: null,
    };
    const out = displayFields(input);
    expect(out).toEqual({
      name: "Atlas\\nforged",
      list: [{ path: "a\\u001B[31mb", count: 2 }],
      unchanged: null,
    });
    expect(input.name).toBe("Atlas\nforged");
  });

  it("escapes unsafe chars in safeJson while keeping data identical and valid JSON", () => {
    const data = {
      name: "a\u007Fb\u009Bc\u202Ed\u2028e\u2029f\u061C",
      secretField: fakeSkToken(),
      nested: ["line1\nline2", { tab: "a\tb" }],
    };
    const text = safeJson(data);
    expect(text).not.toMatch(/[\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/);
    expect(text).toContain("\n");
    expect(JSON.parse(text)).toEqual(data);
  });

  it("wraps sinks and formats BlockError vs Error", () => {
    const lines: string[] = [];
    lineSink((m) => lines.push(m))("one\ntwo");
    blockSink((m) => lines.push(m))("one\ntwo\r\u001B[31m");
    expect(lines).toEqual(["one\\ntwo", "one\ntwo\\r\\u001B[31m"]);

    expect(displayError(new Error("bad\nline"))).toBe("bad\\nline");
    expect(displayError(new BlockError("line1\nline2\r\u001B[31m"))).toBe("line1\nline2\\r\\u001B[31m");
    expect(displayError("raw\nstring")).toBe("raw\\nstring");
  });
});
