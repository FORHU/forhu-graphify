import express from "express";
import serviceAuth from "../middleware/service-auth.middleware";
import healthRouter from "./health.route";
import v1Router from "./v1.route";

const router = express.Router();

router.use("/health", healthRouter);
router.use("/v1", serviceAuth, v1Router);

export default router;
