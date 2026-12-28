import express from "express";
import GraphCtrl from "../controllers/graph.controller";
import Joi from "joi";
import evidenceMentions from "../services/evidence-mentions";
import { caseParams, validate } from "../validation/graph.validation";
import MetricsSvc, { alarmsFor } from "../services/metrics.service";
import asyncHandler from "../utils/async-handler";

/** Everything under /v1 is behind service-auth (see routes/index.ts). ilovelawyer-api checks that the
 * client may open the case before calling any of these; graphify scopes every read and write to that case. */
const router = express.Router();

/** Lets ilovelawyer-api check its GRAPHIFY_API_KEY end to end. */
router.get("/ping", (req, res) => {
  res.json({ ok: true, caller: req.service });
});

/** Queue depth, dead letters, rebuild times, backfill and graph size, with the alarms they raise (no case data). */
router.get(
  "/metrics",
  asyncHandler(async (_req, res) => {
    const metrics = await MetricsSvc.snapshot();
    res.json({ metrics, alarms: alarmsFor(metrics) });
  }),
);

router.get("/cases/:caseId/graph", asyncHandler(GraphCtrl.caseGraph));
router.post("/cases/:caseId/evidence-mentions", asyncHandler(async (req, res) => {
  const { caseId } = validate<{caseId: string}>(caseParams, req.params);
  const { query, limit } = validate<{query: string; limit: number}>(Joi.object({
    query: Joi.string().allow("").max(2000).default(""), limit: Joi.number().integer().min(1).max(250).default(40),
  }), req.body ?? {});
  res.json(await evidenceMentions(caseId, query, limit));
}));
router.get("/cases/:caseId/status", asyncHandler(GraphCtrl.status));
router.post("/cases/:caseId/rebuild", asyncHandler(GraphCtrl.rebuild));
router.get("/cases/:caseId/documents/:documentId/local-graph", asyncHandler(GraphCtrl.localGraph));
router.get("/cases/:caseId/documents/:documentId/connections", asyncHandler(GraphCtrl.connections));
router.patch("/cases/:caseId/edges/:edgeId", asyncHandler(GraphCtrl.setLinkHidden));

export default router;
