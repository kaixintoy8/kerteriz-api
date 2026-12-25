import type { RoadMatchPoint } from "./roadMatchingService";
import type { PoolClient } from "pg";

const SEGMENT_LENGTH_METERS = 5;
const MIN_SEGMENT_LENGTH_METERS = 2;
const MAX_GPS_ACCURACY_METERS = 25;
const MAX_POINT_GAP_SECONDS = 30;

interface Coordinate {
  latitude: number;
  longitude: number;
}

export interface GpsSegment {
  start: Coordinate;
  end: Coordinate;
}

interface SavedGpsSegment {
  roadSubsegmentId: string;
  gpsSegmentKey: string | null;
  source: "openstreetmap" | "gps";
}

function calculateDistance(
  first: Coordinate,
  second: Coordinate
): number {
  const toRadians = (value: number) => (value * Math.PI) / 180;
  const earthRadius = 6371000;

  const lat1 = toRadians(first.latitude);
  const lat2 = toRadians(second.latitude);
  const deltaLat = toRadians(second.latitude - first.latitude);
  const deltaLon = toRadians(second.longitude - first.longitude);

  const a =
    Math.sin(deltaLat / 2) ** 2 +
    Math.cos(lat1) *
      Math.cos(lat2) *
      Math.sin(deltaLon / 2) ** 2;

  return 2 * earthRadius * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function interpolate(
  start: Coordinate,
  end: Coordinate,
  fraction: number
): Coordinate {
  return {
    latitude:
      start.latitude + (end.latitude - start.latitude) * fraction,
    longitude:
      start.longitude + (end.longitude - start.longitude) * fraction,
  };
}
export function buildGpsSegments(points: RoadMatchPoint[]): GpsSegment[] {
  const orderedPoints = [...points]
    .filter(
      (point) =>
        Number.isFinite(point.latitude) &&
        Number.isFinite(point.longitude) &&
        point.latitude >= -90 &&
        point.latitude <= 90 &&
        point.longitude >= -180 &&
        point.longitude <= 180 &&
        Number.isFinite(point.accuracyMeters) &&
        point.accuracyMeters >= 0 &&
        point.accuracyMeters <= MAX_GPS_ACCURACY_METERS &&
        Number.isFinite(Date.parse(point.timestamp))
    )
    .sort(
      (a, b) =>
        new Date(a.timestamp).getTime() -
        new Date(b.timestamp).getTime()
    );

  const segments: GpsSegment[] = [];

  let segmentStart: Coordinate | null = null;
  let lastAcceptedPosition: Coordinate | null = null;
  let accumulatedDistance = 0;

  const saveRemainingSegment = () => {
  if (
    segmentStart &&
    lastAcceptedPosition &&
    accumulatedDistance >= MIN_SEGMENT_LENGTH_METERS
  ) {
    segments.push({
      start: segmentStart,
      end: lastAcceptedPosition,
    });
  }

  segmentStart = null;
  lastAcceptedPosition = null;
  accumulatedDistance = 0;
};

  for (let i = 1; i < orderedPoints.length; i++) {
    const previous = orderedPoints[i - 1];
    const current = orderedPoints[i];

    const timeGap =
      (new Date(current.timestamp).getTime() -
        new Date(previous.timestamp).getTime()) /
      1000;

    if (timeGap <= 0 || timeGap > MAX_POINT_GAP_SECONDS) {
  saveRemainingSegment();
  continue;
}

    const edgeStart: Coordinate = {
      latitude: previous.latitude,
      longitude: previous.longitude,
    };

    const edgeEnd: Coordinate = {
      latitude: current.latitude,
      longitude: current.longitude,
    };

    const edgeDistance = calculateDistance(edgeStart, edgeEnd);

    if (edgeDistance < 0.5 || edgeDistance > 50) {
      saveRemainingSegment();
      continue;
    }

    if (!segmentStart) {
      segmentStart = edgeStart;
      accumulatedDistance = 0;
    }

    let consumedDistance = 0;

    while (consumedDistance < edgeDistance) {
      const remainingEdgeDistance = edgeDistance - consumedDistance;
      const remainingSegmentDistance =
        SEGMENT_LENGTH_METERS - accumulatedDistance;

      const stepDistance = Math.min(
        remainingEdgeDistance,
        remainingSegmentDistance
      );

      consumedDistance += stepDistance;
      accumulatedDistance += stepDistance;

      const fraction = Math.min(consumedDistance / edgeDistance, 1);
      const currentPosition = interpolate(
        edgeStart,
        edgeEnd,
        fraction
      );

      lastAcceptedPosition = currentPosition;

      if (
        accumulatedDistance >= SEGMENT_LENGTH_METERS - 0.01 &&
        segmentStart
      ) {
        segments.push({
          start: segmentStart,
          end: currentPosition,
        });

        segmentStart = currentPosition;
        accumulatedDistance = 0;
      }
    }
  }

  saveRemainingSegment();
  return segments;
}


function createSegmentKey(segment: GpsSegment): string {
  const normalizeCoordinate = (point: Coordinate) => ({
    latitude: Math.round(point.latitude * 1_000_000),
    longitude: Math.round(point.longitude * 1_000_000),
  });

  const start = normalizeCoordinate(segment.start);
  const end = normalizeCoordinate(segment.end);

  const startKey = `${start.latitude}:${start.longitude}`;
  const endKey = `${end.latitude}:${end.longitude}`;

  // Yön bağımsız anahtar: A → B ve B → A aynı kimliği üretir.
  const orderedKeys = [startKey, endKey].sort();

  return `gps:${orderedKeys[0]}:${orderedKeys[1]}`;
}
export async function findExistingGpsSegments(
  client: PoolClient,
  wkt: string
): Promise<SavedGpsSegment[]> {
  const result = await client.query<{
    id: string;
    gpsSegmentKey: string | null;
  }>(
    `
    WITH new_segment AS (
      SELECT ST_GeogFromText($1) AS geom
    ),
    sampled_points AS (
      SELECT
        i,
        ST_LineInterpolatePoint(
          geom::geometry,
          i / 10.0
        )::geography AS point
      FROM new_segment
      CROSS JOIN generate_series(0, 10) AS i
    ),
    matches AS (
      SELECT
        existing.id,
        existing.gps_segment_key,
        COUNT(*) FILTER (
          WHERE ST_DWithin(existing.geom, sampled_points.point, 2)
        ) AS matched_points,
        ST_Distance(
          existing.geom,
          (SELECT geom FROM new_segment)
        ) AS distance_m,
        ABS(
          COS(
            ST_Azimuth(
              ST_StartPoint(existing.geom::geometry)::geography,
              ST_EndPoint(existing.geom::geometry)::geography
            )
            -
            ST_Azimuth(
              ST_StartPoint((SELECT geom FROM new_segment)::geometry)::geography,
              ST_EndPoint((SELECT geom FROM new_segment)::geometry)::geography
            )
          )
        ) AS direction_score
      FROM road_subsegments existing
      CROSS JOIN sampled_points
      WHERE existing.source IN ('openstreetmap', 'gps')
        AND ST_DWithin(
          existing.geom,
          (SELECT geom FROM new_segment),
          5
        )
        AND ST_Length(existing.geom) > 1
      GROUP BY existing.id, existing.gps_segment_key, existing.geom
    )
    SELECT
      id::text AS id,
      gps_segment_key AS "gpsSegmentKey"
    FROM matches
    WHERE matched_points >= 3
      AND distance_m <= 2
      AND direction_score >= 0.966
    ORDER BY matched_points DESC, distance_m ASC
    `,
    [wkt]
  );

  return result.rows.map((match) => ({
    roadSubsegmentId: match.id,
    gpsSegmentKey: match.gpsSegmentKey,
    source: match.gpsSegmentKey === null ? "openstreetmap" : "gps",
  }));
}

export async function saveGpsFallbackSegments(
  client: PoolClient,
  points: RoadMatchPoint[]
): Promise<SavedGpsSegment[]> {
  const segments = buildGpsSegments(points);

  if (segments.length === 0) return [];

const savedSegments = new Map<string, SavedGpsSegment>();

  for (const segment of segments) {
    const wkt =
      `LINESTRING(` +
      `${segment.start.longitude} ${segment.start.latitude},` +
      `${segment.end.longitude} ${segment.end.latitude}` +
      `)`;

    const existing = await findExistingGpsSegments(client, wkt);

    if (existing.length > 0) {
      for (const match of existing) {
        savedSegments.set(match.roadSubsegmentId, match);
      }
      continue;
    }

    const gpsSegmentKey = createSegmentKey(segment);

    const inserted = await client.query<{
      id: string;
    }>(
      `
      INSERT INTO road_subsegments (
        road_name,
        geom,
        source,
        gps_segment_key
      )
      VALUES (
        NULL,
        ST_GeogFromText($1),
        'gps',
        $2
      )
      ON CONFLICT (gps_segment_key)
      WHERE gps_segment_key IS NOT NULL
      DO NOTHING
      RETURNING id::text AS id
      `,
      [wkt, gpsSegmentKey]
    );

    if (inserted.rows.length > 0) {
      const saved: SavedGpsSegment = {
        roadSubsegmentId: inserted.rows[0].id,
        gpsSegmentKey,
        source: "gps",
      };

      savedSegments.set(saved.roadSubsegmentId, saved);
      continue;
    }

    const duplicate = await client.query<{
      id: string;
    }>(
      `
      SELECT id::text AS id
      FROM road_subsegments
      WHERE gps_segment_key = $1
      LIMIT 1
      `,
      [gpsSegmentKey]
    );

    if (duplicate.rows.length > 0) {
      const saved: SavedGpsSegment = {
        roadSubsegmentId: duplicate.rows[0].id,
        gpsSegmentKey,
        source: "gps",
      };

      savedSegments.set(saved.roadSubsegmentId, saved);
    }
  }

return Array.from(savedSegments.values());
}