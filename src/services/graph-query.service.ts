import { EdgeKind } from "@prisma/client";
import { rebuildSchedule } from "../lib/redis";
import CommunityRepo, { CaseBuildRepo } from "../repositories/community.repository";
import EdgeRepo from "../repositories/edge.repository";
import EntityRepo from "../repositories/entity.repository";
import GraphDocumentRepo from "../repositories/graph-document.repository";
import CaseRebuildQueue from "../queues/case-rebuild.queue";
import HttpError from "../utils/http-error";
import { GraphExtras, connectionsOf, localNodes, toSerializedGraph } from "./graph-shape";

export interface GraphFilters {
  kinds?: EdgeKind[];
  minConfidence?: number;
}

/** Reads for the API. Every call is scoped to the case the API has already checked the client can open. */
export default class GraphQuerySvc {
  private static async load(caseId: string, filters: GraphFilters) {
    const [nodes, edges, communities, entities, build] = await Promise.all([
      GraphDocumentRepo.listActiveNodes(caseId),
      EdgeRepo.listVisible(caseId, filters),
      CommunityRepo.listLabels(caseId),
      EntityRepo.topEntitiesByDocument(caseId),
      CaseBuildRepo.lastSucceeded(caseId),
    ]);
    const extras: GraphExtras = { communities, entities, build: build ? { version: build.version, finishedAt: build.finishedAt } : null };
    return { nodes, edges, extras };
  }

  static async caseGraph(caseId: string, filters: GraphFilters) {
    const { nodes, edges, extras } = await GraphQuerySvc.load(caseId, filters);
    return toSerializedGraph(caseId, nodes, edges, extras);
  }

  static async localGraph(caseId: string, documentId: string, depth: number, filters: GraphFilters) {
    const { nodes, edges, extras } = await GraphQuerySvc.load(caseId, filters);
    if (!nodes.some((n) => n.id === documentId)) throw new HttpError("Document not found", 404, "DOCUMENT_NOT_IN_GRAPH");
    return toSerializedGraph(caseId, localNodes(documentId, nodes, edges, depth), edges, { ...extras, centerId: documentId, depth });
  }

  static async connections(caseId: string, documentId: string, limit: number) {
    const [nodes, edges] = await Promise.all([GraphDocumentRepo.listActiveNodes(caseId), EdgeRepo.listVisible(caseId)]);
    if (!nodes.some((n) => n.id === documentId)) throw new HttpError("Document not found", 404, "DOCUMENT_NOT_IN_GRAPH");
    return { documentId, connections: connectionsOf(documentId, nodes, edges, limit) };
  }

  /** Hiding or showing a link changes the groups too, so the case is rebuilt after the usual quiet spell. */
  static async setLinkHidden(caseId: string, edgeId: string, hidden: boolean) {
    if (!(await EdgeRepo.setHidden(caseId, edgeId, hidden))) throw new HttpError("Link not found", 404, "LINK_NOT_FOUND");
    await CaseRebuildQueue.schedule(caseId);
    return { id: edgeId, hidden };
  }

  static async status(caseId: string) {
    const [summary, build, dueAt] = await Promise.all([GraphDocumentRepo.caseSummary(caseId), CaseBuildRepo.latest(caseId), rebuildSchedule.dueAt(caseId).catch(() => null)]);
    return { ...summary, build, rebuildDueAt: dueAt };
  }

  /** Support tooling, or a retry from the API: rebuild now rather than after the quiet spell. */
  static async rebuild(caseId: string) {
    await CaseRebuildQueue.schedule(caseId, 0);
    return { caseId, scheduled: true };
  }
}
