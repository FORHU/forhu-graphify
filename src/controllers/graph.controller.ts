import { Request, Response } from "express";
import GraphQuerySvc, { GraphFilters } from "../services/graph-query.service";
import {
  caseParams, connectionsQuery, documentParams, edgeParams, graphQuery, hideLinkBody, localGraphQuery, validate,
} from "../validation/graph.validation";

export default class GraphCtrl {
  static async caseGraph(req: Request, res: Response) {
    const { caseId } = validate<{ caseId: string }>(caseParams, req.params);
    const filters = validate<GraphFilters>(graphQuery, req.query);
    res.json(await GraphQuerySvc.caseGraph(caseId, filters));
  }

  static async localGraph(req: Request, res: Response) {
    const { caseId, documentId } = validate<{ caseId: string; documentId: string }>(documentParams, req.params);
    const { depth, ...filters } = validate<GraphFilters & { depth: number }>(localGraphQuery, req.query);
    res.json(await GraphQuerySvc.localGraph(caseId, documentId, depth, filters));
  }

  static async connections(req: Request, res: Response) {
    const { caseId, documentId } = validate<{ caseId: string; documentId: string }>(documentParams, req.params);
    const { limit } = validate<{ limit: number }>(connectionsQuery, req.query);
    res.json(await GraphQuerySvc.connections(caseId, documentId, limit));
  }

  static async setLinkHidden(req: Request, res: Response) {
    const { caseId, edgeId } = validate<{ caseId: string; edgeId: string }>(edgeParams, req.params);
    const { hidden } = validate<{ hidden: boolean }>(hideLinkBody, req.body);
    res.json(await GraphQuerySvc.setLinkHidden(caseId, edgeId, hidden));
  }

  static async rebuild(req: Request, res: Response) {
    const { caseId } = validate<{ caseId: string }>(caseParams, req.params);
    res.status(202).json(await GraphQuerySvc.rebuild(caseId));
  }

  static async status(req: Request, res: Response) {
    const { caseId } = validate<{ caseId: string }>(caseParams, req.params);
    res.json(await GraphQuerySvc.status(caseId));
  }
}
