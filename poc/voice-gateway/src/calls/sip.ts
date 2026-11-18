import type { Diversion } from "./types.js";

/** A SIP header as delivered in OpenAI's incoming-call webhook. Untrusted. */
export interface SipHeader {
  name: string;
  value: string;
}

const COMPACT_FORMS: Record<string, string> = { f: "from", t: "to" };

function canonical(name: string): string {
  const lower = name.trim().toLowerCase();
  return COMPACT_FORMS[lower] ?? lower;
}

export function headerValues(headers: readonly SipHeader[], name: string): string[] {
  const wanted = canonical(name);
  return headers.filter((h) => canonical(h.name) === wanted).map((h) => h.value);
}

/**
 * Pulls a phone number out of a SIP name-addr / addr-spec, e.g.
 *   "Asha" <sip:+919876543210@trunk.example;user=phone>;tag=1
 *   sip:+14155550123@sip.example.com
 *   <tel:+919876543210>
 * Returns null for anonymous or non-numeric users.
 */
export function extractNumber(value: string | undefined): string | null {
  if (!value) return null;
  // Drop the quoted display name first: it is free text the caller controls and
  // can contain a fake "<sip:...>" meant to be read as the number.
  const withoutDisplayName = value.replace(/"(?:[^"\\]|\\.)*"/g, "");
  const bracketed = withoutDisplayName.match(/<([^>]*)>/);
  const uri = (bracketed?.[1] ?? withoutDisplayName).trim();
  const user = uri.match(/^(?:sips?|tel):([^@;?>]+)/i)?.[1];
  if (!user) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(user);
  } catch {
    decoded = user;
  }
  const compact = decoded.replace(/[\s\-().]/g, "");
  return /^\+?\d{3,15}$/.test(compact) ? compact : null;
}

/** Splits a header value on commas that are outside <...> and quotes. */
function splitEntries(value: string): string[] {
  const entries: string[] = [];
  let depth = 0;
  let quoted = false;
  let current = "";
  for (const ch of value) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === "<") depth++;
    else if (!quoted && ch === ">") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0 && !quoted) {
      if (current.trim()) entries.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) entries.push(current.trim());
  return entries;
}

/** Parses Diversion headers (RFC 5806), which carriers add when they forward a call. */
export function parseDiversions(headers: readonly SipHeader[]): Diversion[] {
  return headerValues(headers, "Diversion")
    .flatMap(splitEntries)
    .map((entry) => ({
      number: extractNumber(entry),
      reason: entry.match(/;\s*reason\s*=\s*"?([^;,"\s]+)/i)?.[1] ?? null,
    }));
}

/**
 * How many times the call was diverted before reaching us. Carriers may send
 * Diversion, History-Info (RFC 7044) or both for the same hop, so take the larger
 * count rather than the sum. History-Info lists the original target too, hence -1.
 */
export function countHops(headers: readonly SipHeader[]): number {
  const diversions = parseDiversions(headers).length;
  const historyEntries = headerValues(headers, "History-Info").flatMap(splitEntries).length;
  return Math.max(diversions, Math.max(0, historyEntries - 1));
}
