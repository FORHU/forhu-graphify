import Joi from "joi";

export type GraphifyEvent =
  /** backfill: sent by the API's backfill script; luna reads it through the Batch API instead of directly. */
  | { type: "document.ready"; eventId: string; documentId: string; caseId: string; occurredAt?: string; backfill?: boolean }
  | { type: "document.archived"; eventId: string; documentId: string; caseId: string; occurredAt?: string }
  | { type: "document.deleted"; eventId: string; documentId: string; caseId: string; occurredAt?: string }
  | { type: "case.deleted"; eventId: string; caseId: string; occurredAt?: string };

const id = Joi.string().max(64).required();

/** What ilovelawyer-api publishes on graphify-events. Unknown fields are allowed, so the API can add some first. */
export const eventSchema = Joi.alternatives()
  .try(
    Joi.object({
      type: Joi.string().valid("document.ready", "document.archived", "document.deleted").required(),
      eventId: id,
      documentId: id,
      caseId: id,
      occurredAt: Joi.string().isoDate(),
      backfill: Joi.boolean(),
    }).unknown(true),
    Joi.object({ type: Joi.string().valid("case.deleted").required(), eventId: id, caseId: id, occurredAt: Joi.string().isoDate() }).unknown(true),
  )
  .required();

/** Null for a body that isn't JSON or isn't a known event. */
export function parseEvent(body: string): GraphifyEvent | null {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return null;
  }
  const { error, value } = eventSchema.validate(json);
  return error ? null : (value as GraphifyEvent);
}
