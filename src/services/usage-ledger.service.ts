import { USAGE_KEEP_SENT_MS, USAGE_MAX_BACKOFF_MS, USAGE_SEND_LIMIT } from "../constants/thresholds.constants";
import ApiClient, { ApiError } from "../lib/api-client";
import { type LlmUsage, usageParts } from "../lib/llm";
import GraphDocumentRepo from "../repositories/graph-document.repository";
import UsageReportRepo from "../repositories/usage-report.repository";
import logger from "../utils/logger";

/** Wait before the next try after `attempts` failed sends: 1, 2, 4... minutes, up to USAGE_MAX_BACKOFF_MS. */
export function backoffMs(attempts: number): number {
  return Math.min(60_000 * 2 ** Math.max(0, attempts - 1), USAGE_MAX_BACKOFF_MS);
}

/** A short, text-free reason for a failed send. */
function reasonOf(err: unknown): string {
  if (err instanceof ApiError) return `HTTP ${err.status}`;
  return err instanceof Error ? err.name : "ERROR";
}

/** A spend as saved: its UsageReport id (null if it couldn't be saved) and the case's tenant code. */
export interface SavedSpend {
  id: string | null;
  tenantCode: string | null;
}

const numbersOf = (usage: LlmUsage) => ({ model: usage.model, calls: usage.calls, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens });

/**
 * Every graph's LLM spend (OpenAI's, and its Bedrock backup's) on its way to ilovelawyer-api's LlmUsage ledger (features graphifyEntities and
 * graphifyClusters). A spend is saved first (UsageReport) and then sent in the signed graph.updated callback;
 * a send that fails stays saved and the worker sends it again (queues/usage-report.queue.ts), so the ledger
 * gets every token graphify paid for even when the API is down or the work failed after the calls.
 */
export default class UsageLedger {
  /** Saves a spend of one model (split a total with usageParts first: only `usage`'s own model is saved). Returns its id (null when there was nothing to save or the database couldn't take it; then the
   * counts are logged, numbers only, so the spend can still be found) and the case's tenant code, looked up from
   * graphify's copy of the case when the caller doesn't know it. */
  static async record(caseId: string, documentId: string | undefined, usage: LlmUsage, tenantCode?: string | null): Promise<SavedSpend> {
    if (!usage.calls) return { id: null, tenantCode: tenantCode || null };
    try {
      const tenant = tenantCode || (await GraphDocumentRepo.tenantOfCase(caseId));
      return { id: await UsageReportRepo.create(caseId, documentId ?? null, tenant, usage), tenantCode: tenant };
    } catch (err) {
      logger.warn("Graphify: couldn't save LLM usage", { err, caseId, documentId, unsavedUsage: numbersOf(usage) });
      return { id: null, tenantCode: tenantCode || null };
    }
  }

  /** Sends a spend with the case's graph.updated callback. True once the API has it. A saved spend that fails
   * stays for the retry loop; an unsaved one (`id` null) is only logged, as before UsageReport existed. */
  static async send(saved: SavedSpend, caseId: string, documentId: string | undefined, usage: LlmUsage): Promise<boolean> {
    const { id, tenantCode } = saved;
    try {
      await ApiClient.graphUpdated(caseId, documentId, usage, id ? { usageId: id, tenantCode } : undefined);
    } catch (err) {
      if (id) {
        await UsageReportRepo.markFailed(id, new Date(Date.now() + backoffMs(1)), reasonOf(err)).catch(() => {});
        logger.warn("Graphify: callback to the API failed; its LLM usage will be sent again", { err, caseId, documentId, usageId: id });
      } else {
        logger.warn("Graphify: callback to the API failed", { err, caseId, documentId, lostUsage: numbersOf(usage) });
      }
      return false;
    }
    if (id) await UsageReportRepo.markSent(id).catch((err) => logger.warn("Graphify: couldn't mark LLM usage as sent", { err, usageId: id }));
    return true;
  }

  /** Saves a spend and sends it at once: one report per model (usageParts), so calls Bedrock answered when OpenAI
   * couldn't are recorded and priced apart from OpenAI's. True once the API has every part. */
  static async report(caseId: string, documentId: string | undefined, usage: LlmUsage, tenantCode?: string | null): Promise<boolean> {
    let all = true;
    for (const part of usageParts(usage)) {
      if (!(await UsageLedger.send(await UsageLedger.record(caseId, documentId, part, tenantCode), caseId, documentId, part))) all = false;
    }
    return all;
  }

  /** Sends the saved spends whose next try is due, and removes sent ones older than USAGE_KEEP_SENT_MS. */
  static async flushDue(now = new Date()): Promise<{ sent: number; failed: number }> {
    let sent = 0;
    let failed = 0;
    for (const row of await UsageReportRepo.listDue(now, USAGE_SEND_LIMIT)) {
      try {
        await ApiClient.graphUpdated(row.caseId, row.documentId ?? undefined, row.usage, { usageId: row.id, tenantCode: row.tenantCode });
        await UsageReportRepo.markSent(row.id, now);
        sent++;
      } catch (err) {
        await UsageReportRepo.markFailed(row.id, new Date(now.getTime() + backoffMs(row.attempts + 1)), reasonOf(err)).catch(() => {});
        failed++;
      }
    }
    await UsageReportRepo.pruneSent(new Date(now.getTime() - USAGE_KEEP_SENT_MS)).catch(() => 0);
    if (sent || failed) logger.info("Graphify: LLM usage resent", { sent, failed });
    return { sent, failed };
  }
}
