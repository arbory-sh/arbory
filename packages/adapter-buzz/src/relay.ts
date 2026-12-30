import type { CollectionResult, SkippedEntry } from "@arbory/core";
import { scanTextForSecrets } from "@arbory/scanner";
import { createHmac, randomBytes } from "node:crypto";
import {
  finalizeEvent,
  getPublicKey,
  nip19,
  nip44,
  verifyEvent,
  type Event as NostrEvent,
  type EventTemplate,
} from "nostr-tools";
import { hexToBytes } from "nostr-tools/utils";
import {
  assertNoSecrets,
  assertNoSecretsInValue,
  exportFromBuzzRelayEvents,
  HEX_64_RE,
  isValidNipAeMemSlug,
  isValidNipAeSlug,
  NIP_AE_KIND,
  NIP_AE_MAX_BODY_BYTES,
  NIP_AP_KIND,
  NIP_AP_MAX_BODY_BYTES,
  NIP_AP_SLUG_RE,
  SecretFoundError,
  toBuzzSlug,
  validateNipApContentObject,
  type BuzzImportOutput,
  type NipAeEngramBody,
  type NipApPersonaContent,
} from "./index.js";

const DEFAULT_RELAY_TIMEOUT_MS = 10_000;
const NIP42_AUTH_KIND = 22242;
const MAX_NIP42_AUTH_CHALLENGES = 3;

async function runConcurrentRelayOps(ops: Array<(signal: AbortSignal) => Promise<void>>): Promise<void> {
  const controller = new AbortController();
  let firstError: unknown = null;
  const wrapped = ops.map((op) =>
    op(controller.signal).catch((err) => {
      if (firstError === null) firstError = err;
      controller.abort();
      throw err;
    }),
  );
  await Promise.allSettled(wrapped);
  if (firstError !== null) {
    throw firstError;
  }
}

export interface ExportFromBuzzRelayParams {
  relayUrl: string;
  ownerSecretKeyHex: string;
  agentPubkeyHex: string;
  personaSlug?: string;
  timeoutMs?: number;
}

export interface PublishToBuzzRelayParams {
  relayUrl: string;
  output: BuzzImportOutput;
  ownerSecretKeyHex: string;
  agentSecretKeyHex: string;
  timeoutMs?: number;
}

export interface BuzzRelayPublishResult {
  relayUrl: string;
  ownerPubkeyHex: string;
  agentPubkeyHex: string;
  nipApEventId: string;
  nipAeEventIds: string[];
}

/**
 * Derives a deterministic, privacy-preserving NIP-AE `d` tag:
 * `lower_hex(HMAC-SHA256(K_c, utf8("agent-memory/v1/d-tag") || 0x00 || utf8(slug)))`
 */
export function deriveNipAeDTag(conversationKey: Uint8Array, slug: string): string {
  const hmac = createHmac("sha256", conversationKey);
  hmac.update(Buffer.from("agent-memory/v1/d-tag", "utf8"));
  hmac.update(Uint8Array.of(0x00));
  hmac.update(Buffer.from(slug, "utf8"));
  return hmac.digest("hex").toLowerCase();
}

function validateRelayUrl(relayUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(relayUrl);
  } catch {
    throw new Error("Invalid Buzz relay URL.");
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error("Invalid Buzz relay URL: expected ws:// or wss://.");
  }
  return parsed.toString();
}

function parseHex32(hex: string, label: string): { bytes: Uint8Array; normalizedHex: string } {
  const normalizedHex = hex.trim().toLowerCase();
  if (!HEX_64_RE.test(normalizedHex)) {
    throw new Error(`Invalid ${label}: expected 64-character hex string.`);
  }
  return { bytes: hexToBytes(normalizedHex), normalizedHex };
}

/**
 * Strict RFC 8259 JSON parser that rejects duplicate object keys and never leaks
 * raw source excerpts or secret values in error messages.
 */
function parseStrictJson(raw: string, context: string): unknown {
  let pos = 0;
  const len = raw.length;

  const skipWs = (): void => {
    while (pos < len) {
      const ch = raw.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        pos++;
      } else {
        break;
      }
    }
  };

  const fail = (reason: string): never => {
    throw new Error(`Invalid JSON in ${context}: ${reason}.`);
  };

  const parseString = (): string => {
    if (raw.charCodeAt(pos) !== 0x22) fail("expected string");
    pos++;
    let out = "";
    while (pos < len) {
      const code = raw.charCodeAt(pos++);
      if (code === 0x22) return out;
      if (code < 0x20) fail("unescaped control character in string");
      if (code === 0x5c) {
        if (pos >= len) fail("unterminated escape sequence");
        const esc = raw.charCodeAt(pos++);
        switch (esc) {
          case 0x22:
            out += '"';
            break;
          case 0x5c:
            out += "\\";
            break;
          case 0x2f:
            out += "/";
            break;
          case 0x62:
            out += "\b";
            break;
          case 0x66:
            out += "\f";
            break;
          case 0x6e:
            out += "\n";
            break;
          case 0x72:
            out += "\r";
            break;
          case 0x74:
            out += "\t";
            break;
          case 0x75: {
            const hex = raw.slice(pos, pos + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("invalid unicode escape");
            out += String.fromCharCode(Number.parseInt(hex, 16));
            pos += 4;
            break;
          }
          default:
            fail("invalid escape character");
        }
      } else {
        out += String.fromCharCode(code);
      }
    }
    return fail("unterminated string");
  };

  const parseNumber = (): number => {
    const start = pos;
    if (raw.charCodeAt(pos) === 0x2d) pos++;
    if (pos >= len) fail("invalid number");
    if (raw.charCodeAt(pos) === 0x30) {
      pos++;
    } else if (raw.charCodeAt(pos) >= 0x31 && raw.charCodeAt(pos) <= 0x39) {
      while (pos < len && raw.charCodeAt(pos) >= 0x30 && raw.charCodeAt(pos) <= 0x39) pos++;
    } else {
      fail("invalid number");
    }
    if (pos < len && raw.charCodeAt(pos) === 0x2e) {
      pos++;
      if (pos >= len || raw.charCodeAt(pos) < 0x30 || raw.charCodeAt(pos) > 0x39) fail("invalid number fraction");
      while (pos < len && raw.charCodeAt(pos) >= 0x30 && raw.charCodeAt(pos) <= 0x39) pos++;
    }
    if (pos < len && (raw.charCodeAt(pos) === 0x65 || raw.charCodeAt(pos) === 0x45)) {
      pos++;
      if (pos < len && (raw.charCodeAt(pos) === 0x2b || raw.charCodeAt(pos) === 0x2d)) pos++;
      if (pos >= len || raw.charCodeAt(pos) < 0x30 || raw.charCodeAt(pos) > 0x39) fail("invalid number exponent");
      while (pos < len && raw.charCodeAt(pos) >= 0x30 && raw.charCodeAt(pos) <= 0x39) pos++;
    }
    const num = Number(raw.slice(start, pos));
    if (!Number.isFinite(num)) fail("non-finite number");
    return num;
  };

  const parseArray = (): unknown[] => {
    pos++; // '['
    skipWs();
    const arr: unknown[] = [];
    if (pos < len && raw.charCodeAt(pos) === 0x5d) {
      pos++;
      return arr;
    }
    while (true) {
      arr.push(parseValue());
      skipWs();
      if (pos >= len) fail("unterminated array");
      const ch = raw.charCodeAt(pos++);
      if (ch === 0x5d) return arr;
      if (ch !== 0x2c) fail("expected ',' or ']' in array");
      skipWs();
    }
  };

  const parseObject = (): Record<string, unknown> => {
    pos++; // '{'
    skipWs();
    const obj: Record<string, unknown> = {};
    const seenKeys = new Set<string>();
    if (pos < len && raw.charCodeAt(pos) === 0x7d) {
      pos++;
      return obj;
    }
    while (true) {
      skipWs();
      if (pos >= len || raw.charCodeAt(pos) !== 0x22) fail("expected object key");
      const key = parseString();
      if (seenKeys.has(key)) {
        fail("duplicate object key");
      }
      seenKeys.add(key);
      skipWs();
      if (pos >= len || raw.charCodeAt(pos) !== 0x3a) fail("expected ':' after object key");
      pos++;
      skipWs();
      const value = parseValue();
      Object.defineProperty(obj, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      skipWs();
      if (pos >= len) fail("unterminated object");
      const ch = raw.charCodeAt(pos++);
      if (ch === 0x7d) return obj;
      if (ch !== 0x2c) fail("expected ',' or '}' in object");
    }
  };

  const parseValue = (): unknown => {
    skipWs();
    if (pos >= len) fail("unexpected end of input");
    const ch = raw.charCodeAt(pos);
    if (ch === 0x7b) return parseObject();
    if (ch === 0x5b) return parseArray();
    if (ch === 0x22) return parseString();
    if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) return parseNumber();
    if (raw.startsWith("true", pos)) {
      pos += 4;
      return true;
    }
    if (raw.startsWith("false", pos)) {
      pos += 5;
      return false;
    }
    if (raw.startsWith("null", pos)) {
      pos += 4;
      return null;
    }
    return fail("unexpected token");
  };

  const result = parseValue();
  skipWs();
  if (pos !== len) fail("unexpected trailing data");
  return result;
}

function getTagsByName(tags: unknown[], name: string): string[][] {
  const matches: string[][] = [];
  for (const tag of tags) {
    if (Array.isArray(tag) && tag[0] === name) {
      matches.push(tag.map((v) => String(v)));
    }
  }
  return matches;
}

function isNostrEventShape(value: unknown): value is NostrEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const ev = value as Record<string, unknown>;
  return (
    typeof ev.id === "string" &&
    typeof ev.pubkey === "string" &&
    typeof ev.created_at === "number" &&
    Number.isInteger(ev.created_at) &&
    typeof ev.kind === "number" &&
    Array.isArray(ev.tags) &&
    typeof ev.content === "string" &&
    typeof ev.sig === "string"
  );
}

function selectHeadEvent<T extends { created_at: number; id: string }>(existing: T | undefined, candidate: T): T {
  if (!existing) return candidate;
  if (candidate.created_at > existing.created_at) return candidate;
  if (candidate.created_at === existing.created_at && candidate.id < existing.id) return candidate;
  return existing;
}

function decodeWsMessageText(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  return String(data);
}

function createNip42AuthEvent(relayUrl: string, challenge: string, secretKeyBytes: Uint8Array): NostrEvent {
  const authTemplate: EventTemplate = {
    kind: NIP42_AUTH_KIND,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ["relay", relayUrl],
      ["challenge", challenge],
    ],
    content: "",
  };
  return finalizeEvent(authTemplate, secretKeyBytes);
}

/**
 * Executes one or more Nostr `REQ` subscriptions over WebSocket with full NIP-42 AUTH support.
 */
async function queryRelaySubscriptions(params: {
  relayUrl: string;
  subscriptions: Array<{ subId: string; filter: Record<string, unknown> }>;
  authSecretKeyBytes?: Uint8Array;
  timeoutMs: number;
  signal?: AbortSignal;
  onEvent: (subId: string, rawEv: unknown) => void;
}): Promise<void> {
  const { relayUrl, subscriptions, authSecretKeyBytes, timeoutMs, signal, onEvent } = params;
  if (subscriptions.length === 0) return;
  if (signal?.aborted) {
    throw new Error("Buzz relay operation aborted.");
  }

  const filterBySubId = new Map(subscriptions.map((s) => [s.subId, s.filter]));
  const eosePending = new Set(subscriptions.map((s) => s.subId));

  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(relayUrl);
    let settled = false;
    let currentChallenge: string | null = null;
    let authedChallenge: string | null = null;
    let pendingAuthId: string | null = null;
    let authAttempts = 0;
    const subsNeedingAuthRetry = new Set<string>();
    const retriedSubsForChallenge = new Set<string>();

    const onAbort = (): void => {
      fail(new Error("Buzz relay operation aborted."));
    };

    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        try {
          ws.close();
        } catch {
          // ignore close errors during cleanup
        }
      }
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (): void => {
      if (settled) return;
      settled = true;
      if (ws.readyState === WebSocket.OPEN) {
        try {
          for (const sub of subscriptions) {
            ws.send(JSON.stringify(["CLOSE", sub.subId]));
          }
        } catch {
          // ignore send errors on close
        }
      }
      cleanup();
      resolve();
    };

    const retrySub = (subId: string, challengeKey: string): void => {
      const filter = filterBySubId.get(subId);
      if (!filter) return;
      subsNeedingAuthRetry.delete(subId);
      retriedSubsForChallenge.add(`${challengeKey}:${subId}`);
      ws.send(JSON.stringify(["REQ", subId, filter]));
    };

    const timer = setTimeout(() => {
      fail(new Error(`Timed out waiting for Buzz relay response after ${timeoutMs}ms.`));
    }, timeoutMs);

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    ws.addEventListener("open", () => {
      try {
        if (settled) return;
        for (const sub of subscriptions) {
          ws.send(JSON.stringify(["REQ", sub.subId, sub.filter]));
        }
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });

    ws.addEventListener("message", (msgEvent) => {
      try {
        if (settled) return;
        const frame = parseStrictJson(decodeWsMessageText(msgEvent.data), "relay message");
        if (!Array.isArray(frame) || frame.length < 2 || typeof frame[0] !== "string") {
          return;
        }

        const msgType = frame[0];
        if (msgType === "AUTH" && typeof frame[1] === "string") {
          const challenge = frame[1];
          if (!authSecretKeyBytes) return;
          if (challenge !== currentChallenge) {
            if (authAttempts >= MAX_NIP42_AUTH_CHALLENGES) {
              fail(new Error(`Relay exceeded maximum NIP-42 AUTH challenges (${MAX_NIP42_AUTH_CHALLENGES}).`));
              return;
            }
            authAttempts++;
            currentChallenge = challenge;
            authedChallenge = null;
            const authEv = createNip42AuthEvent(relayUrl, challenge, authSecretKeyBytes);
            pendingAuthId = authEv.id;
            ws.send(JSON.stringify(["AUTH", authEv]));
          }
        } else if (msgType === "OK" && typeof frame[1] === "string") {
          const eventId = frame[1];
          const accepted = Boolean(frame[2]);
          const message = typeof frame[3] === "string" ? frame[3] : "";
          if (eventId === pendingAuthId) {
            pendingAuthId = null;
            if (!accepted) {
              fail(new Error(`NIP-42 authentication failed${message ? `: ${message}` : "."}`));
              return;
            }
            authedChallenge = currentChallenge;
            if (authedChallenge) {
              for (const subId of [...subsNeedingAuthRetry]) {
                retrySub(subId, authedChallenge);
              }
            }
          }
        } else if (msgType === "EVENT" && frame.length >= 3 && typeof frame[1] === "string") {
          onEvent(frame[1], frame[2]);
        } else if (msgType === "EOSE" && typeof frame[1] === "string") {
          eosePending.delete(frame[1]);
          if (eosePending.size === 0) {
            succeed();
          }
        } else if (msgType === "CLOSED" && typeof frame[1] === "string") {
          const subId = frame[1];
          const reason = typeof frame[2] === "string" ? frame[2] : "";
          if (!eosePending.has(subId)) return;

          if (/auth-required/i.test(reason) && authSecretKeyBytes) {
            if (
              authedChallenge &&
              currentChallenge === authedChallenge &&
              retriedSubsForChallenge.has(`${authedChallenge}:${subId}`)
            ) {
              fail(new Error(`Relay closed subscription before EOSE after NIP-42 auth${reason ? `: ${reason}` : "."}`));
              return;
            }
            subsNeedingAuthRetry.add(subId);
            if (authedChallenge && currentChallenge === authedChallenge && !pendingAuthId) {
              retrySub(subId, authedChallenge);
            }
            return;
          }

          fail(new Error(`Relay closed subscription before EOSE${reason ? `: ${reason}` : "."}`));
        }
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });

    ws.addEventListener("error", () => {
      try {
        if (settled) return;
        fail(new Error("WebSocket error communicating with Buzz relay."));
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });

    ws.addEventListener("close", () => {
      try {
        if (!settled) {
          fail(new Error("Buzz relay closed WebSocket connection before completing query."));
        }
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

/**
 * Publishes signed Nostr events over WebSocket and waits for `OK` acks, with NIP-42 AUTH handshake/retry.
 */
async function publishEventsAndWaitForOk(params: {
  relayUrl: string;
  events: NostrEvent[];
  authSecretKeyBytes?: Uint8Array;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<void> {
  const { relayUrl, events, authSecretKeyBytes, timeoutMs, signal } = params;
  if (events.length === 0) return;
  if (signal?.aborted) {
    throw new Error("Buzz relay publish operation aborted.");
  }

  const eventById = new Map(events.map((ev) => [ev.id, ev]));
  const pendingIds = new Set(events.map((ev) => ev.id));

  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(relayUrl);
    let settled = false;
    let currentChallenge: string | null = null;
    let authedChallenge: string | null = null;
    let pendingAuthId: string | null = null;
    let authAttempts = 0;
    const eventsNeedingAuthRetry = new Set<string>();
    const retriedEventsForChallenge = new Set<string>();

    const onAbort = (): void => {
      fail(new Error("Buzz relay publish operation aborted."));
    };

    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        try {
          ws.close();
        } catch {
          // ignore close errors during cleanup
        }
      }
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const retryEvent = (eventId: string, challengeKey: string): void => {
      const ev = eventById.get(eventId);
      if (!ev) return;
      eventsNeedingAuthRetry.delete(eventId);
      retriedEventsForChallenge.add(`${challengeKey}:${eventId}`);
      ws.send(JSON.stringify(["EVENT", ev]));
    };

    const timer = setTimeout(() => {
      fail(new Error(`Timed out waiting for relay OK acknowledgements after ${timeoutMs}ms.`));
    }, timeoutMs);

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    ws.addEventListener("open", () => {
      try {
        if (settled) return;
        for (const ev of events) {
          ws.send(JSON.stringify(["EVENT", ev]));
        }
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });

    ws.addEventListener("message", (msgEvent) => {
      try {
        if (settled) return;
        const frame = parseStrictJson(decodeWsMessageText(msgEvent.data), "relay OK response");
        if (!Array.isArray(frame) || frame.length < 2 || typeof frame[0] !== "string") {
          return;
        }

        const msgType = frame[0];
        if (msgType === "AUTH" && typeof frame[1] === "string") {
          const challenge = frame[1];
          if (!authSecretKeyBytes) return;
          if (challenge !== currentChallenge) {
            if (authAttempts >= MAX_NIP42_AUTH_CHALLENGES) {
              fail(new Error(`Relay exceeded maximum NIP-42 AUTH challenges (${MAX_NIP42_AUTH_CHALLENGES}).`));
              return;
            }
            authAttempts++;
            currentChallenge = challenge;
            authedChallenge = null;
            const authEv = createNip42AuthEvent(relayUrl, challenge, authSecretKeyBytes);
            pendingAuthId = authEv.id;
            ws.send(JSON.stringify(["AUTH", authEv]));
          }
          return;
        }

        if (msgType !== "OK" || typeof frame[1] !== "string") {
          return;
        }

        const eventId = frame[1];
        const accepted = Boolean(frame[2]);
        const message = typeof frame[3] === "string" ? frame[3] : "";

        if (eventId === pendingAuthId) {
          pendingAuthId = null;
          if (!accepted) {
            fail(new Error(`NIP-42 authentication failed${message ? `: ${message}` : "."}`));
            return;
          }
          authedChallenge = currentChallenge;
          if (authedChallenge) {
            for (const retryId of [...eventsNeedingAuthRetry]) {
              retryEvent(retryId, authedChallenge);
            }
          }
          return;
        }

        if (!pendingIds.has(eventId)) return;

        if (accepted) {
          pendingIds.delete(eventId);
          eventsNeedingAuthRetry.delete(eventId);
          if (pendingIds.size === 0) {
            succeed();
          }
          return;
        }

        if (/auth-required/i.test(message) && authSecretKeyBytes) {
          if (
            authedChallenge &&
            currentChallenge === authedChallenge &&
            retriedEventsForChallenge.has(`${authedChallenge}:${eventId}`)
          ) {
            fail(new Error(`Relay rejected event ${eventId} after NIP-42 auth${message ? `: ${message}` : "."}`));
            return;
          }
          eventsNeedingAuthRetry.add(eventId);
          if (authedChallenge && currentChallenge === authedChallenge && !pendingAuthId) {
            retryEvent(eventId, authedChallenge);
          }
          return;
        }

        fail(new Error(`Relay rejected event ${eventId}${message ? `: ${message}` : "."}`));
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });

    ws.addEventListener("error", () => {
      try {
        if (settled) return;
        fail(new Error("WebSocket error publishing to Buzz relay."));
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });

    ws.addEventListener("close", () => {
      try {
        if (!settled) {
          fail(new Error("Buzz relay closed WebSocket connection before acknowledging all events."));
        }
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

function validateAndParseNipApEvent(
  rawEv: NostrEvent,
  ownerPubkeyHex: string,
  targetSlug?: string,
):
  | { ok: true; dTag: string; content: NipApPersonaContent }
  | { ok: false; reason: string; envVarsDetected?: boolean; secretError?: SecretFoundError } {
  if (rawEv.kind !== NIP_AP_KIND || rawEv.pubkey !== ownerPubkeyHex) {
    return { ok: false, reason: "kind or pubkey mismatch" };
  }
  if (!verifyEvent(rawEv)) {
    return { ok: false, reason: "invalid NIP-01 signature" };
  }
  const dTags = getTagsByName(rawEv.tags, "d");
  const pTags = getTagsByName(rawEv.tags, "p");
  if (dTags.length !== 1 || typeof dTags[0]?.[1] !== "string" || !NIP_AP_SLUG_RE.test(dTags[0][1])) {
    return { ok: false, reason: "invalid NIP-AP d tag cardinality or slug" };
  }
  if (pTags.length > 0) {
    return { ok: false, reason: "public NIP-AP event must not contain p tags" };
  }
  const dTag = dTags[0][1];
  if (targetSlug && dTag !== targetSlug) {
    return { ok: false, reason: "target slug mismatch" };
  }
  if (Buffer.byteLength(rawEv.content, "utf8") > NIP_AP_MAX_BODY_BYTES) {
    return { ok: false, reason: `NIP-AP content exceeds ${NIP_AP_MAX_BODY_BYTES}-byte limit` };
  }
  try {
    const parsed = parseStrictJson(rawEv.content, "NIP-AP event content");
    const content = validateNipApContentObject(parsed, "NIP-AP event content");
    assertNoSecretsInValue("NIP-AP event content", parsed, () => [`nip-ap:30175:${dTag}`]);
    assertNoSecretsInValue("NIP-AP event tags", rawEv.tags.flat(), () => [`nip-ap:30175:${dTag}`]);
    return { ok: true, dTag, content };
  } catch (err) {
    const msg = (err as Error).message;
    const secretError = err instanceof SecretFoundError ? err : undefined;
    return { ok: false, reason: msg, envVarsDetected: !secretError && /env_vars/i.test(msg), secretError };
  }
}

/**
 * Connects to a Buzz Nostr relay, fetches `NIP-AP` (`kind:30175`) and `NIP-AE` (`kind:30174`)
 * events for the owner/agent pair, verifies NIP-01 Schnorr signatures before decrypting,
 * verifies `d`/`p` tag cardinality and `d`-tag HMAC bindings, isolates & discards invalid candidates,
 * applies NIP-AE head selection and tombstone removal, and returns a secret-free `CollectionResult`.
 */
export async function exportFromBuzzRelay(params: ExportFromBuzzRelayParams): Promise<CollectionResult> {
  const relayUrl = validateRelayUrl(params.relayUrl);
  const timeoutMs = params.timeoutMs ?? DEFAULT_RELAY_TIMEOUT_MS;

  let ownerBytes: Uint8Array | null = null;
  let conversationKey: Uint8Array | null = null;
  try {
    const ownerSecretKeyBytes = (ownerBytes = parseHex32(params.ownerSecretKeyHex, "ownerSecretKeyHex").bytes);
    const { normalizedHex: agentPubkeyHex } = parseHex32(params.agentPubkeyHex, "agentPubkeyHex");
    const ownerPubkeyHex = getPublicKey(ownerSecretKeyBytes);
    const targetSlug = params.personaSlug ? toBuzzSlug(params.personaSlug) : undefined;
    const skippedDiagnostics: SkippedEntry[] = [];

    const {
      apEventsByDTag, verifiedAeEvents, apRejectionReasons, sawEnvVarsError, secretError,
    } = await fetchRelayEvents({
      relayUrl,
      ownerPubkeyHex,
      ownerSecretKeyBytes,
      agentPubkeyHex,
      targetSlug,
      timeoutMs,
      skippedDiagnostics,
    });

    // Select NIP-AP head event among valid candidates
    let selectedDTag: string | undefined;
    let selectedApHead: { event: NostrEvent; content: NipApPersonaContent; id: string; created_at: number } | undefined;
    if (targetSlug) {
      selectedDTag = targetSlug;
      selectedApHead = apEventsByDTag.get(targetSlug);
    } else {
      for (const [dTag, candidate] of apEventsByDTag.entries()) {
        const winner = selectHeadEvent(selectedApHead, candidate);
        if (winner === candidate) {
          selectedApHead = candidate;
          selectedDTag = dTag;
        }
      }
    }

    if (!selectedApHead || !selectedDTag) {
      if (sawEnvVarsError) {
        throw new Error("NIP-AP prohibited field `env_vars` detected; refusing to export secrets from public persona.");
      }
      if (secretError) throw secretError;
      if (apRejectionReasons.length > 0) {
        throw new Error(`No valid NIP-AP (kind:30175) persona event found on relay: ${apRejectionReasons.join("; ")}`);
      }
      throw new Error("No matching NIP-AP (kind:30175) persona event found on relay.");
    }

    // Derive K_c transiently in memory AFTER signature verification (NIP-AE rule 2)
    conversationKey = nip44.v2.utils.getConversationKey(ownerSecretKeyBytes, agentPubkeyHex);

    type VerifiedEngramCandidate = {
      id: string;
      created_at: number;
      body: NipAeEngramBody | null;
    };
    const aeHeadsByDTag = new Map<string, VerifiedEngramCandidate>();

    for (const { event, dTag } of verifiedAeEvents) {
      let normalizedBody: NipAeEngramBody | null;
      try {
        let plaintext: string;
        try {
          plaintext = nip44.v2.decrypt(event.content, conversationKey);
        } catch {
          throw new Error("NIP-44 decryption failed");
        }

        const parsedBody = parseStrictJson(plaintext, `NIP-AE event ${event.id}`);
        if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
          throw new Error("decrypted body is not a JSON object");
        }
        const rec = parsedBody as Record<string, unknown>;
        if (typeof rec.slug !== "string" || !isValidNipAeSlug(rec.slug)) {
          throw new Error("invalid or overlong slug");
        }

        const expectedDTag = deriveNipAeDTag(conversationKey, rec.slug);
        if (expectedDTag !== dTag) {
          throw new Error("d-tag HMAC mismatch");
        }

        if (rec.slug === "core") {
          // NIP-AE core body: `profile` MUST be a string; ignore unknown fields like `value: null`.
          if (typeof rec.profile !== "string") {
            throw new Error("invalid core body (profile must be a string)");
          }
          normalizedBody = { slug: "core", profile: rec.profile };
        } else if (isValidNipAeMemSlug(rec.slug)) {
          if (rec.value === null) {
            normalizedBody = null; // tombstone
          } else if (typeof rec.value === "string") {
            normalizedBody = { slug: rec.slug, value: rec.value };
          } else {
            throw new Error("invalid memory body (value must be string or null)");
          }
        } else {
          throw new Error("invalid slug");
        }
      } catch (err) {
        skippedDiagnostics.push({
          path: `nip-ae:${event.id}`,
          reason: "excluded_by_adapter",
          detail: `Discarded invalid NIP-AE candidate: ${(err as Error).message}`,
        });
        continue;
      }

      const candidate: VerifiedEngramCandidate = {
        id: event.id,
        created_at: event.created_at,
        body: normalizedBody,
      };
      aeHeadsByDTag.set(dTag, selectHeadEvent(aeHeadsByDTag.get(dTag), candidate));
    }

    const engrams: NipAeEngramBody[] = [];
    for (const head of aeHeadsByDTag.values()) {
      if (head.body !== null) {
        engrams.push(head.body);
      }
    }

    return exportFromBuzzRelayEvents({
      personaSlug: selectedDTag,
      nipApContent: selectedApHead.content,
      engrams,
      agentNpub: nip19.npubEncode(agentPubkeyHex),
      relayUrl,
      skipped: skippedDiagnostics,
    });
  } finally {
    if (ownerBytes) ownerBytes.fill(0);
    if (conversationKey) conversationKey.fill(0);
  }
}

async function fetchRelayEvents(params: {
  relayUrl: string;
  ownerPubkeyHex: string;
  ownerSecretKeyBytes: Uint8Array;
  agentPubkeyHex: string;
  targetSlug?: string;
  timeoutMs: number;
  skippedDiagnostics: SkippedEntry[];
}): Promise<{
  apEventsByDTag: Map<
    string,
    { event: NostrEvent; content: NipApPersonaContent; id: string; created_at: number }
  >;
  verifiedAeEvents: Array<{ event: NostrEvent; dTag: string }>;
  apRejectionReasons: string[];
  sawEnvVarsError: boolean;
  secretError?: SecretFoundError;
}> {
  const { relayUrl, ownerPubkeyHex, ownerSecretKeyBytes, agentPubkeyHex, targetSlug, timeoutMs, skippedDiagnostics } =
    params;
  const subAp = `ap-${randomBytes(6).toString("hex")}`;
  const subAe = `ae-${randomBytes(6).toString("hex")}`;

  const apEventsByDTag = new Map<
    string,
    { event: NostrEvent; content: NipApPersonaContent; id: string; created_at: number }
  >();
  const verifiedAeEvents: Array<{ event: NostrEvent; dTag: string }> = [];
  const apRejectionReasons: string[] = [];
  let sawEnvVarsError = false;
  let secretError: SecretFoundError | undefined;

  const filterAp: Record<string, unknown> = {
    kinds: [NIP_AP_KIND],
    authors: [ownerPubkeyHex],
    ...(targetSlug ? { "#d": [targetSlug] } : {}),
  };
  const filterAe: Record<string, unknown> = {
    kinds: [NIP_AE_KIND],
    authors: [agentPubkeyHex],
    "#p": [ownerPubkeyHex],
  };

  await queryRelaySubscriptions({
    relayUrl,
    subscriptions: [
      { subId: subAp, filter: filterAp },
      { subId: subAe, filter: filterAe },
    ],
    authSecretKeyBytes: ownerSecretKeyBytes,
    timeoutMs,
    onEvent: (subId, rawEv) => {
      if (!isNostrEventShape(rawEv)) {
        skippedDiagnostics.push({
          path: subId === subAp ? "nip-ap:malformed" : "nip-ae:malformed",
          reason: "excluded_by_adapter",
          detail: "Discarded malformed Nostr event frame from relay",
        });
        return;
      }

      if (subId === subAp) {
        if (rawEv.kind !== NIP_AP_KIND || rawEv.pubkey !== ownerPubkeyHex) return;
        const checked = validateAndParseNipApEvent(rawEv, ownerPubkeyHex, targetSlug);
        if (!checked.ok) {
          if (checked.reason !== "target slug mismatch") {
            if (checked.envVarsDetected) sawEnvVarsError = true;
            if (checked.secretError && !secretError) secretError = checked.secretError;
            apRejectionReasons.push(checked.reason);
            skippedDiagnostics.push({
              path: `nip-ap:${rawEv.id}`,
              reason: "excluded_by_adapter",
              detail: `Discarded invalid NIP-AP candidate: ${checked.reason}`,
            });
          }
          return;
        }
        const candidate = {
          event: rawEv,
          content: checked.content,
          id: rawEv.id,
          created_at: rawEv.created_at,
        };
        apEventsByDTag.set(checked.dTag, selectHeadEvent(apEventsByDTag.get(checked.dTag), candidate));
      } else if (subId === subAe) {
        if (rawEv.kind !== NIP_AE_KIND || rawEv.pubkey !== agentPubkeyHex) return;
        // NIP-AE rule 1: exact single `d` (64 lowercase hex) and exact single `p` (ownerPubkeyHex)
        const dTags = getTagsByName(rawEv.tags, "d");
        const pTags = getTagsByName(rawEv.tags, "p");
        if (dTags.length !== 1 || typeof dTags[0]?.[1] !== "string" || !HEX_64_RE.test(dTags[0][1])) {
          skippedDiagnostics.push({
            path: `nip-ae:${rawEv.id}`,
            reason: "excluded_by_adapter",
            detail: `Discarded invalid NIP-AE candidate: expected exactly 1 64-hex d tag (got ${dTags.length})`,
          });
          return;
        }
        if (pTags.length !== 1 || typeof pTags[0]?.[1] !== "string") {
          skippedDiagnostics.push({
            path: `nip-ae:${rawEv.id}`,
            reason: "excluded_by_adapter",
            detail: `Discarded invalid NIP-AE candidate: expected exactly 1 p tag (got ${pTags.length})`,
          });
          return;
        }
        if (pTags[0][1] !== ownerPubkeyHex) {
          return;
        }
        // NIP-AE rule 2: verify NIP-01 Schnorr signature BEFORE decrypting
        if (!verifyEvent(rawEv)) {
          skippedDiagnostics.push({
            path: `nip-ae:${rawEv.id}`,
            reason: "excluded_by_adapter",
            detail: "Discarded invalid NIP-AE candidate: invalid NIP-01 signature",
          });
          return;
        }
        verifiedAeEvents.push({ event: rawEv, dTag: dTags[0][1] });
      }
    },
  });

  return { apEventsByDTag, verifiedAeEvents, apRejectionReasons, sawEnvVarsError, secretError };
}

/**
 * Signs and publishes a migrated `BuzzImportOutput` to a Buzz Nostr relay:
 * - Validates outgoing NIP-AP envelope, required/optional fields, 65,535-byte ceiling, and secret guard
 * - Queries existing relay heads & computes monotonic `created_at = max(now, head.created_at + 1)`
 * - Supports NIP-42 `AUTH` handshakes with dual-key auth (`ownerSecretKeyHex` for NIP-AP, `agentSecretKeyHex` for NIP-AE)
 * - Verifies post-publish heads on the relay to surface any write conflicts cleanly.
 */
export async function publishToBuzzRelay(params: PublishToBuzzRelayParams): Promise<BuzzRelayPublishResult> {
  const relayUrl = validateRelayUrl(params.relayUrl);
  const timeoutMs = params.timeoutMs ?? DEFAULT_RELAY_TIMEOUT_MS;

  let ownerBytes: Uint8Array | null = null;
  let agentBytes: Uint8Array | null = null;
  let conversationKey: Uint8Array | null = null;

  try {
    const ownerSecretKeyBytes = (ownerBytes = parseHex32(params.ownerSecretKeyHex, "ownerSecretKeyHex").bytes);
    const agentSecretKeyBytes = (agentBytes = parseHex32(params.agentSecretKeyHex, "agentSecretKeyHex").bytes);
    const ownerPubkeyHex = getPublicKey(ownerSecretKeyBytes);
    const agentPubkeyHex = getPublicKey(agentSecretKeyBytes);

    // 1. Validate outgoing NIP-AP event envelope, fields, byte ceiling, and secret guard
    const outgoingAp = params.output.nipApEvent;
    if (outgoingAp.kind !== NIP_AP_KIND) {
      throw new Error(`Expected NIP-AP kind ${NIP_AP_KIND}.`);
    }
    if (!Array.isArray(outgoingAp.tags)) {
      throw new Error("Invalid output.nipApEvent.tags: expected array.");
    }
    for (const [tIdx, tag] of outgoingAp.tags.entries()) {
      if (!Array.isArray(tag) || !tag.every((item) => typeof item === "string")) {
        throw new Error(`Invalid output.nipApEvent.tags[${tIdx}]: expected array of strings.`);
      }
    }
    assertNoSecretsInValue("nip-ap:tags", outgoingAp.tags.flat());

    const apDTags = getTagsByName(outgoingAp.tags, "d");
    const apPTags = getTagsByName(outgoingAp.tags, "p");
    if (apDTags.length !== 1 || typeof apDTags[0]?.[1] !== "string" || !NIP_AP_SLUG_RE.test(apDTags[0][1])) {
      throw new Error("Invalid output.nipApEvent: must have exactly one valid NIP-AP `d` tag slug.");
    }
    if (apPTags.length > 0) {
      throw new Error("Invalid output.nipApEvent: public NIP-AP events must not carry `p` tags.");
    }
    const apSlug = apDTags[0][1];

    if (typeof outgoingAp.content !== "string") {
      throw new Error("Invalid output.nipApEvent.content: expected JSON string.");
    }
    if (Buffer.byteLength(outgoingAp.content, "utf8") > NIP_AP_MAX_BODY_BYTES) {
      throw new Error(`NIP-AP event content exceeds ${NIP_AP_MAX_BODY_BYTES}-byte limit.`);
    }
    const mappedSources = (match: (target: string) => boolean): string[] =>
      params.output.report.mappings.flatMap((m) =>
        m.target_path !== null && match(m.target_path) ? [m.source_path] : [],
      );
    const parsedAp = parseStrictJson(outgoingAp.content, "output.nipApEvent.content");
    validateNipApContentObject(parsedAp, "output.nipApEvent.content", { requireNonEmptyPrompt: true });
    const apContentSources = (): string[] => {
      const sysPrompt = (parsedAp as { system_prompt?: unknown }).system_prompt;
      if (typeof sysPrompt !== "string" || scanTextForSecrets("prompt", sysPrompt).length === 0) return [];
      return mappedSources((t) => t === "buzz-nip-ap.json#system_prompt" || t.endsWith(".persona.md"));
    };
    assertNoSecrets("nip-ap:content", outgoingAp.content, apContentSources);
    assertNoSecretsInValue("nip-ap:content", parsedAp, apContentSources);

    // 2. Validate outgoing NIP-AE engrams, derive d-tags, check secrets & 65,535-byte ceilings
    conversationKey = nip44.v2.utils.getConversationKey(agentSecretKeyBytes, ownerPubkeyHex);
    const seenEngramSlugs = new Set<string>();
    const preparedEngrams: Array<{ engram: NipAeEngramBody; plaintext: string; dTag: string; tags: string[][] }> = [];

    for (const engram of params.output.engrams) {
      if (!engram || typeof engram !== "object" || typeof engram.slug !== "string" || !isValidNipAeSlug(engram.slug)) {
        throw new Error(`Invalid NIP-AE engram slug "${String((engram as { slug?: unknown })?.slug ?? "")}".`);
      }
      if (seenEngramSlugs.has(engram.slug)) {
        throw new Error(`Duplicate NIP-AE engram slug "${engram.slug}" in publish output.`);
      }
      seenEngramSlugs.add(engram.slug);

      const coreSources = () => mappedSources((t) => t === "buzz-nip-ae-engrams.jsonl#core");
      const memSources = () => {
        const src = params.output.engram_sources?.get(engram.slug);
        return src !== undefined ? [src] : [];
      };
      const engramSources = engram.slug === "core" ? coreSources : memSources;

      if (engram.slug === "core") {
        if (!("profile" in engram) || typeof engram.profile !== "string") {
          throw new Error("Invalid NIP-AE core engram: profile must be a string.");
        }
        assertNoSecrets("nip-ae:core", engram.profile, coreSources);
      } else {
        if (!("value" in engram) || (typeof engram.value !== "string" && engram.value !== null)) {
          throw new Error(`Invalid NIP-AE memory engram "${engram.slug}": value must be string or null.`);
        }
        if (typeof engram.value === "string") {
          assertNoSecrets("nip-ae:mem", engram.value, memSources);
        }
      }

      const plaintext = JSON.stringify(engram);
      if (Buffer.byteLength(plaintext, "utf8") > NIP_AE_MAX_BODY_BYTES) {
        throw new Error(`NIP-AE engram "${engram.slug}" exceeds ${NIP_AE_MAX_BODY_BYTES}-byte NIP-44 limit.`);
      }
      const dTag = deriveNipAeDTag(conversationKey, engram.slug);
      const aeTags: string[][] = [
        ["d", dTag],
        ["p", ownerPubkeyHex],
        ["alt", "encrypted agent memory record"],
      ];
      assertNoSecretsInValue("nip-ae:tags", aeTags.flat(), engramSources);
      preparedEngrams.push({
        engram,
        plaintext,
        dTag,
        tags: aeTags,
      });
    }

    // 3. Query existing heads to compute monotonic `created_at = max(now, head.created_at + 1)`
    let maxExistingApCreatedAt = 0;
    const maxExistingAeByDTag = new Map<string, number>();

    const preQueryAp = async (signal: AbortSignal): Promise<void> => {
      const subId = `pre-ap-${randomBytes(6).toString("hex")}`;
      await queryRelaySubscriptions({
        relayUrl,
        subscriptions: [
          {
            subId,
            filter: { kinds: [NIP_AP_KIND], authors: [ownerPubkeyHex], "#d": [apSlug] },
          },
        ],
        authSecretKeyBytes: ownerSecretKeyBytes,
        timeoutMs,
        signal,
        onEvent: (sid, rawEv) => {
          if (sid !== subId || !isNostrEventShape(rawEv)) return;
          if (rawEv.kind !== NIP_AP_KIND || rawEv.pubkey !== ownerPubkeyHex) return;
          if (!verifyEvent(rawEv)) return;
          const dTags = getTagsByName(rawEv.tags, "d");
          if (dTags.length !== 1 || dTags[0]?.[1] !== apSlug) return;
          if (rawEv.created_at > maxExistingApCreatedAt) {
            maxExistingApCreatedAt = rawEv.created_at;
          }
        },
      });
    };

    const preQueryAe = async (signal: AbortSignal): Promise<void> => {
      if (preparedEngrams.length === 0) return;
      const subId = `pre-ae-${randomBytes(6).toString("hex")}`;
      const dTagSet = new Set(preparedEngrams.map((p) => p.dTag));
      await queryRelaySubscriptions({
        relayUrl,
        subscriptions: [
          {
            subId,
            filter: {
              kinds: [NIP_AE_KIND],
              authors: [agentPubkeyHex],
              "#p": [ownerPubkeyHex],
              "#d": [...dTagSet],
            },
          },
        ],
        authSecretKeyBytes: agentSecretKeyBytes,
        timeoutMs,
        signal,
        onEvent: (sid, rawEv) => {
          if (sid !== subId || !isNostrEventShape(rawEv)) return;
          if (rawEv.kind !== NIP_AE_KIND || rawEv.pubkey !== agentPubkeyHex) return;
          if (!verifyEvent(rawEv)) return;
          const dTags = getTagsByName(rawEv.tags, "d");
          const pTags = getTagsByName(rawEv.tags, "p");
          if (dTags.length !== 1 || pTags.length !== 1 || pTags[0]?.[1] !== ownerPubkeyHex) return;
          const d = dTags[0]?.[1];
          if (!d || !dTagSet.has(d)) return;
          const prev = maxExistingAeByDTag.get(d) ?? 0;
          if (rawEv.created_at > prev) {
            maxExistingAeByDTag.set(d, rawEv.created_at);
          }
        },
      });
    };

    await runConcurrentRelayOps([preQueryAp, preQueryAe]);

    // 4. Sign events with monotonic `created_at`
    const nowSec = Math.floor(Date.now() / 1000);
    const templateCreatedAt =
      Number.isInteger(outgoingAp.created_at) && outgoingAp.created_at >= 0 ? outgoingAp.created_at : 0;
    const apCreatedAt = Math.max(nowSec, templateCreatedAt, maxExistingApCreatedAt + 1);

    const apTemplate: EventTemplate = {
      kind: outgoingAp.kind,
      created_at: apCreatedAt,
      tags: outgoingAp.tags.map((t) => [...t]),
      content: outgoingAp.content,
    };
    const signedApEvent = finalizeEvent(apTemplate, ownerSecretKeyBytes);

    const signedAeByDTag = new Map<string, { slug: string; event: NostrEvent }>();
    const signedAeEvents: NostrEvent[] = [];
    for (const item of preparedEngrams) {
      const priorCreatedAt = maxExistingAeByDTag.get(item.dTag) ?? 0;
      const aeCreatedAt = Math.max(nowSec, priorCreatedAt + 1);
      const ciphertext = nip44.v2.encrypt(item.plaintext, conversationKey);
      const aeTemplate: EventTemplate = {
        kind: NIP_AE_KIND,
        created_at: aeCreatedAt,
        tags: item.tags.map((t) => [...t]),
        content: ciphertext,
      };
      const signedAe = finalizeEvent(aeTemplate, agentSecretKeyBytes);
      signedAeEvents.push(signedAe);
      signedAeByDTag.set(item.dTag, { slug: item.engram.slug, event: signedAe });
    }

    // 5. Publish NIP-AP first, wait for completion, then publish NIP-AE (prevents partial publish & concurrent key race)
    await publishEventsAndWaitForOk({
      relayUrl,
      events: [signedApEvent],
      authSecretKeyBytes: ownerSecretKeyBytes,
      timeoutMs,
    });
    if (signedAeEvents.length > 0) {
      await publishEventsAndWaitForOk({
        relayUrl,
        events: signedAeEvents,
        authSecretKeyBytes: agentSecretKeyBytes,
        timeoutMs,
      });
    }

    // 6. Post-publish head verification (fail closed if missing or superseded)
    let verifiedApHead: NostrEvent | undefined;
    const verifiedAeHeads = new Map<string, NostrEvent>();

    const verifyAp = async (signal: AbortSignal): Promise<void> => {
      const subId = `post-ap-${randomBytes(6).toString("hex")}`;
      await queryRelaySubscriptions({
        relayUrl,
        subscriptions: [
          {
            subId,
            filter: { kinds: [NIP_AP_KIND], authors: [ownerPubkeyHex], "#d": [apSlug] },
          },
        ],
        authSecretKeyBytes: ownerSecretKeyBytes,
        timeoutMs,
        signal,
        onEvent: (sid, rawEv) => {
          if (sid !== subId || !isNostrEventShape(rawEv)) return;
          if (rawEv.kind !== NIP_AP_KIND || rawEv.pubkey !== ownerPubkeyHex) return;
          if (!verifyEvent(rawEv)) return;
          const dTags = getTagsByName(rawEv.tags, "d");
          if (dTags.length !== 1 || dTags[0]?.[1] !== apSlug) return;
          verifiedApHead = selectHeadEvent(verifiedApHead, rawEv);
        },
      });
    };

    const verifyAe = async (signal: AbortSignal): Promise<void> => {
      if (signedAeByDTag.size === 0) return;
      const subId = `post-ae-${randomBytes(6).toString("hex")}`;
      const dTagsList = [...signedAeByDTag.keys()];
      await queryRelaySubscriptions({
        relayUrl,
        subscriptions: [
          {
            subId,
            filter: {
              kinds: [NIP_AE_KIND],
              authors: [agentPubkeyHex],
              "#p": [ownerPubkeyHex],
              "#d": dTagsList,
            },
          },
        ],
        authSecretKeyBytes: agentSecretKeyBytes,
        timeoutMs,
        signal,
        onEvent: (sid, rawEv) => {
          if (sid !== subId || !isNostrEventShape(rawEv)) return;
          if (rawEv.kind !== NIP_AE_KIND || rawEv.pubkey !== agentPubkeyHex) return;
          if (!verifyEvent(rawEv)) return;
          const dTags = getTagsByName(rawEv.tags, "d");
          const pTags = getTagsByName(rawEv.tags, "p");
          if (dTags.length !== 1 || pTags.length !== 1 || pTags[0]?.[1] !== ownerPubkeyHex) return;
          const d = dTags[0]?.[1];
          if (!d || !signedAeByDTag.has(d)) return;
          verifiedAeHeads.set(d, selectHeadEvent(verifiedAeHeads.get(d), rawEv));
        },
      });
    };

    await runConcurrentRelayOps([verifyAp, verifyAe]);

    if (!verifiedApHead) {
      throw new Error(
        `Post-publish verification failed: relay returned no NIP-AP head event for "${apSlug}" (expected ${signedApEvent.id}).`,
      );
    }
    if (verifiedApHead.id !== signedApEvent.id) {
      throw new Error(
        `Publish conflict: NIP-AP head for "${apSlug}" is ${verifiedApHead.id} (created_at=${verifiedApHead.created_at}), superseding published event ${signedApEvent.id} (created_at=${signedApEvent.created_at}).`,
      );
    }
    for (const [dTag, { slug, event }] of signedAeByDTag.entries()) {
      const head = verifiedAeHeads.get(dTag);
      if (!head) {
        throw new Error(
          `Post-publish verification failed: relay returned no NIP-AE head event for "${slug}" (expected ${event.id}).`,
        );
      }
      if (head.id !== event.id) {
        throw new Error(
          `Publish conflict: NIP-AE head for "${slug}" is ${head.id} (created_at=${head.created_at}), superseding published event ${event.id} (created_at=${event.created_at}).`,
        );
      }
    }

    return {
      relayUrl,
      ownerPubkeyHex,
      agentPubkeyHex,
      nipApEventId: signedApEvent.id,
      nipAeEventIds: signedAeEvents.map((ev) => ev.id),
    };
  } finally {
    if (ownerBytes) ownerBytes.fill(0);
    if (agentBytes) agentBytes.fill(0);
    if (conversationKey) conversationKey.fill(0);
  }
}
