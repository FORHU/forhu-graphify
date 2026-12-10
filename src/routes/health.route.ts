import express from "express";
import HealthCtrl from "../controllers/health.controller";
import asyncHandler from "../utils/async-handler";

const router = express.Router();

router.get("/", asyncHandler(HealthCtrl.check));

export default router;
