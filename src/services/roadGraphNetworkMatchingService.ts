import type { PoolClient } from "pg";
import type { RoadMatchPoint } from "./roadMatchingService";
import { PARKING_AISLE_ACCESS_FILTER_SQL } from "./roadGraphAccessClassification";

const MAX_CANDIDATES = 8;
const MAX_SNAP_DISTANCE_METERS = 25;
const MAX_NETWORK_SEARCH_METERS = 250;
const DISCONNECTED_TRANSITION_PENALTY = 25;

export function findBestPreviousState(
  previousLayerCosts: readonly number[],
  distanceMatrix: ReadonlyArray<ReadonlyArray<number | null>>,
  currentIndex: number,
  gpsMovement: number,
  beta: number
): { cost: number; previousIndex: number } {
  let bestCost = Infinity;
  let bestPreviousIndex = -1;

  for (let previousIndex = 0; previousIndex < previousLayerCosts.length; previousIndex++) {
    if (!Number.isFinite(previousLayerCosts[previousIndex])) {
      continue;
    }

    const networkDistance = distanceMatrix[previousIndex][currentIndex];
    const transitionCost =
      networkDistance === null
        ? DISCONNECTED_TRANSITION_PENALTY
        : Math.abs(networkDistance - gpsMovement) / beta +
          networkDistance * 0.01;
    const candidateCost = previousLayerCosts[previousIndex] + transitionCost;

    if (candidateCost < bestCost) {
      bestCost = candidateCost;
      bestPreviousIndex = previousIndex;
    }
  }

  return { cost: bestCost, previousIndex: bestPreviousIndex };
}

interface GraphEdge {
  key: string;
  fromNode: string;
  toNode: string;
  length: number;
  accessClass: string;
  highway: string;
}

interface Candidate {
  edgeKey: string;
  osmWayId: string;
  fromNode: string;
  toNode: string;
  length: number;
  fraction: number;
  distance: number;
  accessClass: string;
  highway: string;
  serviceType: string | null;
  latitude: number;
  longitude: number;
}

interface Neighbor {
  node: string;
  length: number;
}

interface Graph {
  adjacency: Map<string, Neighbor[]>;
  edges: Map<string, GraphEdge>;
  buildId: string;
}

interface MatchedPoint {
  index: number;
  candidate: Candidate;
}

interface Transition {
  fromIndex: number;
  toIndex: number;
  gpsDistanceMeters: number;
  networkDistanceMeters: number | null;
  connected: boolean;
}

class MinHeap {
  private items: Array<{ node: string; distance: number }> = [];

  push(node: string, distance: number) {
    this.items.push({ node, distance });
    let index = this.items.length - 1;

    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (this.items[parent].distance <= distance) break;
      this.items[index] = this.items[parent];
      index = parent;
    }

    this.items[index] = { node, distance };
  }

  pop(): { node: string; distance: number } | undefined {
    if (this.items.length === 0) return undefined;

    const first = this.items[0];
    const last = this.items.pop()!;

    if (this.items.length > 0) {
      let index = 0;

      while (true) {
        const left = index * 2 + 1;
        const right = left + 1;

        if (left >= this.items.length) break;

        let child = left;
        if (
          right < this.items.length &&
          this.items[right].distance < this.items[left].distance
        ) {
          child = right;
        }

        if (this.items[child].distance >= last.distance) break;

        this.items[index] = this.items[child];
        index = child;
      }

      this.items[index] = last;
    }

    return first;
  }

  get size() {
    return this.items.length;
  }
}

function edgeKey(
  osmWayId: string,
  sequence: number,
  partNumber: number
) {
  return `${osmWayId}:${sequence}:${partNumber}`;
}

function gpsDistance(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number }
): number {
  const rad = (value: number) => (value * Math.PI) / 180;
  const lat1 = rad(a.latitude);
  const lat2 = rad(b.latitude);
  const dLat = rad(b.latitude - a.latitude);
  const dLon = rad(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;

  return 2 * 6371000 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

async function loadActiveGraph(client: PoolClient): Promise<Graph> {
  const result = await client.query<{
    build_id: string;
    osm_way_id: string;
    sequence: number;
    part_number: number;
    from_node_key: string;
    to_node_key: string;
    length_m: number;
    access_class: string;
    highway: string;
  }>(`
    SELECT
      e.build_id,
      e.osm_way_id,
      e.sequence,
      e.part_number,
      e.from_node_key,
      e.to_node_key,
      e.length_m,
      e.access_class,
      e.highway
    FROM road_graph_edges e
    INNER JOIN road_graph_builds b
      ON b.build_id = e.build_id
     AND b.status = 'active'
    WHERE e.access_class NOT IN ('blocked', 'ambiguous')
      AND ${PARKING_AISLE_ACCESS_FILTER_SQL}
    ORDER BY e.osm_way_id, e.sequence, e.part_number
  `);

  if (result.rows.length === 0) {
    throw new Error("Aktif yol grafÄ±nda kullanÄ±labilir kenar bulunamadÄ±.");
  }

  const adjacency = new Map<string, Neighbor[]>();
  const edges = new Map<string, GraphEdge>();

  for (const row of result.rows) {
    const key = edgeKey(
      row.osm_way_id,
      row.sequence,
      row.part_number
    );

    const edge: GraphEdge = {
      key,
      fromNode: row.from_node_key,
      toNode: row.to_node_key,
      length: Number(row.length_m),
      accessClass: row.access_class,
      highway: row.highway,
    };

    edges.set(key, edge);

    if (!adjacency.has(edge.fromNode)) adjacency.set(edge.fromNode, []);
    if (!adjacency.has(edge.toNode)) adjacency.set(edge.toNode, []);

    adjacency.get(edge.fromNode)!.push({
      node: edge.toNode,
      length: edge.length,
    });

    adjacency.get(edge.toNode)!.push({
      node: edge.fromNode,
      length: edge.length,
    });
  }

  return {
    adjacency,
    edges,
    buildId: String(result.rows[0].build_id),
  };
}

async function findCandidates(
  client: PoolClient,
  point: RoadMatchPoint
): Promise<Candidate[]> {
  const radius = Math.min(
    MAX_SNAP_DISTANCE_METERS,
    Math.max(15, point.accuracyMeters * 3)
  );

  const latitudeDelta = radius / 110540;
  const longitudeDelta =
    radius / (111320 * Math.cos((point.latitude * Math.PI) / 180));

  const result = await client.query<{
    osm_way_id: string;
    sequence: number;
    part_number: number;
    from_node_key: string;
    to_node_key: string;
    length_m: number;
    access_class: string;
    highway: string;
    service_type: string | null;
    fraction: number;
    distance_m: number;
    snapped_latitude: number;
    snapped_longitude: number;
  }>(
    `
    WITH gps AS (
      SELECT ST_SetSRID(ST_MakePoint($1, $2), 4326) AS geom
    )
    SELECT *
    FROM (
      SELECT DISTINCT ON (e.osm_way_id)
        e.osm_way_id,
        e.sequence,
        e.part_number,
        e.from_node_key,
        e.to_node_key,
        e.length_m,
        e.access_class,
        e.highway,
        e.tags->>'service' AS service_type,
        ST_LineLocatePoint(
          e.geom,
          ST_ClosestPoint(e.geom, gps.geom)
        ) AS fraction,
        ST_Distance(
          e.geom::geography,
          gps.geom::geography
        ) AS distance_m,
        ST_Y(ST_ClosestPoint(e.geom, gps.geom)) AS snapped_latitude,
        ST_X(ST_ClosestPoint(e.geom, gps.geom)) AS snapped_longitude
      FROM road_graph_edges e
      INNER JOIN road_graph_builds b
        ON b.build_id = e.build_id
       AND b.status = 'active'
      CROSS JOIN gps
      WHERE e.access_class NOT IN ('blocked', 'ambiguous')
        AND e.highway NOT IN ('trunk', 'trunk_link', 'motorway', 'motorway_link')
        AND ${PARKING_AISLE_ACCESS_FILTER_SQL}
        AND e.geom && ST_Expand(
          gps.geom,
          $4::double precision,
          $3::double precision
        )
        AND ST_DWithin(
          e.geom::geography,
          gps.geom::geography,
          $5
        )
      ORDER BY e.osm_way_id, distance_m ASC
    ) road_candidates
    ORDER BY distance_m ASC
    LIMIT $6
    `,
    [
      point.longitude,
      point.latitude,
      latitudeDelta,
      longitudeDelta,
      radius,
      MAX_CANDIDATES,
    ]
  );

  return result.rows.map((row) => ({
    edgeKey: edgeKey(
      row.osm_way_id,
      row.sequence,
      row.part_number
    ),
    osmWayId: String(row.osm_way_id),
    fromNode: row.from_node_key,
    toNode: row.to_node_key,
    length: Number(row.length_m),
    fraction: Number(row.fraction),
    distance: Number(row.distance_m),
    accessClass: row.access_class,
    highway: row.highway,
    serviceType: row.service_type,
    latitude: Number(row.snapped_latitude),
    longitude: Number(row.snapped_longitude),
  }));
}

function distancesFromCandidate(
  graph: Graph,
  from: Candidate,
  maxDistance: number
): Map<string, number> {
  const distances = new Map<string, number>();
  const heap = new MinHeap();

  const fraction = Math.max(0, Math.min(1, from.fraction));

  const startOptions = [
    {
      node: from.fromNode,
      cost: fraction * from.length,
    },
    {
      node: from.toNode,
      cost: (1 - fraction) * from.length,
    },
  ];

  for (const option of startOptions) {
    if (
      option.cost <= maxDistance &&
      option.cost < (distances.get(option.node) ?? Infinity)
    ) {
      distances.set(option.node, option.cost);
      heap.push(option.node, option.cost);
    }
  }

  while (heap.size > 0) {
    const current = heap.pop()!;

    if (current.distance !== distances.get(current.node)) continue;
    if (current.distance > maxDistance) break;

    for (const neighbor of graph.adjacency.get(current.node) ?? []) {
      const nextDistance = current.distance + neighbor.length;

      if (
        nextDistance <= maxDistance &&
        nextDistance < (distances.get(neighbor.node) ?? Infinity)
      ) {
        distances.set(neighbor.node, nextDistance);
        heap.push(neighbor.node, nextDistance);
      }
    }
  }

  return distances;
}

function distanceToCandidate(
  from: Candidate,
  to: Candidate,
  distances: Map<string, number>,
  maxDistance: number
): number | null {
  if (from.edgeKey === to.edgeKey) {
    const directDistance =
      Math.abs(to.fraction - from.fraction) * from.length;

    return directDistance <= maxDistance ? directDistance : null;
  }

  const fraction = Math.max(0, Math.min(1, to.fraction));

  const targetOptions = [
    {
      node: to.fromNode,
      cost: fraction * to.length,
    },
    {
      node: to.toNode,
      cost: (1 - fraction) * to.length,
    },
  ];

  let best = Infinity;

  for (const option of targetOptions) {
    const distance = distances.get(option.node);
    if (distance === undefined) continue;

    best = Math.min(best, distance + option.cost);
  }

  return Number.isFinite(best) && best <= maxDistance ? best : null;
}
export async function matchGpsRouteWithRoadNetwork(
  points: RoadMatchPoint[],
  client: PoolClient
) {
  const graph = await loadActiveGraph(client);

  const matchedPoints: MatchedPoint[] = [];
  const transitions: Transition[] = [];
  const candidateSets: Candidate[][] = [];

  let unmatchedPointCount = 0;
  let unresolvedTransitionCount = 0;
  let connectedTransitionCount = 0;
  let totalNetworkDistanceMeters = 0;

  const MAX_POINT_GAP_SECONDS = 30;
  // Ã–nce bÃ¼tÃ¼n GPS noktalarÄ±nÄ±n yol adaylarÄ±nÄ± bul.
  for (const point of points) {
    const candidates = await findCandidates(client, point);
    candidateSets.push(candidates);

    if (candidates.length === 0) {
      unmatchedPointCount++;
    }
  }

  const emissionCost = (
    point: RoadMatchPoint,
    candidate: Candidate
  ): number => {
    const accuracy = Number.isFinite(point.accuracyMeters)
      ? Math.max(4, Math.min(25, point.accuracyMeters))
      : 10;

    const highwayPenalty: Record<string, number> = {
      footway: 0,
      pedestrian: 0,
      steps: 0,
      path: 0,
      cycleway: 1.5,
      living_street: 3,
      residential: 3,
      service: 5,
      unclassified: 5,
      tertiary: 8,
      tertiary_link: 10,
      secondary: 12,
      secondary_link: 14,
      primary: 16,
      primary_link: 18,
    };

    const isDriveway =
      candidate.highway === "service" && candidate.serviceType === "driveway";

    const roadPenalty = isDriveway
      ? 1.5
      : highwayPenalty[candidate.highway] ?? 6;

    const accessPenalty =
      candidate.accessClass === "uncertain"
        ? isDriveway ? 1 : 2.5
        : 0;

    return (
      0.5 * Math.pow(candidate.distance / accuracy, 2) +
      Math.log(accuracy) +
      roadPenalty +
      accessPenalty
    );
  };

  const matchedByIndex = new Map<number, Candidate>();
  const transitionByKey = new Map<string, Transition>();

  let runStart = -1;

  const processRun = (start: number, end: number) => {
    if (start < 0 || end < start) return;

    const runLength = end - start + 1;
    const costs: number[][] = [];
    const backPointers: number[][] = [];
    const distanceMatrices: Array<Array<Array<number | null>>> = [];

    costs.push(
      candidateSets[start].map((candidate) =>
        emissionCost(points[start], candidate)
      )
    );

    for (let index = start + 1; index <= end; index++) {
      const previousCandidates = candidateSets[index - 1];
      const currentCandidates = candidateSets[index];

      const gpsMovement = gpsDistance(
        points[index - 1],
        points[index]
      );

      const timeGap =
        (Date.parse(points[index].timestamp) -
          Date.parse(points[index - 1].timestamp)) / 1000;

      const maxSearch = Math.min(
        MAX_NETWORK_SEARCH_METERS,
        Math.max(50, gpsMovement * 4 + 30)
      );

      const beta = Math.max(
        8,
        gpsMovement * 0.35,
        (
          points[index - 1].accuracyMeters +
          points[index].accuracyMeters
        ) * 0.35
      );

      const matrix: Array<Array<number | null>> = [];

      // Her baÅŸlangÄ±Ã§ adayÄ± iÃ§in Dijkstra yalnÄ±zca bir kez Ã§alÄ±ÅŸÄ±r.
      for (const previousCandidate of previousCandidates) {
        const distances = distancesFromCandidate(
          graph,
          previousCandidate,
          maxSearch
        );

        const row = currentCandidates.map((candidate) =>
          distanceToCandidate(
            previousCandidate,
            candidate,
            distances,
            maxSearch
          )
        );

        matrix.push(row);
      }

      distanceMatrices.push(matrix);

      const currentCosts: number[] = [];
      const currentBackPointers: number[] = [];
      const previousLayerCosts = costs[costs.length - 1];

      for (let currentIndex = 0; currentIndex < currentCandidates.length; currentIndex++) {
        const { cost: bestCost, previousIndex: bestPreviousIndex } =
          findBestPreviousState(
            previousLayerCosts,
            matrix,
            currentIndex,
            gpsMovement,
            beta
          );

        currentCosts.push(
          Number.isFinite(bestCost)
            ? bestCost + emissionCost(points[index], currentCandidates[currentIndex])
            : Infinity
        );

        currentBackPointers.push(bestPreviousIndex);
      }

      costs.push(currentCosts);
      backPointers.push(currentBackPointers);
    }

    // Son noktadan geriye giderek en dÃ¼ÅŸÃ¼k toplam maliyetli yolu seÃ§.
    const selectedIndexes = new Array<number>(runLength);

    let bestFinalIndex = -1;
    for (let i = 0; i < costs[costs.length - 1].length; i++) {
      if (
        Number.isFinite(costs[costs.length - 1][i]) &&
        (
          bestFinalIndex < 0 ||
          costs[costs.length - 1][i] <
            costs[costs.length - 1][bestFinalIndex]
        )
      ) {
        bestFinalIndex = i;
      }
    }

    if (bestFinalIndex < 0) {
      throw new Error(`No reachable candidate in matching run ${start}-${end}.`);
    }

    selectedIndexes[runLength - 1] = bestFinalIndex;

    for (let layer = runLength - 2; layer >= 0; layer--) {
      const previousIndex = backPointers[layer][selectedIndexes[layer + 1]];
      if (previousIndex < 0) {
        throw new Error(`Missing backpointer in matching run ${start}-${end}.`);
      }
      selectedIndexes[layer] = previousIndex;
    }

    for (let layer = 0; layer < runLength; layer++) {
      const originalIndex = start + layer;
      const selectedCandidate =
        candidateSets[originalIndex][selectedIndexes[layer]];

      matchedByIndex.set(originalIndex, selectedCandidate);

      if (layer === 0) continue;

      const previousIndex = originalIndex - 1;
      const previousCandidate =
        candidateSets[previousIndex][selectedIndexes[layer - 1]];

      const networkDistance =
        distanceMatrices[layer - 1][
          selectedIndexes[layer - 1]
        ][selectedIndexes[layer]];

      const gpsMovement = gpsDistance(
        points[previousIndex],
        points[originalIndex]
      );

      const connected = networkDistance !== null;

      transitionByKey.set(`${previousIndex}:${originalIndex}`, {
        fromIndex: previousIndex,
        toIndex: originalIndex,
        gpsDistanceMeters: gpsMovement,
        networkDistanceMeters: networkDistance,
        connected,
      });
    }
  };

  // 30 saniyeyi aÅŸan boÅŸluklarda ve eÅŸleÅŸmeyen noktalarda yeni dizi baÅŸlat.
  for (let index = 0; index < points.length; index++) {
    if (candidateSets[index].length === 0) {
      processRun(runStart, index - 1);
      runStart = -1;
      continue;
    }

    if (runStart < 0) {
      runStart = index;
      continue;
    }

    const timeGap =
      (Date.parse(points[index].timestamp) -
        Date.parse(points[index - 1].timestamp)) / 1000;

    if (
      !Number.isFinite(timeGap) ||
      timeGap <= 0 ||
      timeGap > MAX_POINT_GAP_SECONDS
    ) {
      processRun(runStart, index - 1);
      runStart = index;
    }
  }

  processRun(runStart, points.length - 1);

  for (const [index, candidate] of matchedByIndex) {
    matchedPoints.push({ index, candidate });
  }

  matchedPoints.sort((a, b) => a.index - b.index);

  // AyrÄ± diziler arasÄ±ndaki geÃ§iÅŸleri baÄŸlantÄ±sÄ±z olarak raporla.
  for (let i = 1; i < matchedPoints.length; i++) {
    const previous = matchedPoints[i - 1];
    const current = matchedPoints[i];

    // Arada eÅŸleÅŸmeyen GPS noktasÄ± varsa bu iki noktayÄ± birbirine baÄŸlama.
    if (current.index !== previous.index + 1) {
      continue;
    }

    const key = `${previous.index}:${current.index}`;
    let transition = transitionByKey.get(key);

    if (!transition) {
      transition = {
        fromIndex: previous.index,
        toIndex: current.index,
        gpsDistanceMeters: gpsDistance(
          points[previous.index],
          points[current.index]
        ),
        networkDistanceMeters: null,
        connected: false,
      };
    }

    transitions.push(transition);

    if (transition.connected && transition.networkDistanceMeters !== null) {
      connectedTransitionCount++;
      totalNetworkDistanceMeters += transition.networkDistanceMeters;
    } else {
      unresolvedTransitionCount++;
    }
  }

  return {
    buildId: graph.buildId,
    graphNodeCount: graph.adjacency.size,
    graphEdgeCount: graph.edges.size,
    gpsPointCount: points.length,
    matchedPointCount: matchedPoints.length,
    unmatchedPointCount,
    connectedTransitionCount,
    unresolvedTransitionCount,
    totalNetworkDistanceMeters,
    matchedPoints,
    transitions,
  };
}








