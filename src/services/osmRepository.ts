import { pgPool } from "../db/pg";
import type { OsmRoad } from "./osmService";

export async function saveOsmRoads(roads: OsmRoad[]): Promise<number> {
  if (roads.length === 0) return 0;

  const client = await pgPool.connect();

  try {
    await client.query("BEGIN");

    let savedCount = 0;

    for (const road of roads) {
      if (
        road.coordinates.length < 2 ||
        road.nodes.length < 2 ||
        road.nodes.length !== road.coordinates.length
      ) {
        continue;
      }

      const coordinates = road.coordinates
        .map((point) => `${point.longitude} ${point.latitude}`)
        .join(", ");

      const wkt = `LINESTRING(${coordinates})`;

      await client.query(
        `
        INSERT INTO osm_ways (
          osm_way_id,
          road_name,
          highway,
          geom,
          tags,
          updated_at
        )
        VALUES (
          $1,
          $2,
          $3,
          ST_GeomFromText($4, 4326),
          $5::jsonb,
          NOW()
        )
        ON CONFLICT (osm_way_id)
        DO UPDATE SET
          road_name = EXCLUDED.road_name,
          highway = EXCLUDED.highway,
          geom = EXCLUDED.geom,
          tags = EXCLUDED.tags,
          updated_at = NOW()
        `,
        [
          road.osmWayId,
          road.roadName,
          road.highway,
          wkt,
          JSON.stringify(road.tags),
        ]
      );

      await client.query(
        `DELETE FROM osm_way_nodes WHERE osm_way_id = $1`,
        [road.osmWayId]
      );

      const nodeValues: unknown[] = [];
      const placeholders: string[] = [];

      road.nodes.forEach((nodeId, index) => {
        const offset = index * 3;

        placeholders.push(
          `($${offset + 1}, $${offset + 2}, $${offset + 3})`
        );

        nodeValues.push(road.osmWayId, index, nodeId);
      });

      await client.query(
        `
        INSERT INTO osm_way_nodes (
          osm_way_id,
          sequence,
          node_id
        )
        VALUES ${placeholders.join(", ")}
        `,
        nodeValues
      );

      savedCount++;
    }

    await client.query("COMMIT");
    return savedCount;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
