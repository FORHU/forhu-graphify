import { createHash } from "node:crypto";
import { GRAPHIFY_LLM_ENABLED } from "../config";
import { LABEL_HINT_LIMIT } from "../constants/thresholds.constants";
import ApiClient from "../lib/api-client";
import { LlmUsage } from "../lib/llm";
import { rebuildSchedule } from "../lib/redis";
import CommunityRepo, { CaseBuildRepo } from "../repositories/community.repository";
import EdgeRepo from "../repositories/edge.repository";
import EntityRepo from "../repositories/entity.repository";
import GraphDocumentRepo from "../repositories/graph-document.repository";
import logger from "../utils/logger";
import { buildFingerprint, clusterCase } from "./case-cluster";
import CommunityLabelSvc, { LabelRequest } from "./community-label.service";
import UsageLedger from "./usage-ledger.service";

export type BuildOutcome = "built" | "unchanged" | "busy";

/** Seconds a build may hold its case lock; a build is a few seconds plus one luna call. */
const LOCK_SECONDS = 300;

/** Names the case's documents share most, for luna to name a group with (rarest-first isn't needed here). */
async function sharedNamesByGroup(caseId: string, groups: string[][]): Promise<string[][]> {
  const { entities, mentions } = await EntityRepo.caseMentions(caseId);
  const nameOf = new Map(entities.filter((e) => e.type !== "DATE").map((e) => [e.id, e.canonicalName]));
  return groups.map((members) => {
    const inGroup = new Set(members);
    const docsPerEntity = new Map<string, Set<string>>();
    for (const m of mentions) {
      if (!inGroup.has(m.documentId) || !nameOf.has(m.entityId)) continue;
      docsPerEntity.set(m.entityId, (docsPerEntity.get(m.entityId) ?? new Set()).add(m.documentId));
    }
    return [...docsPerEntity.entries()]
      .filter(([, docs]) => docs.size >= 2)
      .sort((a, b) => b[1].size - a[1].size)
      .slice(0, LABEL_HINT_LIMIT)
      .map(([id]) => nameOf.get(id)!);
  });
}

/**
 * The per-case rebuild, run by the rebuild queue after a quiet spell: groups (Louvain), ranks (PageRank) and,
 * for groups that are new or changed a lot, luna's names. Skipped when nothing it depends on has changed since
 * the last build. A group is named only when luna may read every one of its documents (their owner's AI consent).
 */
export default class CaseBuildSvc {
  static async rebuild(caseId: string): Promise<BuildOutcome> {
    if (!(await rebuildSchedule.lock(caseId, LOCK_SECONDS))) {
      await rebuildSchedule.schedule(caseId, 5_000);
      return "busy";
    }
    try {
      const [docs, edges] = await Promise.all([GraphDocumentRepo.listForBuild(caseId), EdgeRepo.listVisible(caseId)]);
      const ids = docs.map((d) => d.id);
      const labelable = docs.filter((d) => d.labelable).map((d) => d.id);
      const fingerprint = createHash("sha256").update(buildFingerprint(ids, edges, GRAPHIFY_LLM_ENABLED ? labelable : [])).digest("hex");
      const last = await CaseBuildRepo.lastSucceeded(caseId);
      if (last?.readySetFingerprint === fingerprint) return "unchanged";

      const build = await CaseBuildRepo.start(caseId, fingerprint);
      let usage: LlmUsage | null = null;
      try {
        const result = clusterCase(caseId, ids, edges, await CommunityRepo.listForCase(caseId));
        const labels = result.communities.map((c) => c.label);
        const canLabel = new Set(labelable);
        const toName = result.communities
          .map((c, i) => ({ c, i }))
          .filter(({ c }) => c.needsLabel && GRAPHIFY_LLM_ENABLED && c.memberIds.every((id) => canLabel.has(id)));
        if (toName.length) {
          const nameOf = new Map(docs.map((d) => [d.id, d.name]));
          const shared = await sharedNamesByGroup(caseId, toName.map(({ c }) => c.memberIds));
          const requests: LabelRequest[] = toName.map(({ c }, n) => ({ fileNames: c.memberIds.map((id) => nameOf.get(id)!), sharedNames: shared[n] }));
          const named = await CommunityLabelSvc.label(requests);
          toName.forEach(({ i }, n) => (labels[i] = named.labels[n]));
          usage = { ...named.usage, purpose: "clusters" };
        }
        await CommunityRepo.saveBuild(caseId, ids, result, labels);
        await CaseBuildRepo.finish(build.id, "SUCCEEDED", usage);
        logger.info("Graphify: case rebuilt", { caseId, version: build.version, documents: ids.length, groups: result.communities.length, named: toName.length });
      } catch (err) {
        await CaseBuildRepo.finish(build.id, "FAILED", usage, err instanceof Error ? err.name : "ERROR").catch(() => {});
        // Groups were named and billed even though the build didn't save: the ledger still gets the tokens.
        if (usage?.calls) await UsageLedger.report(caseId, undefined, usage);
        throw err;
      }
      if (usage?.calls) await UsageLedger.report(caseId, undefined, usage);
      else await ApiClient.graphUpdated(caseId).catch((err) => logger.warn("Graphify: callback to the API failed", { err, caseId }));
      return "built";
    } finally {
      await rebuildSchedule.unlock(caseId).catch(() => {});
    }
  }
}
