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
  const orderedPoints = [...points].sort(
    (a, b) =>
      new Date(a.timestamp).getTime() -
      new Date(b.timestamp).getTime()
  );

  const matchedSegments = new Map<string, RoadMatchResult>();
  let previousSelected: RoadMatchResult | null = null;

  for (let i = 0; i < orderedPoints.length; i++) {
    const currentPoint = orderedPoints[i];

    const candidates = await findNearbyRoadSegments(currentPoint, client);
    
    if (candidates.length === 0) {
      continue;
    }

    let selectedCandidate: RoadMatchResult;

    if (i > 0) {
      const previousPoint = orderedPoints[i - 1];

      const movementBearing = calculateBearing(
        previousPoint,
        currentPoint
      );

      const rankedCandidates = rankRoadCandidates(
        candidates,
        movementBearing
      );

      if (previousSelected) {
        const sameWayCandidate = rankedCandidates.find(
          (candidate) =>
            candidate.osmWayId === previousSelected?.osmWayId &&
            candidate.osmWayId !== null
        );

        selectedCandidate = sameWayCandidate ?? rankedCandidates[0];
      } else {
        selectedCandidate = rankedCandidates[0];
      }
    } else {
      selectedCandidate = candidates[0];
    }
    previousSelected = selectedCandidate;

    matchedSegments.set(
      selectedCandidate.roadSubsegmentId,
      selectedCandidate
    );
  }

  return Array.from(matchedSegments.values());
}