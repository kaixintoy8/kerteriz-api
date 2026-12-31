import { saveGpsFallbackSegments } from "../services/gpsSegmentService";
import { matchGpsRoute } from "../services/roadMatchingService";
import { Router } from "express";
import { pgPool } from "../db/pg";
import { requireAuthUser } from "./authRoute";
import type {
  ApiGpsPoint,
  ApiErrorResponse,
  SyncSessionRequest,
  SyncSessionResponse,
} from "../types/apiContracts";

export const sessionSyncRouter = Router();

const ALLOWED_STATUSES = new Set(["active", "paused", "completed", "finished"]);

function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  return Number.isFinite(Date.parse(value));
}

type ValidGpsPoint = Pick<
  ApiGpsPoint,
  "id" | "latitude" | "longitude" | "accuracyMeters" | "timestamp"
>;

function isValidGpsPoint(point: unknown): point is ValidGpsPoint {
  if (typeof point !== "object" || point === null) return false;

  const candidate = point as Partial<ValidGpsPoint>;

  return (
    typeof candidate.id === "string" &&
    typeof candidate.latitude === "number" &&
    Number.isFinite(candidate.latitude) &&
    candidate.latitude >= -90 &&
    candidate.latitude <= 90 &&
    typeof candidate.longitude === "number" &&
    Number.isFinite(candidate.longitude) &&
    candidate.longitude >= -180 &&
    candidate.longitude <= 180 &&
    typeof candidate.accuracyMeters === "number" &&
    Number.isFinite(candidate.accuracyMeters) &&
    candidate.accuracyMeters >= 0 &&
    candidate.accuracyMeters <= 25 &&
    isValidIsoDate(candidate.timestamp)
  );
}

export function filterValidGpsPoints(points: unknown[]): ValidGpsPoint[] {
  return points.filter(isValidGpsPoint);
}

sessionSyncRouter.post("/api/sessions/sync", requireAuthUser, async (req, res) => {
  const authUser = res.locals.authUser as { userId: number; username: string };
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

  if (!isValidIsoDate(body.session.startedAt)) {
    const err: ApiErrorResponse = {
      ok: false,
      error: {
        code: "INVALID_STARTED_AT",
        message: "Geçerli bir 'session.startedAt' tarihi zorunludur.",
      },
    };
    res.status(400).json(err);
    return;
  }

  if (body.session.endedAt !== undefined && body.session.endedAt !== null && !isValidIsoDate(body.session.endedAt)) {
    const err: ApiErrorResponse = {
      ok: false,
      error: {
        code: "INVALID_ENDED_AT",
        message: "'session.endedAt' geçerli bir tarih olmalıdır.",
      },
    };
    res.status(400).json(err);
    return;
  }

  const rawStatus = typeof body.session.status === "string" ? body.session.status.trim() : "completed";
  if (!ALLOWED_STATUSES.has(rawStatus)) {
    const err: ApiErrorResponse = {
      ok: false,
      error: {
        code: "INVALID_SESSION_STATUS",
        message: "Geçersiz 'session.status' değeri.",
      },
    };
    res.status(400).json(err);
    return;
  }

  const requestedUserId = typeof body.userId === "string" ? body.userId.trim() : "";
  if (requestedUserId && /^\d+$/.test(requestedUserId) && Number(requestedUserId) !== authUser.userId) {
    const err: ApiErrorResponse = {
      ok: false,
      error: {
        code: "FORBIDDEN_USER_SCOPE",
        message: "Başka bir kullanıcı adına oturum senkronize edilemez.",
      },
    };
    res.status(403).json(err);
    return;
  }

  const key = body.idempotencyKey.trim();
  const sessionId = body.session.id.trim();
  const numericUserId = authUser.userId;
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
      user_id: number;
      session_id: string;
      accepted_roads_count: number;
    }>(
      `SELECT user_id, session_id, accepted_roads_count
       FROM sync_idempotency
       WHERE idempotency_key = $1`,
      [key]
    );

    const isDuplicate = existingKey.rows.length > 0;

if (isDuplicate) {
  const existing = existingKey.rows[0];

  if (
    existing.user_id !== numericUserId ||
    existing.session_id !== sessionId
  ) {
    await client.query("ROLLBACK");

    const err: ApiErrorResponse = {
      ok: false,
      error: {
        code: "IDEMPOTENCY_KEY_CONFLICT",
        message: "Bu idempotencyKey başka bir kullanıcıya veya oturuma ait.",
      },
    };

    res.status(409).json(err);
    return;
  }

  await client.query("COMMIT");

  const response: SyncSessionResponse = {
    ok: true,
    idempotencyKey: key,
    sessionId,
    duplicate: true,
    acceptedRoadsCount: existing.accepted_roads_count,
  };

  res.status(200).json(response);
  return;
}

    const saved = await client.query(
    `INSERT INTO walking_sessions (
      id, user_id, started_at, ended_at, status,
      distance_meters, duration_seconds, synced, title
    )
    VALUES ($1, $2, $3::timestamptz, $4::timestamptz, $5, $6, $7, TRUE, $8)
    ON CONFLICT (id) DO UPDATE SET
      ended_at = COALESCE(EXCLUDED.ended_at, walking_sessions.ended_at),
      status = EXCLUDED.status,
      distance_meters = EXCLUDED.distance_meters,
      duration_seconds = EXCLUDED.duration_seconds,
      synced = TRUE,
      title = COALESCE(EXCLUDED.title, walking_sessions.title)
    WHERE walking_sessions.user_id = $2 
    RETURNING id`,
    [
      sessionId,
      numericUserId,
      body.session.startedAt,
      body.session.endedAt ?? null,
      rawStatus,
      Math.max(0, Number(body.session.distanceMeters ?? 0) || 0),
      Math.max(0, Math.floor(Number(body.session.durationSeconds ?? 0) || 0)),
      body.session.title?.trim() || null,
    ]
  );

    if (saved.rowCount === 0) {
      await client.query("ROLLBACK");
      res.status(403).json({
        ok: false,
        error: {
          code: "FORBIDDEN_USER_SCOPE",
          message: "Bu oturum başka bir kullanıcıya ait.",
        },
      });
      return;
    }

    const gpsPoints = filterValidGpsPoints(
      Array.isArray(body.points) ? body.points : []
    );

    for (const point of gpsPoints) {
      await client.query(
        `INSERT INTO gps_points (
           session_id,
           client_point_id,
           latitude,
           longitude,
           recorded_at,
           accuracy_meters
         )
         VALUES ($1, $2, $3, $4, $5::timestamptz, $6)
         ON CONFLICT (session_id, client_point_id) DO NOTHING`,
        [
          sessionId,
          point.id,
          point.latitude,
          point.longitude,
          point.timestamp,
          point.accuracyMeters,
        ]
      );
    }

// GPS rotasını OSM yol parçalarıyla eşleştir.
const matchedOsmSegments = await matchGpsRoute(
  gpsPoints,
  client
);

for (const segment of matchedOsmSegments) {
  await client.query(
    `
    INSERT INTO session_road_subsegments (
      session_id,
      road_subsegment_id
    )
    VALUES ($1, $2)
    ON CONFLICT (session_id, road_subsegment_id)
    DO NOTHING
    `,
    [sessionId, segment.roadSubsegmentId]
  );
}
    // GPS noktalarından yol segmentleri oluştur ve oturumla ilişkilendir.
        const savedGpsSegments = matchedOsmSegments.length === 0
      ? await saveGpsFallbackSegments(client, gpsPoints)
      : [];

    for (const segment of savedGpsSegments) {
      await client.query(
        `
        INSERT INTO session_road_subsegments (
          session_id,
          road_subsegment_id
        )
        VALUES ($1, $2)
        ON CONFLICT (session_id, road_subsegment_id)
        DO NOTHING
        `,
        [sessionId, segment.roadSubsegmentId]
      );
    }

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