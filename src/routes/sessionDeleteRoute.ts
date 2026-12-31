import { Router } from "express";
import { pgPool } from "../db/pg";
import type { ApiErrorResponse } from "../types/apiContracts";

export const sessionDeleteRouter = Router();

sessionDeleteRouter.delete("/api/sessions/:sessionId", async (req, res) => {
  const sessionId = String(req.params.sessionId ?? "").trim();
  if (!sessionId) {
    const err: ApiErrorResponse = {
      ok: false,
      error: { code: "INVALID_SESSION_ID", message: "Geçersiz oturum ID." },
    };
    res.status(400).json(err);
    return;
  }

  const rawUserId =
    (req as { userId?: string | number }).userId ??
    req.query.userId ??
    (req.body as { userId?: string | number } | undefined)?.userId;

  const numericUserId = Number(rawUserId);
  if (!Number.isInteger(numericUserId) || numericUserId <= 0) {
    const err: ApiErrorResponse = {
      ok: false,
      error: { code: "UNAUTHORIZED", message: "Geçerli kullanıcı doğrulaması gerekli." },
    };
    res.status(401).json(err);
    return;
  }

  const client = await pgPool.connect();
  try {
    await client.query("BEGIN");

    const delSession = await client.query(
      `DELETE FROM walking_sessions WHERE id = $1 AND user_id = $2 RETURNING id`,
      [sessionId, numericUserId]
    );

    if (delSession.rowCount === 0) {
      await client.query("ROLLBACK");
      const err: ApiErrorResponse = {
        ok: false,
        error: { code: "NOT_FOUND", message: "Oturum bulunamadı." },
      };
      res.status(404).json(err);
      return;
    }

    await client.query(`DELETE FROM session_road_visits WHERE session_id = $1`, [sessionId]).catch(() => {});
    await client.query(`DELETE FROM sync_idempotency WHERE session_id = $1 AND user_id = $2`, [sessionId, numericUserId]).catch(() => {});

    await client.query("COMMIT");
    res.status(200).json({ ok: true, deletedSessionId: sessionId });
  } catch (err) {
    await client.query("ROLLBACK");
    const message = err instanceof Error ? err.message : "Oturum silinemedi.";
    const apiErr: ApiErrorResponse = {
      ok: false,
      error: { code: "PG_DELETE_ERROR", message },
    };
    res.status(500).json(apiErr);
  } finally {
    client.release();
  }
});