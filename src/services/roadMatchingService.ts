import { pgPool } from "../db/pg";
import type { PoolClient } from "pg";

export interface RoadMatchPoint {
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  timestamp: string;
}

export interface RoadMatchResult {
  roadSubsegmentId: string;
  osmWayId: string | null;
  segmentIndex: number | null;
  roadName: string | null;
  distanceMeters: number;
  bearing: number;
}

export async function findNearbyRoadSegments(
  point: RoadMatchPoint,
  client?: PoolClient
): Promise<RoadMatchResult[]> {
  const searchRadius = Math.min(
    Math.max(point.accuracyMeters, 5),
    15
  );

  const db = client ?? pgPool;

  const result = await db.query<RoadMatchResult>(
    `
    WITH gps_point AS (
      SELECT ST_SetSRID(
        ST_MakePoint($1, $2),
        4326
      )::geography AS location
    )
    SELECT
      rs.id AS "roadSubsegmentId",
      rs.osm_way_id AS "osmWayId",
      rs.segment_index AS "segmentIndex",
      rs.road_name AS "roadName",
      degrees(
        ST_Azimuth(
          ST_StartPoint(rs.geom::geometry)::geography,
          ST_EndPoint(rs.geom::geometry)::geography
        )
      ) AS "bearing",
      ST_Distance(rs.geom, gps_point.location) AS "distanceMeters"
    FROM road_subsegments rs
    CROSS JOIN gps_point
    WHERE rs.source = 'openstreetmap'
      AND ST_DWithin(
        rs.geom,
        gps_point.location,
        $3
      )
    ORDER BY
      ST_Distance(rs.geom, gps_point.location)
    LIMIT 10
    `,
    [
      point.longitude,
      point.latitude,
      searchRadius,
    ]
  );

  return result.rows;
}


function calculateBearing(
  start: RoadMatchPoint,
  end: RoadMatchPoint
): number {
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;

  const lat1 = toRadians(start.latitude);
  const lat2 = toRadians(end.latitude);
  const deltaLon = toRadians(end.longitude - start.longitude);

  const y = Math.sin(deltaLon) * Math.cos(lat2);

  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(deltaLon);

  const bearing = (Math.atan2(y, x) * 180) / Math.PI;

  return (bearing + 360) % 360;
}

function calculateBearingDifference(
  first: number,
  second: number
): number {
  const difference = Math.abs(first - second);
  return Math.min(difference, 360 - difference);
}


export function rankRoadCandidates(
  candidates: RoadMatchResult[],
  movementBearing: number
): RoadMatchResult[] {
  return [...candidates].sort((a, b) => {
    const aDirectionDifference = Math.min(
      calculateBearingDifference(a.bearing, movementBearing),
      calculateBearingDifference(
        (a.bearing + 180) % 360,
        movementBearing
      )
    );

    const bDirectionDifference = Math.min(
      calculateBearingDifference(b.bearing, movementBearing),
      calculateBearingDifference(
        (b.bearing + 180) % 360,
        movementBearing
      )
    );

    const aScore =
      a.distanceMeters * 2 + aDirectionDifference * 0.15;

    const bScore =
      b.distanceMeters * 2 + bDirectionDifference * 0.15;

    return aScore - bScore;
  });
}

export async function matchGpsRoute(
  points: RoadMatchPoint[],
  client: PoolClient
): Promise<RoadMatchResult[]> {
  const orderedPoints = [...points]
    .filter((point) =>
      Number.isFinite(point.latitude) &&
      Number.isFinite(point.longitude) &&
      point.latitude >= -90 &&
      point.latitude <= 90 &&
      point.longitude >= -180 &&
      point.longitude <= 180 &&
      Number.isFinite(point.accuracyMeters) &&
      point.accuracyMeters >= 0 &&
      point.accuracyMeters <= 25 &&
      Number.isFinite(Date.parse(point.timestamp))
    )
    .sort(
      (a, b) =>
        Date.parse(a.timestamp) - Date.parse(b.timestamp)
    );

  const matchedSegments = new Map<string, RoadMatchResult>();
  const wayHitCounts = new Map<string, number>();

  let previousPoint: RoadMatchPoint | null = null;
  let previousSelected: RoadMatchResult | null = null;

  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;

  const calculateDistanceMeters = (
    a: RoadMatchPoint,
    b: RoadMatchPoint
  ): number => {
    const earthRadius = 6371000;
    const lat1 = toRadians(a.latitude);
    const lat2 = toRadians(b.latitude);
    const deltaLat = toRadians(b.latitude - a.latitude);
    const deltaLon = toRadians(b.longitude - a.longitude);

    const h =
      Math.sin(deltaLat / 2) ** 2 +
      Math.cos(lat1) *
        Math.cos(lat2) *
        Math.sin(deltaLon / 2) ** 2;

    return 2 * earthRadius * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  };

  for (const currentPoint of orderedPoints) {
    if (!previousPoint) {
      previousPoint = currentPoint;
      continue;
    }

    const elapsedSeconds =
      (Date.parse(currentPoint.timestamp) -
        Date.parse(previousPoint.timestamp)) / 1000;

    const movementMeters = calculateDistanceMeters(
      previousPoint,
      currentPoint
    );

    if (
      elapsedSeconds <= 0 ||
      elapsedSeconds > 30 ||
      movementMeters < 1.5 ||
      movementMeters > 50
    ) {
      previousPoint = currentPoint;
      previousSelected = null;
      continue;
    }

    const candidates = await findNearbyRoadSegments(
      currentPoint,
      client
    );

    if (candidates.length === 0) {
      previousPoint = currentPoint;
      previousSelected = null;
      continue;
    }

    const movementBearing = calculateBearing(
      previousPoint,
      currentPoint
    );

    const rankedCandidates = rankRoadCandidates(
      candidates,
      movementBearing
    );

    const selectedCandidate = [...rankedCandidates].sort((a, b) => {
      const aContinuityPenalty =
        previousSelected?.osmWayId &&
        a.osmWayId === previousSelected.osmWayId
          ? 0
          : 8;

      const bContinuityPenalty =
        previousSelected?.osmWayId &&
        b.osmWayId === previousSelected.osmWayId
          ? 0
          : 8;

      return (
        a.distanceMeters * 2 + aContinuityPenalty -
        (b.distanceMeters * 2 + bContinuityPenalty)
      );
    })[0];

    if (selectedCandidate) {
      const wayId = selectedCandidate.osmWayId;

      if (wayId !== null) {
        wayHitCounts.set(
          wayId,
          (wayHitCounts.get(wayId) ?? 0) + 1
        );

        matchedSegments.set(
          selectedCandidate.roadSubsegmentId,
          selectedCandidate
        );
      }
    }

    previousPoint = currentPoint;
    previousSelected = selectedCandidate ?? null;
  }

  return Array.from(matchedSegments.values()).filter(
    (segment) =>
      segment.osmWayId !== null &&
      (wayHitCounts.get(segment.osmWayId) ?? 0) >= 2
  );
}
