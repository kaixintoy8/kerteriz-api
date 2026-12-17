import { Router } from "express";

export const healthRouter = Router();

healthRouter.get("/health", (_req, res) => {
  res.status(200).json({
    ok: true,
    service: "kerteriz-api",
    version: "0.1.0",
    timestamp: new Date().toISOString(),
  });
});