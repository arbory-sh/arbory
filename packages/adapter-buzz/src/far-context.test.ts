/**
 * Long memory files where a rule needs context that is far from the value: a part of the file
 * cannot show the secret alone. Only made-up data, joined from pieces at run time.
 */
import { bundleSourceOf, type BundleSource } from "@arbory/core";
import { scanTextForSecrets } from "@arbory/scanner";
import { describe, expect, it } from "vitest";
import { BorderScan } from "./border-scan.js";
import {
  _fitJsonRecordPrefix,
  importBundleToBuzzPack,
  NIP_AE_MAX_BODY_BYTES,
  SecretFoundError,
  streamBuzzPack,
} from "./index.js";
import { bundleOf, candidate } from "./stream-cases.js";

const KIB = 1024;
/** The documented limit: up to this length, a split file is also scanned as one text. */
const FULL_SCAN_LIMIT = 256 * KIB;
/** The text before the context, and a distance to the value that spans several parts and keeps below the limit. */
const LEAD = 20 * KIB;
const FAR = FULL_SCAN_LIMIT - 56 * KIB;
const PASSWORD = ["Zq8!mN3v", "K7pL2xW9rT"].join("");
const PASSWORD_BASE64 = Buffer.from(PASSWORD).toString("base64");
const DOCKER_AUTH = Buffer.from(["robot", PASSWORD].join(":")).toString("base64");
const TWILIO_SID = ["AC", "0f1e2d3c4b5a6978", "8796a5b4c3d2e1f0"].join("");
const TWILIO_TOKEN = ["9a8b7c6d5e4f3021", "1203f4e5d6c7b8a9"].join("");

type Order = "context-first" | "value-first";
type Variant = "secret" | "configmap" | "placeholder" | "separated";

interface Doc {
  text: string;
  contextAt: number;
  valueAt: number;
}

interface Format {
  name: string;
  ruleId: string;
  secrets: string[];
  orders: Order[];
  cleanVariants: Variant[];
  build(order: Order, lead: number, gap: number, variant: Variant): Doc;
}

/** At least `chars` characters of numbered filler. */
function filler(chars: number, unit: (n: string) => string): string {
  const out: string[] = [];
  for (let n = 0, length = 0; length < chars; n++) {
    const next = unit(String(n).padStart(6, "0"));
    out.push(next);
    length += next.length;
  }
  return out.join("");
}

/** `open`, `first`, `middle`, `second`, `close`, with the offsets of the context and the value. */
function assemble(order: Order, open: string, context: string, middle: string, value: string, close: string): Doc {
  const [first, second] = order === "context-first" ? [context, value] : [value, context];
  const text = open + first + middle + second + close;
  const firstAt = open.length;
  const secondAt = open.length + first.length + middle.length;
  return {
    text,
    contextAt: order === "context-first" ? firstAt : secondAt,
    valueAt: order === "context-first" ? secondAt : firstAt,
  };
}

const kindOf = (variant: Variant): string => (variant === "configmap" ? "ConfigMap" : "Secret");
const b64Value = (variant: Variant): string =>
  variant === "placeholder" ? Buffer.from("changeme").toString("base64") : PASSWORD_BASE64;
const textValue = (variant: Variant): string => (variant === "placeholder" ? "${DB_LOGIN}" : PASSWORD);

const prose = (chars: number): string => filler(chars, (n) => `A made-up note ${n} about the day and the work.\n`);

const yamlBlock: Format = {
  name: "Kubernetes block YAML",
  ruleId: "kubernetes-secret",
  secrets: [PASSWORD, PASSWORD_BASE64],
  orders: ["context-first", "value-first"],
  cleanVariants: ["configmap", "placeholder", "separated"],
  build(order, lead, gap, variant) {
    const context = `kind: ${kindOf(variant)}\nmetadata:\n  name: demo\n`;
    const value = `data:\n  db-login: ${b64Value(variant)}\ntype: Opaque\n`;
    let middle = filler(gap, (n) => `# a made-up note ${n} about this Secret and the day\n`);
    if (variant === "separated") middle = `${middle}---\n${order === "context-first" ? "apiVersion: v1\n" : ""}`;
    return assemble(order, `${prose(lead)}---\napiVersion: v1\n`, context, middle, value, "---\n" + prose(2 * KIB));
  },
};

const jsonFormat = (name: string, indent: boolean): Format => ({
  name,
  ruleId: "kubernetes-secret",
  secrets: [PASSWORD, PASSWORD_BASE64],
  orders: ["context-first", "value-first"],
  cleanVariants: ["configmap", "placeholder"],
  build(order, lead, gap, variant) {
    const nl = indent ? "\n" : "";
    const pad = (depth: number) => (indent ? "  ".repeat(depth) : "");
    const earlier = filler(lead, (n) => `${pad(2)}{"kind": "ConfigMap", "metadata": {"name": "demo-${n}"}},${nl}`);
    const open = `{${nl}${pad(1)}"apiVersion": "v1",${nl}${pad(1)}"kind": "List",${nl}${pad(1)}"items": [${nl}${earlier}${pad(2)}{${nl}`;
    const context = `${pad(3)}"kind": "${kindOf(variant)}"`;
    const value = `${pad(3)}"data": {"db-login": "${b64Value(variant)}"}`;
    const notes = filler(gap, (n) => `${pad(5)}"note-${n}": "a made-up note about the day",${nl}`);
    const middle = `,${nl}${pad(3)}"metadata": {${nl}${pad(4)}"annotations": {${nl}${notes}${pad(5)}"last": "end"${nl}${pad(4)}}${nl}${pad(3)}},${nl}`;
    return assemble(order, open, context, middle, value, `${nl}${pad(2)}}${nl}${pad(1)}]${nl}}`);
  },
});

const yamlFlow: Format = {
  name: "Kubernetes YAML flow",
  ruleId: "kubernetes-secret",
  secrets: [PASSWORD],
  orders: ["context-first", "value-first"],
  cleanVariants: ["configmap", "placeholder"],
  build(order, lead, gap, variant) {
    const context = `  kind: ${kindOf(variant)}`;
    const value = `  stringData: { db-login: "${textValue(variant)}" }`;
    const notes = filler(gap, (n) => `      note-${n}: "a made-up note about the day",\n`);
    const middle = `,\n  metadata: {\n    annotations: {\n${notes}    }\n  },\n`;
    return assemble(order, `${prose(lead)}---\n{\n  apiVersion: v1,\n`, context, middle, value, "\n}\n");
  },
};

const docker: Format = {
  name: "Docker config",
  ruleId: "docker-registry-auth",
  secrets: [PASSWORD, DOCKER_AUTH],
  orders: ["context-first"],
  cleanVariants: ["placeholder", "separated"],
  build(order, lead, gap, variant) {
    const earlier = filler(lead, (n) => `  "note-${n}": "a made-up note about the day",\n`);
    const auth = variant === "placeholder" ? Buffer.from("username:password").toString("base64") : DOCKER_AUTH;
    const entry = (n: string) => `    "registry-${n}.example.invalid": { "note": "made up" },\n`;
    // "separated": the auths object is closed long before the `auth` entry.
    const middle = variant === "separated" ? `  },\n  "other": {\n${filler(gap, entry)}` : filler(gap, entry);
    const value = `    "registry.example.invalid": { "auth": "${auth}" }\n`;
    return assemble(order, `{\n${earlier}`, `  "auths": {\n`, middle, value, "  }\n}\n");
  },
};

const twilio: Format = {
  name: "Twilio pair",
  ruleId: "twilio-credentials",
  secrets: [TWILIO_TOKEN],
  orders: ["context-first", "value-first"],
  cleanVariants: ["placeholder", "separated"],
  build(order, lead, gap, variant) {
    // "separated": no Account SID anywhere, so the token line alone is not a finding.
    const sid = variant === "separated" ? ["AC", "0".repeat(32)].join("") : TWILIO_SID;
    const token = variant === "placeholder" ? "0".repeat(32) : TWILIO_TOKEN;
    // "Auth Token:" would be a finding of the prose rule on its own line.
    return assemble(order, prose(lead), `Account SID: ${sid}\n`, prose(gap), `Token: ${token}\n`, prose(2 * KIB));
  },
};

const FORMATS: Format[] = [
  yamlBlock,
  jsonFormat("Kubernetes pretty JSON List", true),
  jsonFormat("Kubernetes one-line JSON", false),
  yamlFlow,
  docker,
  twilio,
];

/** The parts that the planner makes of this memory file. */
function partsOf(text: string): Array<{ start: number; text: string }> {
  const out: Array<{ start: number; text: string }> = [];
  let start = 0;
  for (let part = 1; start < text.length; part++) {
    const fitted = _fitJsonRecordPrefix(
      text,
      start,
      (value) => ({ slug: `mem/notes-p${part}`, value }),
      NIP_AE_MAX_BODY_BYTES,
    );
    out.push({ start, text: fitted.text });
    start = fitted.endIdx;
  }
  return out;
}

const bundleFor = (text: string) =>
  bundleOf({
    source: { runtime: "openclaw", runtime_agent_id: "far-context" },
    agent: { name: "far-context", display_name: "Far Context" },
    candidates: [
      candidate("workspace/memory/notes.md", "memory/notes.md", "memory_engram", text, { engram_slug: "mem/notes" }),
    ],
  });

/** A document where the context is `distance` characters from the first part border, on one side of it. */
function atBorder(format: Format, order: Order, distance: number): Doc {
  const gap = distance + 2 * KIB;
  let lead = 64 * KIB;
  let doc = format.build(order, lead, gap, "secret");
  for (let i = 0; i < 6; i++) {
    const border = partsOf(doc.text.trim())[1]!.start;
    const wanted = order === "context-first" ? border - distance : border + distance;
    const off = wanted - doc.contextAt;
    if (Math.abs(off) < 200) break;
    lead += off;
    doc = format.build(order, lead, gap, "secret");
  }
  const border = partsOf(doc.text.trim())[1]!.start;
  expect(Math.abs(Math.abs(border - doc.contextAt) - distance)).toBeLessThan(600);
  // The context and the value are on the two sides of the border.
  expect(doc.contextAt < border).not.toBe(doc.valueAt < border);
  return doc;
}

async function refusalOfStream(text: string): Promise<unknown> {
  try {
    const stream = await streamBuzzPack(bundleSourceOf(bundleFor(text)));
    for await (const _ of stream.files) {
      // drain
    }
  } catch (error) {
    return error;
  }
  return undefined;
}

function refusalOfSync(text: string): unknown {
  try {
    importBundleToBuzzPack(bundleFor(text), { targetMode: "pack" });
  } catch (error) {
    return error;
  }
  return undefined;
}

async function expectRefused(format: Pick<Format, "ruleId" | "secrets">, text: string): Promise<void> {
  const complete = scanTextForSecrets("full", text.trim());
  expect(complete.map((f) => f.rule_id)).toContain(format.ruleId);
  for (const [way, error] of [
    ["sync", refusalOfSync(text)],
    ["stream", await refusalOfStream(text)],
  ] as const) {
    expect(error, way).toBeInstanceOf(SecretFoundError);
    const refusal = error as SecretFoundError;
    expect(refusal.rule_ids, way).toContain(format.ruleId);
    const shown = `${refusal.message}\n${refusal.stack}\n${JSON.stringify(refusal)}`;
    for (const secret of format.secrets) expect(shown, way).not.toContain(secret);
  }
}

describe("context far from the value", () => {
  it("makes the same parts as the planner", () => {
    const text = prose(FAR).trim();
    const out = importBundleToBuzzPack(bundleFor(text), { targetMode: "pack" });
    const values = out.engrams.flatMap((e) => ("value" in e && e.slug.startsWith("mem/notes") ? [e.value] : []));
    expect(values).toEqual(partsOf(text).map((p) => p.text));
  });

  for (const format of FORMATS) {
    describe(format.name, () => {
      for (const order of format.orders) {
        it(`refuses with the context 12 KiB from the border (${order})`, async () => {
          await expectRefused(format, atBorder(format, order, 12 * KIB).text);
        });

        it(`refuses with the context 20 KiB from the border (${order})`, async () => {
          await expectRefused(format, atBorder(format, order, 20 * KIB).text);
        });

        it(`refuses with the context ${FAR / KIB} KiB from the value, over more than two parts (${order})`, async () => {
          const { text } = format.build(order, LEAD, FAR, "secret");
          expect(text.trim().length).toBeLessThanOrEqual(FULL_SCAN_LIMIT);
          const parts = partsOf(text.trim());
          expect(parts.length).toBeGreaterThan(2);
          for (const part of parts) expect(scanTextForSecrets("part", part.text)).toEqual([]);
          await expectRefused(format, text);
        });

        for (const variant of format.cleanVariants) {
          it(`accepts the clean counterpart "${variant}" (${order})`, async () => {
            const { text } = format.build(order, LEAD, FAR, variant);
            expect(text.trim().length).toBeLessThanOrEqual(FULL_SCAN_LIMIT);
            expect(scanTextForSecrets("full", text.trim())).toEqual([]);
            expect(refusalOfSync(text)).toBeUndefined();
            expect(await refusalOfStream(text)).toBeUndefined();
          });
        }
      }
    });
  }

  it("refuses a curl password option far after the command on one long line", async () => {
    const urls = filler(FAR, (n) => `https://host.example.invalid/made-up/${n} `);
    const text = `curl ${urls}-u robot:${PASSWORD} https://host.example.invalid/`;
    expect(text.length).toBeLessThanOrEqual(FULL_SCAN_LIMIT);
    expect(partsOf(text).length).toBeGreaterThan(2);
    expect(partAndBorderFindings(text)).toEqual([]);
    await expectRefused({ ruleId: "curl-basic-auth", secrets: [PASSWORD] }, text);
  });
});

/** What the planner scans without the scan of the whole text: each part, and each window around a border. */
function partAndBorderFindings(text: string): string[] {
  const borders = new BorderScan();
  const found: string[] = [];
  for (const part of partsOf(text)) {
    const window = borders.window(part.text);
    for (const piece of window === null ? [part.text] : [part.text, window]) {
      found.push(...scanTextForSecrets("piece", piece).map((f) => f.rule_id));
    }
    borders.push(part.text);
  }
  return found;
}

/** A Kubernetes Secret with its context far before the value, of exactly `length` characters. */
function manifestOfLength(length: number): string {
  const { text } = yamlBlock.build("context-first", LEAD, FAR, "secret");
  const head = text.trim();
  const padded = `${head}\n${prose(length - head.length)}`.slice(0, length - 1) + ".";
  expect(padded.trim()).toHaveLength(length);
  return padded;
}

describe("the size limit of the scan of the whole text", () => {
  it(`refuses a file of exactly ${FULL_SCAN_LIMIT} characters`, async () => {
    const text = manifestOfLength(FULL_SCAN_LIMIT);
    expect(partAndBorderFindings(text)).toEqual([]);
    await expectRefused(yamlBlock, text);
  });

  it("documented limit: accepts the same content with one character more", async () => {
    const text = `${manifestOfLength(FULL_SCAN_LIMIT)}.`;
    expect(text.trim()).toHaveLength(FULL_SCAN_LIMIT + 1);
    // A scan of the whole text would find the secret; no part or border shows it.
    expect(scanTextForSecrets("full", text).map((f) => f.rule_id)).toContain("kubernetes-secret");
    expect(partAndBorderFindings(text)).toEqual([]);
    expect(refusalOfSync(text)).toBeUndefined();
    expect(await refusalOfStream(text)).toBeUndefined();
  });

  it("pauses after the scan of the whole text, before it reads the next file", async () => {
    const text = prose(FULL_SCAN_LIMIT).slice(0, FULL_SCAN_LIMIT - 1) + ".";
    const bundle = bundleOf({
      source: { runtime: "openclaw", runtime_agent_id: "far-context" },
      agent: { name: "far-context", display_name: "Far Context" },
      candidates: [
        candidate("workspace/memory/notes.md", "memory/notes.md", "memory_engram", text, { engram_slug: "mem/notes" }),
        candidate("workspace/memory/second.md", "memory/second.md", "memory_engram", "second file", {
          engram_slug: "mem/second",
        }),
      ],
    });

    let turns = 0;
    let running = true;
    const tick = () => {
      if (!running) return;
      turns++;
      setImmediate(tick);
    };
    const turnsAtRead: number[] = [];
    const source: BundleSource = {
      manifest: bundle.manifest,
      read: (file) => {
        turnsAtRead.push(turns);
        return bundle.blobs.get(file.bundle_path)!;
      },
    };

    setImmediate(tick);
    try {
      const stream = await streamBuzzPack(source);
      await stream.files.return?.();
    } finally {
      running = false;
    }

    // One pause for each part, one for each border and one for the whole text.
    const parts = partsOf(text).length;
    expect(turnsAtRead[1]! - turnsAtRead[0]!).toBeGreaterThanOrEqual(parts + (parts - 1) + 1);
  });
});
