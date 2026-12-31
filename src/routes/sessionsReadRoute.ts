import { Router } from "express";
import { pgPool } from "../db/pg";
import { requireAuthUser } from "./authRoute";
import type { ApiErrorResponse } from "../types/apiContracts";

export const sessionsReadRouter = Router();

interface RoadGeometryRow {
  road_segment_id: string;
  road_name: string | null;
  geometry: unknown;
}

export function mapRoadGeometryRows(rows: RoadGeometryRow[]) {
  const geometriesById = new Map<
    string,
    {
      roadSegmentId: string;
      roadName?: string;
      geometry: unknown;
    }
  >();

  for (const row of rows) {
    if (!geometriesById.has(row.road_segment_id)) {
      geometriesById.set(row.road_segment_id, {
        roadSegmentId: row.road_segment_id,
        roadName: row.road_name ?? undefined,
        geometry: row.geometry,
      });
    }
  }

  return Array.from(geometriesById.values());
}

sessionsReadRouter.get("/api/sessions", requireAuthUser, async (req, res) => {
  const authUser = res.locals.authUser as { userId: number; username: string };
  const rawUserId = typeof req.query.userId === "string" ? req.query.userId.trim() : "";

  if (!rawUserId) {
    const err: ApiErrorResponse = {
      ok: false,
      error: {
        code: "MISSING_USER_ID",
        message: "'userId' sorgu parametresi zorunludur.",
      },
    };
    res.status(400).json(err);
    return;
  }

  const numericUserId = Number(rawUserId);
  if (!Number.isInteger(numericUserId) || numericUserId <= 0) {
    const err: ApiErrorResponse = {
      ok: false,
      error: {
        code: "INVALID_USER_ID",
        message: "Geçerli bir sayısal 'userId' parametresi zorunludur.",
      },
    };
    res.status(400).json(err);
    return;
  }

  if (numericUserId !== authUser.userId) {
    const err: ApiErrorResponse = {
      ok: false,
      error: {
        code: "FORBIDDEN_USER_SCOPE",
        message: "Başka bir kullanıcının oturumlarına erişilemez.",
      },
    };
    res.status(403).json(err);
    return;
  }

  try {
    const sessionsResult = await pgPool.query<{
      id: string;
      user_id: number;
      started_at: string;
      ended_at: string | null;
      status: string;
      distance_meters: number;
      duration_seconds: number;
      synced: boolean;
      title: string | null;
    }>(
      `SELECT id, user_id, started_at, ended_at, status, distance_meters, duration_seconds, synced, title
       FROM walking_sessions
       WHERE user_id = $1
       ORDER BY started_at DESC`,
      [numericUserId]
    );

    
    const sessionRoadsResult = await pgPool.query<{
      session_id: string;
      road_segment_id: string;
    }>(
      `WITH all_session_roads AS (
        SELECT
          srv.session_id,
          'legacy:' || srv.road_segment_id::text AS road_segment_id
        FROM session_road_visits srv
        JOIN walking_sessions ws ON ws.id = srv.session_id
        WHERE ws.user_id = $1

        UNION

        SELECT
          srs.session_id,
          CASE
            WHEN rs.source = 'openstreetmap'
              AND rs.osm_way_id IS NOT NULL
            THEN 'osm:' || rs.osm_way_id::text
            ELSE 'gps:' || rs.id::text
          END AS road_segment_id
        FROM session_road_subsegments srs
        JOIN walking_sessions ws ON ws.id = srs.session_id
        JOIN road_subsegments rs ON rs.id = srs.road_subsegment_id
        WHERE ws.user_id = $1
          AND rs.source IN ('openstreetmap', 'gps')
      )
      SELECT DISTINCT session_id, road_segment_id
      FROM all_session_roads`,
      [numericUserId]
    );


    const gpsPointsResult = await pgPool.query<{
  id: string;
  session_id: string;
  latitude: number;
  longitude: number;
  recorded_at: string;
  accuracy_meters: number | null;
}>(
  `SELECT
     COALESCE(client_point_id, id::text) AS id,
     session_id,
     latitude,
     longitude,
     recorded_at,
     accuracy_meters
   FROM gps_points
   WHERE session_id IN (
     SELECT id FROM walking_sessions WHERE user_id = $1
   )
   ORDER BY recorded_at ASC`,
  [numericUserId]
);

const pointsBySessionId: Record<string, {
  id: string;
  sessionId: string;
  latitude: number;
  longitude: number;
  timestamp: string;
  accuracyMeters: number;
}[]> = {};

for (const point of gpsPointsResult.rows) {
  if (!pointsBySessionId[point.session_id]) {
    pointsBySessionId[point.session_id] = [];
  }

  pointsBySessionId[point.session_id].push({
    id: point.id,
    sessionId: point.session_id,
    latitude: Number(point.latitude),
    longitude: Number(point.longitude),
    timestamp: new Date(point.recorded_at).toISOString(),
    accuracyMeters: Number(point.accuracy_meters) || 0,
  });
}

    const roadsBySessionId = new Map<string, string[]>();
    for (const r of sessionRoadsResult.rows) {
      const list = roadsBySessionId.get(r.session_id) ?? [];
      if (!list.includes(r.road_segment_id)) {
        list.push(r.road_segment_id);
      }
      roadsBySessionId.set(r.session_id, list);
    }

    
    const visitsResult = await pgPool.query<{
      road_segment_id: string;
      road_name: string | null;
      session_count: string;
    }>(
      `WITH all_visits AS (
        SELECT
          srv.session_id,
          'legacy:' || srv.road_segment_id::text AS road_segment_id,
          rs.name AS road_name
        FROM session_road_visits srv
        JOIN walking_sessions ws ON ws.id = srv.session_id
        LEFT JOIN road_segments rs ON rs.id = srv.road_segment_id
        WHERE ws.user_id = $1

        UNION ALL

        SELECT
          srs.session_id,
          CASE
            WHEN rs.source = 'openstreetmap'
              AND rs.osm_way_id IS NOT NULL
            THEN 'osm:' || rs.osm_way_id::text
            ELSE 'gps:' || rs.id::text
          END AS road_segment_id,
          COALESCE(NULLIF(BTRIM(rs.road_name), ''), NULLIF(BTRIM(ow.road_name), '')) AS road_name
        FROM session_road_subsegments srs
        JOIN walking_sessions ws ON ws.id = srs.session_id
        JOIN road_subsegments rs ON rs.id = srs.road_subsegment_id
        LEFT JOIN osm_ways ow ON ow.osm_way_id = rs.osm_way_id
        WHERE ws.user_id = $1
          AND rs.source IN ('openstreetmap', 'gps')
      )
      SELECT
        road_segment_id,
        MIN(road_name) AS road_name,
        COUNT(DISTINCT session_id)::text AS session_count
      FROM all_visits
      GROUP BY road_segment_id
      ORDER BY road_segment_id ASC`,
      [numericUserId]
    );

    const roadGeometriesResult = await pgPool.query<{
      road_segment_id: string;
      road_name: string | null;
      geometry: unknown;
    }>(
      `WITH visited_ways AS (
        SELECT DISTINCT rs.osm_way_id
        FROM session_road_subsegments srs
        JOIN walking_sessions ws ON ws.id = srs.session_id
        JOIN road_subsegments rs ON rs.id = srs.road_subsegment_id
        WHERE ws.user_id = $1
          AND rs.source = 'openstreetmap'
          AND rs.osm_way_id IS NOT NULL
      ),
      visited_gps_segments AS (
        SELECT DISTINCT rs.id
        FROM session_road_subsegments srs
        JOIN walking_sessions ws ON ws.id = srs.session_id
        JOIN road_subsegments rs ON rs.id = srs.road_subsegment_id
        WHERE ws.user_id = $1
          AND rs.source = 'gps'
      )
      SELECT
        'osm:' || rs.osm_way_id::text AS road_segment_id,
        MIN(COALESCE(NULLIF(BTRIM(rs.road_name), ''), NULLIF(BTRIM(ow.road_name), ''))) AS road_name,
      ST_AsGeoJSON(ST_LineMerge(ST_Collect(rs.geom::geometry)))::json AS geometry      
      FROM road_subsegments rs
      JOIN visited_ways vw ON vw.osm_way_id = rs.osm_way_id
      LEFT JOIN osm_ways ow ON ow.osm_way_id = rs.osm_way_id
      WHERE rs.source = 'openstreetmap'
      AND rs.id IN (
        SELECT srs.road_subsegment_id
        FROM session_road_subsegments srs
        JOIN walking_sessions ws ON ws.id = srs.session_id
        WHERE ws.user_id = $1
      )
      GROUP BY rs.osm_way_id

      UNION ALL

      SELECT
         'gps:' || rs.id::text AS road_segment_id,
         rs.road_name,
         ST_AsGeoJSON(ST_LineMerge(rs.geom::geometry))::json AS geometry
       FROM road_subsegments rs
       JOIN visited_gps_segments vgs ON vgs.id = rs.id
       WHERE rs.source = 'gps'`,
      [numericUserId]
    );

    const roadGeometries = mapRoadGeometryRows(roadGeometriesResult.rows);


    const sessions = sessionsResult.rows.map((row) => ({
      id: row.id,
      userId: String(row.user_id),
      title: row.title ?? undefined,
      startedAt: new Date(row.started_at).toISOString(),
      endedAt: row.ended_at ? new Date(row.ended_at).toISOString() : undefined,
      status: row.status,
      distanceMeters: Number(row.distance_meters) || 0,
      durationSeconds: Number(row.duration_seconds) || 0,
      synced: Boolean(row.synced),
      matchedRoadIds: roadsBySessionId.get(row.id) ?? [],
    }));

    const roadVisits = visitsResult.rows.map((row) => ({
      roadSegmentId: row.road_segment_id,
      roadName: row.road_name ?? undefined,
      sessionCount: Number(row.session_count) || 1,
    }));

  res.status(200).json({
    ok: true,
    sessions,
    roadVisits,
    pointsBySessionId,
    roadGeometries,
  });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Oturumlar okunurken hata oluştu.";
    const apiErr: ApiErrorResponse = {
      ok: false,
      error: {
        code: "PG_READ_ERROR",
        message,
      },
    };
    res.status(500).json(apiErr);
  }
});
sessionsReadRouter.patch("/api/sessions/:id", requireAuthUser, async (req, res) => {
  const authUser = res.locals.authUser as { userId: number; username: string };
  const sessionId = req.params.id;
  const title = typeof req.body?.title === "string"
    ? req.body.title.trim()
    : "";

  if (!title || title.length > 100) {
    res.status(400).json({
      ok: false,
      error: {
        code: "INVALID_SESSION_TITLE",
        message: "Oturum adı boş olamaz ve 100 karakteri geçemez.",
      },
    });
    return;
  }

  try {
    const result = await pgPool.query(
      `UPDATE walking_sessions
       SET title = $1
       WHERE id = $2 AND user_id = $3
       RETURNING id, title`,
      [title, sessionId, authUser.userId]
    );

    if (result.rowCount === 0) {
      res.status(404).json({
        ok: false,
        error: {
          code: "SESSION_NOT_FOUND",
          message: "Oturum bulunamadı.",
        },
      });
      return;
    }

    res.status(200).json({
      ok: true,
      session: {
        id: result.rows[0].id,
        title: result.rows[0].title,
      },
    });
  } catch (err) {
    const message = err instanceof Error
      ? err.message
      : "Oturum adı güncellenirken hata oluştu.";

    res.status(500).json({
      ok: false,
      error: {
        code: "SESSION_UPDATE_ERROR",
        message,
      },
    });
  }
});
