import "dotenv/config";
import cors from "cors";
import express from "express";
import crypto from "crypto";
import { authRouter } from "./routes/authRoute";
import { healthRouter } from "./routes/healthRoute";
import { roadMatchRouter } from "./routes/roadMatchRoute";
import { sessionsReadRouter } from "./routes/sessionsReadRoute";
import { sessionSyncRouter } from "./routes/sessionSyncRoute";
import type { ApiErrorResponse } from "./types/apiContracts";

const app = express();
const port = Number(process.env.PORT ?? 3001);

const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      // curl, Postman veya sunucu-sunucu isteklerinde origin boş gelebilir
      if (!origin) {
        callback(null, true);
        return;
      }
      if (allowedOrigins.length === 0) {
        const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
        callback(null, isLocal);
        return;
      }
      callback(null, allowedOrigins.includes(origin));
    },
    credentials: true,
  })
);

app.use(express.json({ limit: "2mb" }));

app.use((req, res, next) => {
  const reqId = crypto.randomBytes(4).toString("hex");
  const start = Date.now();
  res.locals.reqId = reqId;

  res.on("finish", () => {
    const ms = Date.now() - start;
    console.log(
      `[kerteriz-api] [${reqId}] ${req.method} ${req.originalUrl} -> ${res.statusCode} (${ms}ms)`
    );
  });

  next();
});

app.use(authRouter);
app.use(healthRouter);
app.use(roadMatchRouter);
app.use(sessionsReadRouter);
app.use(sessionSyncRouter);

app.use((_req, res) => {
  const err: ApiErrorResponse = {
    ok: false,
    error: {
      code: "NOT_FOUND",
      message: "İstenen API ucu bulunamadı.",
    },
  };
  res.status(404).json(err);
});

app.use(
  (
    err: unknown,
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction
  ) => {
    const reqId = String(res.locals.reqId ?? "-");
    const message = err instanceof Error ? err.message : "Beklenmeyen sunucu hatası.";
    console.error(`[kerteriz-api] [${reqId}] ERROR:`, err);

    const response: ApiErrorResponse = {
      ok: false,
      error: {
        code: "INTERNAL_SERVER_ERROR",
        message,
      },
    };
    res.status(500).json(response);
  }
);

app.listen(port, () => {
  console.log(`[kerteriz-api] http://localhost:3001 adresinde çalışıyor`);
});