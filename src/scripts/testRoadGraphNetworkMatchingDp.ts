import assert from "node:assert/strict";
import { findBestPreviousState } from "../services/roadGraphNetworkMatchingService";

const beta = 8;

const disconnectedWins = findBestPreviousState(
  [30, 0],
  [[0], [null]],
  0,
  0,
  beta
);
assert.deepEqual(disconnectedWins, { cost: 25, previousIndex: 1 });

const connectedWins = findBestPreviousState(
  [0, 0],
  [[1], [null]],
  0,
  8.92,
  beta
);
assert.equal(connectedWins.previousIndex, 0);
assert.equal(connectedWins.cost, 1);

const connectedBelowPenalty = findBestPreviousState(
  [24.5, 0],
  [[0], [null]],
  0,
  0,
  beta
);
assert.deepEqual(connectedBelowPenalty, { cost: 24.5, previousIndex: 0 });

const disconnectedBelowConnected = findBestPreviousState(
  [25.5, 0],
  [[0], [null]],
  0,
  0,
  beta
);
assert.deepEqual(disconnectedBelowConnected, { cost: 25, previousIndex: 1 });

console.log("Road graph DP transition regression tests passed.");
