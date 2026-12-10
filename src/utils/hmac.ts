import { createHmac, timingSafeEqual } from "node:crypto";

/** Header graphify puts on every callback to ilovelawyer-api. */
export const SIGNATURE_HEADER = "X-Graphify-Signature";

/** How old a signed callback may be before the receiver refuses it (replay protection). */
export const DEFAULT_TOLERANCE_SECONDS = 300;

function hmacHex(secret: string, timestamp: number, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

/** Value for SIGNATURE_HEADER: `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`.
 * The receiver must verify against the raw request body, byte for byte, not a re-serialised object. */
export function signBody(body: string, secret: string, nowSeconds = Math.floor(Date.now() / 1000)): string {
  if (!secret) throw new Error("Callback secret is not configured");
  return `t=${nowSeconds},v1=${hmacHex(secret, nowSeconds, body)}`;
}

/** True only for a well-formed header whose signature matches and whose timestamp is within tolerance.
 * ilovelawyer-api runs the same check on its callback route (Phase 1). */
export function verifySignature(
  body: string,
  header: string | undefined,
  secret: string,
  toleranceSeconds = DEFAULT_TOLERANCE_SECONDS,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  if (!secret || !header) return false;
  const parts = Object.fromEntries(
    header.split(",").map((part) => {
      const i = part.indexOf("=");
      return i < 0 ? [part.trim(), ""] : [part.slice(0, i).trim(), part.slice(i + 1).trim()];
    }),
  );
  const timestamp = Number(parts.t);
  const signature = parts.v1;
  if (!Number.isInteger(timestamp) || !signature || !/^[0-9a-f]{64}$/.test(signature)) return false;
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return false;
  const expected = Buffer.from(hmacHex(secret, timestamp, body), "hex");
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}
