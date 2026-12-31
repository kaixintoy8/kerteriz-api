import { fetchOsmRoads } from "../services/osmService";
import { saveOsmRoads } from "../services/osmRepository";
import { pgPool } from "../db/pg";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";

async function main() {
  const client = await pgPool.connect();

  try {
    const info = await client.query(`
      SELECT
        current_database() AS database_name,
        inet_server_addr()::text AS server_address,
        (SELECT COUNT(*) FROM osm_ways) AS existing_ways,
        (SELECT COUNT(*) FROM osm_way_nodes) AS existing_nodes
    `);

    console.log("--- DATABASE TARGET ---");
    console.table(info.rows);

    const readline = createInterface({ input: stdin, output: stdout });
    const answer = await readline.question(
      'Bu veritabanına küçük alanlı OSM aktarımı yapmak için IMPORT yaz: '
    );
    readline.close();

    if (answer.trim() !== "IMPORT") {
      console.log("Aktarım iptal edildi.");
      return;
    }

    const bounds = {
      south: 40.76,
      west: 29.93,
      north: 40.77,
      east: 29.95,
    };

    console.log("Overpass verisi indiriliyor...");

    const roads = await fetchOsmRoads(
      bounds.south,
      bounds.west,
      bounds.north,
      bounds.east
    );

    const totalNodes = roads.reduce(
      (sum, road) => sum + road.nodes.length,
      0
    );

    console.log("İndirilen yol:", roads.length);
    console.log("İndirilen düğüm:", totalNodes);

    const savedCount = await saveOsmRoads(roads);

    console.log("Kaydedilen yol:", savedCount);
    console.log("Aktarım tamamlandı.");
  } finally {
    client.release();
    await pgPool.end();
  }
}

main().catch(async (error) => {
  console.error("OSM aktarım hatası:", error);
  await pgPool.end();
  process.exitCode = 1;
});
