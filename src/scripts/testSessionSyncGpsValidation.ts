import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { filterValidGpsPoints } from "../routes/sessionSyncRoute";

const validPoint = {
  id: "point",
  latitude: 40.7,
  longitude: 29.9,
  timestamp: "2026-12-31T10:00:00.000Z",
};

const accepted = filterValidGpsPoints([
  { ...validPoint, id: "accuracy-zero", accuracyMeters: 0 },
  { ...validPoint, id: "accuracy-25", accuracyMeters: 25 },
]);
assert.deepEqual(
  accepted.map((point) => point.id),
  ["accuracy-zero", "accuracy-25"]
);

assert.deepEqual(
  filterValidGpsPoints([
    {
      ...validPoint,
      id: "minimum-coordinates",
      latitude: -90,
      longitude: -180,
      accuracyMeters: 5,
    },
    {
      ...validPoint,
      id: "maximum-coordinates",
      latitude: 90,
      longitude: 180,
      accuracyMeters: 5,
    },
  ]).map((point) => point.id),
  ["minimum-coordinates", "maximum-coordinates"]
);

const rejectedAccuracyValues: unknown[] = [
  null,
  undefined,
  -0.01,
  25.01,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  "5",
];
const rejectedAccuracyPoints = [
  ...rejectedAccuracyValues.map((accuracyMeters, index) => ({
    ...validPoint,
    id: `invalid-accuracy-${index}`,
    accuracyMeters,
  })),
  { ...validPoint, id: "missing-accuracy" },
];
assert.deepEqual(
  filterValidGpsPoints(rejectedAccuracyPoints),
  []
);

assert.deepEqual(
  filterValidGpsPoints([
    { ...validPoint, latitude: Number.NaN, accuracyMeters: 5 },
    { ...validPoint, latitude: -90.01, accuracyMeters: 5 },
    { ...validPoint, longitude: Number.POSITIVE_INFINITY, accuracyMeters: 5 },
    { ...validPoint, longitude: 180.01, accuracyMeters: 5 },
    { ...validPoint, timestamp: "not-a-timestamp", accuracyMeters: 5 },
    { ...validPoint, timestamp: null, accuracyMeters: 5 },
  ]),
  []
);

const routeSource = readFileSync("src/routes/sessionSyncRoute.ts", "utf8");
assert.match(routeSource, /const gpsPoints = filterValidGpsPoints\(/);
assert.match(routeSource, /for \(const point of gpsPoints\)/);
assert.match(routeSource, /matchGpsRoute\(\s*gpsPoints,\s*client\s*\)/);
assert.match(
  routeSource,
  /saveGpsFallbackSegments\(\s*client,\s*gpsPoints\s*\)/
);

const matcherSource = readFileSync(
  "src/services/roadMatchingService.ts",
  "utf8"
);
const fallbackSource = readFileSync(
  "src/services/gpsSegmentService.ts",
  "utf8"
);
assert.match(matcherSource, /elapsedSeconds > 30/);
assert.match(matcherSource, /movementMeters < 1\.5/);
assert.match(matcherSource, /movementMeters > 50/);
assert.match(fallbackSource, /MAX_POINT_GAP_SECONDS = 30/);
assert.match(fallbackSource, /edgeDistance < 0\.5 \|\| edgeDistance > 50/);

console.log("Session sync GPS validation regressions passed.");
