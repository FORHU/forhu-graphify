import { GRAPHIFY_API_KEY, GRAPHIFY_CALLBACK_SECRET, ILOVELAWYER_API_URL } from "../config";
import { SIGNATURE_HEADER, signBody } from "../utils/hmac";
import type { LlmUsage } from "./llm";

const TIMEOUT_MS = 30_000;
const BASE = () => `${ILOVELAWYER_API_URL}/api/internal/graphify`;

/** Sent with a usage report: graphify's id for the spend (the same on every resend, so the API can tell a resent
 * report from a new one) and the case's tenant, for the API's LlmUsage.tenantId. */
export interface UsageReportRef {
  usageId: string;
  tenantCode?: string | null;
}

/** What ilovelawyer-api tells graphify about one READY document of a client case. */
export interface ApiDocument {
  id: string;
  caseId: string;
  tenantCode: string;
  name: string;
  mimeType: string | null;
  extractionRevision: string | null;
  status: "ACTIVE" | "ARCHIVED";
  /** Whether the case owner lets the AI read their case (the API's ConsentSvc.mayRunAi). False: no luna,
   * and graphify removes the document's mentions. */
  aiAllowed: boolean;
  /** Average of the document's chunk embeddings, worked out in the API's Postgres. */
  centroid: number[] | null;
}

export interface ApiChunkPage {
  chunks: { index: number; page: number | null; text: string }[];
  /** Pass as `after` for the next page; null when there are no more. */
  nextAfter: number | null;
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** `notFoundIsError`: a 404 throws instead of meaning "no such document" (the callback route always exists). */
async function call<T>(path: string, init: RequestInit = {}, notFoundIsError = false): Promise<T | null> {
  if (!ILOVELAWYER_API_URL) throw new Error("ILOVELAWYER_API_URL is not set");
  const res = await fetch(`${BASE()}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${GRAPHIFY_API_KEY}`, ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 404 && !notFoundIsError) return null;
  if (!res.ok) throw new ApiError(`ilovelawyer-api answered ${res.status}`, res.status);
  if (res.status === 204) return null;
  return (await res.json()) as T;
}

export default class ApiClient {
  /** Null when the API won't serve it: deleted, not READY, not a client case, or its case is being deleted. */
  static getDocument(id: string): Promise<ApiDocument | null> {
    return call<ApiDocument>(`/documents/${encodeURIComponent(id)}`);
  }

  static getChunks(id: string, after: number, limit: number): Promise<ApiChunkPage | null> {
    return call<ApiChunkPage>(`/documents/${encodeURIComponent(id)}/chunks?after=${after}&limit=${limit}`);
  }

  /** Signed with GRAPHIFY_CALLBACK_SECRET over the exact bytes sent; the API pushes a socket update to the client
   * and records `usage` (luna's tokens for this document) in its LlmUsage. `report` names that spend (UsageReport):
   * `usageId` and, when the case has one, `tenantCode`. */
  static async graphUpdated(caseId: string, documentId?: string, usage?: LlmUsage, report?: UsageReportRef): Promise<void> {
    const body = JSON.stringify({
      type: "graph.updated", caseId, ...(documentId ? { documentId } : {}), ...(usage ? { usage } : {}),
      ...(usage && report ? { usageId: report.usageId, ...(report.tenantCode ? { tenantCode: report.tenantCode } : {}) } : {}),
    });
    await call(`/callback`, {
      method: "POST",
      body,
      headers: { "Content-Type": "application/json", [SIGNATURE_HEADER]: signBody(body, GRAPHIFY_CALLBACK_SECRET) },
    }, true);
  }
}
