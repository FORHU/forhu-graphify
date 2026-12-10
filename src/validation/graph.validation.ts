import Joi from "joi";
import HttpError from "../utils/http-error";

const KINDS = ["DUPLICATE", "VERSION_OF", "SIMILAR_CONTENT", "SHARES_ENTITY", "REFERENCES", "SAME_THREAD", "SAME_EVENT"];
const id = Joi.string().max(64).pattern(/^[A-Za-z0-9-]+$/);

export const caseParams = Joi.object({ caseId: id.required() });
export const documentParams = Joi.object({ caseId: id.required(), documentId: id.required() });
export const edgeParams = Joi.object({ caseId: id.required(), edgeId: id.required() });

/** `kinds` is a comma-separated list, e.g. `?kinds=DUPLICATE,SIMILAR_CONTENT`. */
const filterFields = {
  kinds: Joi.string()
    .custom((value: string, helpers) => {
      const kinds = value.split(",").map((k) => k.trim()).filter(Boolean);
      if (!kinds.length || kinds.some((k) => !KINDS.includes(k))) return helpers.error("any.invalid");
      return kinds;
    })
    .messages({ "any.invalid": `kinds must be a comma-separated list of: ${KINDS.join(", ")}` }),
  minConfidence: Joi.number().min(0).max(1),
};

export const graphQuery = Joi.object(filterFields);
export const localGraphQuery = Joi.object({ ...filterFields, depth: Joi.number().integer().min(1).max(3).default(1) });
export const connectionsQuery = Joi.object({ limit: Joi.number().integer().min(1).max(50).default(10) });
export const hideLinkBody = Joi.object({ hidden: Joi.boolean().required() });

export function validate<T>(schema: Joi.Schema, value: unknown): T {
  const { error, value: result } = schema.validate(value, { stripUnknown: true });
  if (error) throw new HttpError(error.message, 400, "INVALID_REQUEST");
  return result as T;
}
