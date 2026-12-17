import { Router } from "express";
import { pgPool } from "../db/pg";
import type {
  ApiErrorResponse,
  SyncSessionRequest,
  SyncSessionResponse,
} from "../types/apiContracts";

export const sessionSyncRouter = Router();

sessionSyncRouter.post("/api/sessions/sync", async (req, res) => {
  const body = req.body as Partial<SyncSessionRequest> | undefined;

  if (!body || typeof body.idempotencyKey !== "string" || body.idempotencyKey.trim().length === 0) {
    const err: ApiErrorResponse = {
      ok: false,
      error: {
        code: "MISSING_IDEMPOTENCY_KEY",
        message: "'idempotencyKey' alanı zorunludur.",
      },
    };
    res.status(400).json(err);
    return;
  }

  if (!body.userId || typeof body.userId !== "string" || body.userId.trim().length === 0) {
    const err: ApiErrorResponse = {
      ok: false,
      error: {
        code: "MISSING_USER_ID",
        message: "'userId' alanı zorunludur.",
      },
    };
    res.status(400).json(err);
    return;
  }

  if (!body.session || typeof body.session.id !== "string" || body.session.id.trim().length === 0) {
    const err: ApiErrorResponse = {
      ok: false,
      error: {
        code: "INVALID_SESSION",
        message: "Geçerli bir 'session.id' alanı zorunludur.",
      },
    };
    res.status(400).json(err);
    return;
  }

  const key = body.idempotencyKey.trim();
  const rawUserId = body.userId.trim();
  const sessionId = body.session.id.trim();
  const roads = Array.isArray(body.matchedRoads) ? body.matchedRoads : [];

  const uniqueRoadsMap = new Map<string, { roadSegmentId: string; roadName?: string }>();
  for (const r of roads) {
    if (r && typeof r.roadSegmentId === "string" && r.roadSegmentId.trim().length > 0) {
      const id = r.roadSegmentId.trim();
      if (!uniqueRoadsMap.has(id)) {
        uniqueRoadsMap.set(id, {
          roadSegmentId: id,
          roadName: r.roadName?.trim() || undefined,
        });
      }
    }
  }

  const client = await pgPool.connect();
  try {
    await client.query("BEGIN");

    const existingKey = await client.query<{
      session_id: string;
      accepted_roads_count: number;
    }>(
      `SELECT session_id, accepted_roads_count
       FROM sync_idempotency
       WHERE idempotency_key = $1`,
      [key]
    );

    if (existingKey.rows.length > 0) {
      await client.query("COMMIT");
      const dup: SyncSessionResponse = {
        ok: true,
        idempotencyKey: key,
        sessionId: existingKey.rows[0].session_id,
        duplicate: true,
        acceptedRoadsCount: existingKey.rows[0].accepted_roads_count,
      };
      res.status(200).json(dup);
      return;
    }

    // userId sayısal bir ID değilse (örneğin uygulama içi kimlik veya UID ise) tutarlı bir kullanıcı kaydı sağla
    let numericUserId: number;
    if (/^\d+$/.test(rawUserId)) {
      numericUserId = Number(rawUserId);
      const userCheck = await client.query<{ id: number }>(
        `SELECT id FROM users WHERE id = $1`,
        [numericUserId]
      );
      if (userCheck.rows.length === 0) {
        const fallbackUsername = `user_${numericUserId}`;
        const upserted = await client.query<{ id: number }>(
          `INSERT INTO users (username, password_hash)
           VALUES ($1, 'api_synced_user')
           ON CONFLICT (username) DO UPDATE SET username = EXCLUDED.username
           RETURNING id`,
          [fallbackUsername]
        );
        numericUserId = upserted.rows[0].id;
      }
    } else {
      const safeUsername = rawUserId.slice(0, 50);
      const upserted = await client.query<{ id: number }>(
        `INSERT INTO users (username, password_hash)
         VALUES ($1, 'api_synced_user')
         ON CONFLICT (username) DO UPDATE SET username = EXCLUDED.username
         RETURNING id`,
        [safeUsername]
      );
      numericUserId = upserted.rows[0].id;
    }

    await client.query(
      `INSERT INTO walking_sessions (
         id, user_id, started_at, ended_at, status, distance_meters, duration_seconds, synced
       )
       VALUES ($1, $2, $3::timestamptz, $4::timestamptz, $5, $6, $7, TRUE)
       ON CONFLICT (id) DO UPDATE SET
         ended_at = COALESCE(EXCLUDED.ended_at, walking_sessions.ended_at),
         status = EXCLUDED.status,
         distance_meters = EXCLUDED.distance_meters,
         duration_seconds = EXCLUDED.duration_seconds,
         synced = TRUE`,
      [
        sessionId,
        numericUserId,
        body.session.startedAt,
        body.session.endedAt ?? null,
        body.session.status,
        Number(body.session.distanceMeters ?? 0),
        Math.max(0, Math.floor(Number(body.session.durationSeconds ?? 0))),
      ]
    );

    for (const road of uniqueRoadsMap.values()) {
      await client.query(
        `INSERT INTO road_segments (id, name)
         VALUES ($1, $2)
         ON CONFLICT (id) DO UPDATE SET
           name = COALESCE(EXCLUDED.name, road_segments.name)`,
        [road.roadSegmentId, road.roadName ?? null]
      );

      await client.query(
        `INSERT INTO session_road_visits (session_id, road_segment_id)
         VALUES ($1, $2)
         ON CONFLICT (session_id, road_segment_id) DO NOTHING`,
        [sessionId, road.roadSegmentId]
      );
    }

    await client.query(
      `INSERT INTO sync_idempotency (
         idempotency_key, user_id, session_id, accepted_roads_count
       )
       VALUES ($1, $2, $3, $4)`,
      [key, numericUserId, sessionId, uniqueRoadsMap.size]
    );

    await client.query("COMMIT");

    const response: SyncSessionResponse = {
      ok: true,
      idempotencyKey: key,
      sessionId,
      duplicate: false,
      acceptedRoadsCount: uniqueRoadsMap.size,
    };
    res.status(200).json(response);
  } catch (err) {
    await client.query("ROLLBACK");
    const message = err instanceof Error ? err.message : "PostgreSQL kayıt hatası.";
    const errorBody: ApiErrorResponse = {
      ok: false,
      error: {
        code: "PG_SYNC_ERROR",
        message,
      },
    };
    res.status(500).json(errorBody);
  } finally {
    client.release();
  }
});