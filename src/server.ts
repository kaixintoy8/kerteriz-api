
import "dotenv/config";
import cors from "cors";
import express from "express";
import crypto from "crypto";

import { authRouter } from "./routes/authRoute";
import { healthRouter } from "./routes/healthRoute";
import { roadMatchRouter } from "./routes/roadMatchRoute";
import { sessionsReadRouter } from "./routes/sessionsReadRoute";
import { sessionSyncRouter } from "./routes/sessionSyncRoute";
import { sessionDeleteRouter } from "./routes/sessionDeleteRoute";
import type { ApiErrorResponse } from "./types/apiContracts";

const app = express();
const port = Number(process.env.PORT ?? 3001);

const allowedOrigins = [
  "https://kerteriz-app.netlify.app",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
];

app.use(
  cors({
    origin(origin, callback) {
      // Origin bulunmayan sunucu-sunucu isteklerine izin ver.
      if (!origin) {
        callback(null, true);
        return;
      }

      if (allowedOrigins.includes(origin)) {
        callback(null, true);
        return;
      }

      callback(new Error(`CORS blocked: ${origin}`));
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    optionsSuccessStatus: 204,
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

// API Routes
app.use(authRouter);
app.use(healthRouter);
app.use(roadMatchRouter);
app.use(sessionsReadRouter);
app.use(sessionSyncRouter);
app.use(sessionDeleteRouter);

// 404 Handler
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

// Global Error Handler
app.use(
  (
    err: unknown,
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction
  ) => {
    const reqId = String(res.locals.reqId ?? "-");
    const message =
      err instanceof Error
        ? err.message
        : "Beklenmeyen sunucu hatası.";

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
  console.log(`[kerteriz-api] ${port} portunda çalışıyor`);
});