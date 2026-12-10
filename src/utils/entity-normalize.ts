import { EntityType } from "@prisma/client";

const fold = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const HONORIFICS = new Set(["mr", "mrs", "ms", "miss", "mx", "dr", "atty", "attorney", "sir", "dame", "hon", "judge", "prof", "engr", "sr", "jr"]);
const ORG_SUFFIXES = new Set(["the", "ltd", "limited", "inc", "incorporated", "llc", "llp", "corp", "corporation", "co", "plc", "company", "pte", "gmbh"]);
const ADDRESS_WORDS: Record<string, string> = { street: "st", road: "rd", avenue: "ave", drive: "dr", lane: "ln", boulevard: "blvd", building: "bldg", floor: "fl", apartment: "apt", unit: "unit" };
const CURRENCIES: Record<string, string> = { "£": "GBP", "$": "USD", "₱": "PHP", "€": "EUR", "₩": "KRW", php: "PHP", gbp: "GBP", usd: "USD", eur: "EUR", krw: "KRW", sgd: "SGD", "s$": "SGD" };

export function personKey(name: string): string {
  return fold(name)
    .split(" ")
    .filter((w) => w && !HONORIFICS.has(w))
    .join(" ");
}

function organizationKey(name: string): string {
  return fold(name)
    .split(" ")
    .filter((w) => w && !ORG_SUFFIXES.has(w))
    .join(" ");
}

function addressKey(text: string): string {
  return fold(text)
    .split(" ")
    .map((w) => ADDRESS_WORDS[w] ?? w)
    .join(" ");
}

/** "GBP 1200.00" from a value such as "GBP 1200", "£1,200.00" or "1200 PHP". Null when no number is found. */
export function amountKey(value: string): string | null {
  const compact = value.replace(/\s+/g, " ").trim();
  const number = compact.match(/\d[\d,]*(?:\.\d+)?/);
  if (!number) return null;
  const amount = Number(number[0].replace(/,/g, ""));
  if (!Number.isFinite(amount)) return null;
  const symbol = compact.match(/s\$|[£$₱€₩]|\b(php|gbp|usd|eur|krw|sgd)\b/i)?.[0].toLowerCase();
  const currency = symbol ? CURRENCIES[symbol] : "?";
  return `${currency} ${amount.toFixed(2)}`;
}

/** "2026-03-14" or "2026-03" when the value is an ISO date the model gave; null otherwise. */
export function dateKey(value: string): string | null {
  const m = value.trim().match(/^(\d{4})-(\d{2})(?:-(\d{2}))?$/);
  if (!m) return null;
  const [, y, mo, d] = m;
  if (Number(mo) < 1 || Number(mo) > 12 || (d && (Number(d) < 1 || Number(d) > 31))) return null;
  return d ? `${y}-${mo}-${d}` : `${y}-${mo}`;
}

/** Letters and digits only, upper case; must hold a digit and be 3+ characters ("INV-4471" → "INV4471"). */
export function identifierKey(value: string): string | null {
  const key = value.normalize("NFKC").toUpperCase().replace(/[^\p{L}\p{N}]/gu, "");
  return key.length >= 3 && /\d/.test(key) ? key : null;
}

/** What exact matching compares for one mention, or null when the mention is too vague to keep
 * (an amount with no number, a date the model couldn't pin to a day or month). */
export function normalizedKey(type: EntityType, text: string, value: string | null): string | null {
  const v = value?.trim() || "";
  switch (type) {
    case "PERSON":
      return personKey(text) || null;
    case "ORGANIZATION":
      return organizationKey(text) || null;
    case "ADDRESS":
      return addressKey(text) || null;
    case "LAW_OR_CLAUSE":
      return fold(text) || null;
    case "AMOUNT":
      return amountKey(v || text);
    case "DATE":
      return dateKey(v);
    case "EVENT": {
      // An event is its date plus what happened; matching on both keeps "visit on 14 March" apart from "payment on 14 March".
      const what = fold(text);
      if (!what) return null;
      const when = dateKey(v);
      return when ? `${when} ${what}` : what;
    }
    case "ACCOUNT_OR_ID":
    case "DOCUMENT_REF":
      return identifierKey(v || text);
  }
}

/** The date part of an EVENT key, if it has one. */
export function eventDate(key: string): string | null {
  return key.match(/^(\d{4}-\d{2}(?:-\d{2})?) /)?.[1] ?? null;
}
