import type { PoolClient } from "pg";
import type { RoadMatchPoint } from "./roadMatchingService";

const MAX_ACCURACY_METERS = 25;
const MAX_CANDIDATES_PER_POINT = 8;
const MAX_SEARCH_RADIUS_METERS = 25;
const MAX_GAP_SECONDS = 30;
const MAX_MOVEMENT_METERS = 50;
const MIN_MOVEMENT_METERS = 1.5;

export interface RoadGraphCandidate {
  osmWayId: string;
  roadName: string | null;
  highway: string;
  distanceMeters: number;
  fraction: number;
  wayLengthMeters: number;
  snappedLatitude: number;
  snappedLongitude: number;
}

export interface RoadGraphMatchedPoint {
  timestamp: string;
  latitude: number;
  longitude: number;
  candidate: RoadGraphCandidate;
}

export interface RoadGraphTransition {
  fromWayId: string;
  toWayId: string;
  elapsedSeconds: number;
  gpsMovementMeters: number;
  sameWayDistanceMeters: number | null;
  snappedGapMeters: number;
  countedInDistance: boolean;
}

export interface RoadGraphMatchResult {
  matchedPoints: RoadGraphMatchedPoint[];
  transitions: RoadGraphTransition[];
  totalKnownRoadDistanceMeters: number;
  sameWayTransitionCount: number;
  unresolvedTransitionCount: number;
  skippedGapCount: number;
  unmatchedPointCount: number;
  skippedGapReasons: {
    noRoadCandidate: number;
    invalidElapsed: number;
    gapTooLong: number;
    movementTooSmall: number;
    movementTooLarge: number;
  };
  noRoadCandidateCount: number;
nonPositiveElapsedCount: number;
longGapCount: number;
tooLittleMovementCount: number;
tooMuchMovementCount: number;
}

interface CandidateRow {
  osmWayId: string;
  roadName: string | null;
  highway: string;
  distanceMeters: number;
  fraction: number;
  wayLengthMeters: number;
  snappedLatitude: number;
  snappedLongitude: number;
}

function isValidPoint(point: RoadMatchPoint): boolean {
  return (
    Number.isFinite(point.latitude) &&
    point.latitude >= -90 &&
    point.latitude <= 90 &&
    Number.isFinite(point.longitude) &&
    point.longitude >= -180 &&
    point.longitude <= 180 &&
    Number.isFinite(point.accuracyMeters) &&
    point.accuracyMeters > 0 &&
    point.accuracyMeters <= MAX_ACCURACY_METERS &&
    Number.isFinite(Date.parse(point.timestamp))
  );
}

function toRadians(value: number): number {
  return (value * Math.PI) / 180;
}

function calculateDistanceMeters(
  first: { latitude: number; longitude: number },
  second: { latitude: number; longitude: number }
): number {
  const earthRadius = 6_371_000;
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

function getHighwayPenalty(highway: string): number {
  switch (highway) {
    case "footway":
    case "pedestrian":
    case "path":
      return 0;

    case "steps":
    case "living_street":
      return 0.5;

    case "service":
    case "residential":
    case "cycleway":
      return 1.5;

    case "tertiary":
    case "secondary":
    case "secondary_link":
      return 3;

    case "primary":
    case "primary_link":
    case "trunk":
    case "trunk_link":
      return 5;

    case "elevator":
      return 8;

    default:
      return 2;
  }
}

async function findRoadCandidates(
  point: RoadMatchPoint,
  client: PoolClient
): Promise<RoadGraphCandidate[]> {
  const searchRadius = Math.min(
    Math.max(point.accuracyMeters + 5, 8),
    MAX_SEARCH_RADIUS_METERS
  );

  const result = await client.query<CandidateRow>(
    `
    WITH gps_point AS (
      SELECT
        ST_SetSRID(
          ST_MakePoint($1, $2),
          4326
        ) AS geom
    ),
    candidates AS (
      SELECT
        w.osm_way_id AS "osmWayId",
        w.road_name AS "roadName",
        w.highway AS highway,
        ST_Distance(
          w.geom::geography,
          gps_point.geom::geography
        ) AS "distanceMeters",
        ST_LineLocatePoint(
          w.geom,
          ST_ClosestPoint(w.geom, gps_point.geom)
        ) AS fraction,
        ST_Length(w.geom::geography) AS "wayLengthMeters",
        ST_Y(
          ST_ClosestPoint(w.geom, gps_point.geom)
        ) AS "snappedLatitude",
        ST_X(
          ST_ClosestPoint(w.geom, gps_point.geom)
        ) AS "snappedLongitude"
      FROM osm_ways w
      CROSS JOIN gps_point
      WHERE ST_DWithin(
        w.geom::geography,
        gps_point.geom::geography,
        $3
      )
    )
    SELECT *
    FROM candidates
    ORDER BY "distanceMeters" ASC
    LIMIT $4
    `,
    [
      point.longitude,
      point.latitude,
      searchRadius,
      MAX_CANDIDATES_PER_POINT,
    ]
  );

  return result.rows;
}

function scoreCandidate(
  candidate: RoadGraphCandidate,
  previous: RoadGraphMatchedPoint | null,
  gpsMovementMeters: number
): number {
  let score =
    candidate.distanceMeters +
    getHighwayPenalty(candidate.highway);

  if (!previous) {
    return score;
  }

  const previousCandidate = previous.candidate;

  if (candidate.osmWayId === previousCandidate.osmWayId) {
    const roadMovement = Math.abs(
      candidate.fraction - previousCandidate.fraction
    ) * candidate.wayLengthMeters;

    score += Math.abs(roadMovement - gpsMovementMeters) * 0.6;
    return score;
  }

  const snappedGap = calculateDistanceMeters(
    {
      latitude: previousCandidate.snappedLatitude,
      longitude: previousCandidate.snappedLongitude,
    },
    {
      latitude: candidate.snappedLatitude,
      longitude: candidate.snappedLongitude,
    }
  );

  // Farklı yollar arasında bağlantı kanıtlanmadığı için
  // yol geçişine ceza uygulanır; bu mesafe yürüyüşe eklenmez.
  score += 6 + Math.abs(snappedGap - gpsMovementMeters) * 0.25;

  if (snappedGap > 15) {
    score += snappedGap * 0.5;
  }

  return score;
}

export async function matchGpsRouteWithRoadGraph(
  points: RoadMatchPoint[],
  client: PoolClient
): Promise<RoadGraphMatchResult> {
  const orderedPoints = [...points]
    .filter(isValidPoint)
    .sort(
      (a, b) =>
        Date.parse(a.timestamp) - Date.parse(b.timestamp)
    );

  const matchedPoints: RoadGraphMatchedPoint[] = [];
  const transitions: RoadGraphTransition[] = [];
  const skippedGapReasons = {
  noRoadCandidate: 0,
  invalidElapsed: 0,
  gapTooLong: 0,
  movementTooSmall: 0,
  movementTooLarge: 0,
};

  let totalKnownRoadDistanceMeters = 0;
  let sameWayTransitionCount = 0;
  let unresolvedTransitionCount = 0;
  let skippedGapCount = 0;
  let unmatchedPointCount = 0;
  let noRoadCandidateCount = 0;
  let nonPositiveElapsedCount = 0;
  let longGapCount = 0;
  let tooLittleMovementCount = 0;
  let tooMuchMovementCount = 0;

  let previousGpsPoint: RoadMatchPoint | null = null;
  let previousMatchedPoint: RoadGraphMatchedPoint | null = null;

  for (const currentPoint of orderedPoints) {
    const candidates = await findRoadCandidates(currentPoint, client);

    if (candidates.length === 0) {
      unmatchedPointCount += 1;
      noRoadCandidateCount += 1;
      previousGpsPoint = currentPoint;
      previousMatchedPoint = null;
      skippedGapCount += 1;
      continue;
    }

    let gpsMovementMeters = 0;
    let elapsedSeconds = 0;

    if (previousGpsPoint) {
      elapsedSeconds =
        (Date.parse(currentPoint.timestamp) -
          Date.parse(previousGpsPoint.timestamp)) / 1000;

      gpsMovementMeters = calculateDistanceMeters(
        previousGpsPoint,
        currentPoint
      );

      const invalidElapsed = elapsedSeconds <= 0;
      const longGap = elapsedSeconds > MAX_GAP_SECONDS;
      const tooLittleMovement = gpsMovementMeters < MIN_MOVEMENT_METERS;
      const tooMuchMovement = gpsMovementMeters > MAX_MOVEMENT_METERS;

      if (invalidElapsed) nonPositiveElapsedCount += 1;
      if (longGap) longGapCount += 1;
      if (tooLittleMovement) tooLittleMovementCount += 1;
      if (tooMuchMovement) tooMuchMovementCount += 1;

      if (
        invalidElapsed ||
        longGap ||
        tooLittleMovement ||
        tooMuchMovement
      ) {
        skippedGapCount += 1;
        previousGpsPoint = currentPoint;
        previousMatchedPoint = null;
      }
    }

    const selectedCandidate = [...candidates].sort(
      (a, b) =>
        scoreCandidate(
          a,
          previousMatchedPoint,
          gpsMovementMeters
        ) -
        scoreCandidate(
          b,
          previousMatchedPoint,
          gpsMovementMeters
        )
    )[0];

    const currentMatchedPoint: RoadGraphMatchedPoint = {
      timestamp: currentPoint.timestamp,
      latitude: currentPoint.latitude,
      longitude: currentPoint.longitude,
      candidate: selectedCandidate,
    };

    if (previousMatchedPoint && previousGpsPoint) {
      const previousCandidate = previousMatchedPoint.candidate;

      if (previousCandidate.osmWayId === selectedCandidate.osmWayId) {
        const roadDistance =
          Math.abs(
            selectedCandidate.fraction - previousCandidate.fraction
          ) * selectedCandidate.wayLengthMeters;

        totalKnownRoadDistanceMeters += roadDistance;
        sameWayTransitionCount += 1;

        transitions.push({
          fromWayId: previousCandidate.osmWayId,
          toWayId: selectedCandidate.osmWayId,
          elapsedSeconds,
          gpsMovementMeters,
          sameWayDistanceMeters: roadDistance,
          snappedGapMeters: calculateDistanceMeters(
            {
              latitude: previousCandidate.snappedLatitude,
              longitude: previousCandidate.snappedLongitude,
            },
            {
              latitude: selectedCandidate.snappedLatitude,
              longitude: selectedCandidate.snappedLongitude,
            }
          ),
          countedInDistance: true,
        });
      } else {
        unresolvedTransitionCount += 1;

        transitions.push({
          fromWayId: previousCandidate.osmWayId,
          toWayId: selectedCandidate.osmWayId,
          elapsedSeconds,
          gpsMovementMeters,
          sameWayDistanceMeters: null,
          snappedGapMeters: calculateDistanceMeters(
            {
              latitude: previousCandidate.snappedLatitude,
              longitude: previousCandidate.snappedLongitude,
            },
            {
              latitude: selectedCandidate.snappedLatitude,
              longitude: selectedCandidate.snappedLongitude,
            }
          ),
          countedInDistance: false,
        });
      }
    }

    matchedPoints.push(currentMatchedPoint);
    previousGpsPoint = currentPoint;
    previousMatchedPoint = currentMatchedPoint;
  }

  return {
    matchedPoints,
    transitions,
    totalKnownRoadDistanceMeters,
    sameWayTransitionCount,
    unresolvedTransitionCount,
    skippedGapCount,
    unmatchedPointCount,
    skippedGapReasons,
    noRoadCandidateCount,
    nonPositiveElapsedCount,
    longGapCount,
    tooLittleMovementCount,
    tooMuchMovementCount,
  };
}
