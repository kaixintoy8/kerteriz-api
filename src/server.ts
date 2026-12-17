import cors from "cors";
import express from "express";
import { authRouter } from "./routes/authRoute";
import { healthRouter } from "./routes/healthRoute";
import { roadMatchRouter } from "./routes/roadMatchRoute";
import { sessionsReadRouter } from "./routes/sessionsReadRoute";
import { sessionSyncRouter } from "./routes/sessionSyncRoute";
import type { ApiErrorResponse } from "./types/apiContracts";

const app = express();
const port = Number(process.env.PORT ?? 3001);

app.use(cors());
app.use(express.json({ limit: "2mb" }));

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

app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const message = err instanceof Error ? err.message : "Beklenmeyen sunucu hatası.";
  const response: ApiErrorResponse = {
    ok: false,
    error: {
      code: "INTERNAL_SERVER_ERROR",
      message,
    },
  };
  res.status(500).json(response);
});

app.listen(port, () => {
  console.log(`[kerteriz-api] http://localhost:${port} adresinde çalışıyor`);
});