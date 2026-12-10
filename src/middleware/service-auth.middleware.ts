import { createHash, timingSafeEqual } from "node:crypto";
import { NextFunction, Request, Response } from "express";
import { GRAPHIFY_API_KEY } from "../config";
import HttpError from "../utils/http-error";

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/** Constant-time comparison. Hashing first makes both sides the same length, so the key's length doesn't leak. */
export function keyMatches(presented: string, expected: string): boolean {
  if (!expected) return false;
  return timingSafeEqual(digest(presented), digest(expected));
}

/** Only ilovelawyer-api may call graphify: `Authorization: Bearer <GRAPHIFY_API_KEY>`.
 * Fails closed: with no key configured every request is refused (503), never let through. */
export function createServiceAuth(expectedKey: string) {
  return function serviceAuth(req: Request, _res: Response, next: NextFunction) {
    if (!expectedKey) return next(new HttpError("Service key is not configured", 503, "SERVICE_KEY_NOT_CONFIGURED"));
    const match = /^Bearer\s+(.+)$/i.exec(req.get("authorization") ?? "");
    if (!match) return next(new HttpError("Service key required", 401, "SERVICE_KEY_REQUIRED"));
    if (!keyMatches(match[1].trim(), expectedKey)) {
      return next(new HttpError("Invalid service key", 403, "SERVICE_KEY_INVALID"));
    }
    req.service = "ilovelawyer-api";
    next();
  };
}

export default createServiceAuth(GRAPHIFY_API_KEY);
