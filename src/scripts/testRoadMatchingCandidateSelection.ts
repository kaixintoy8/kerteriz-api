import assert from "node:assert/strict";
import {
  selectRoadCandidate,
  type RoadMatchResult,
} from "../services/roadMatchingService";

function candidate(
  roadSubsegmentId: string,
  osmWayId: string,
  distanceMeters: number,
  bearing: number
): RoadMatchResult {
  return {
    roadSubsegmentId,
    osmWayId,
    segmentIndex: 0,
    roadName: null,
    distanceMeters,
    bearing,
  };
}

const parallelRoads = [
  candidate("perpendicular", "way-perpendicular", 1, 90),
  candidate("aligned", "way-aligned", 1.2, 0),
];
assert.equal(
  selectRoadCandidate(parallelRoads, 0, null)?.roadSubsegmentId,
  "aligned"
);

const previousRoad = candidate("previous", "way-a", 0, 0);
const continuityWins = [
  candidate("same-way", "way-a", 0, 50),
  candidate("aligned-other-way", "way-b", 0, 0),
];
assert.equal(
  selectRoadCandidate(continuityWins, 0, previousRoad)?.roadSubsegmentId,
  "same-way"
);

const directionWins = [
  candidate("same-way", "way-a", 0, 60),
  candidate("aligned-other-way", "way-b", 0, 0),
];
assert.equal(
  selectRoadCandidate(directionWins, 0, previousRoad)?.roadSubsegmentId,
  "aligned-other-way"
);

console.log("Road matching candidate selection tests passed.");
