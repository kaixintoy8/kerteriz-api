import { pgPool } from "../db/pg";
import type { OsmRoad } from "./osmService";

export async function saveOsmRoads(roads: OsmRoad[]): Promise<number> {
  if (roads.length === 0) {
    return 0;
  }

  const client = await pgPool.connect();

  try {
    await client.query("BEGIN");

    let savedCount = 0;

    for (const road of roads) {
      if (road.coordinates.length < 2) {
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
          updated_at
        )
        VALUES (
          $1,
          $2,
          $3,
          ST_GeomFromText($4, 4326),
          NOW()
        )
        ON CONFLICT (osm_way_id)
        DO UPDATE SET
          road_name = EXCLUDED.road_name,
          highway = EXCLUDED.highway,
          geom = EXCLUDED.geom,
          updated_at = NOW()
        `,
        [road.osmWayId, road.roadName, road.highway, wkt]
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