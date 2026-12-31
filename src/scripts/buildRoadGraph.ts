
import { pgPool } from "../db/pg";
import { ROAD_ACCESS_CLASS_SQL } from "../services/roadGraphAccessClassification";

const MAX_EDGE_LENGTH_METERS = 20;
const METRIC_SRID = 32635;
const GEOMETRY_TOLERANCE_METERS = 0.01;

async function buildRoadGraph(): Promise<void> {
  const client = await pgPool.connect();

  let buildId: string | null = null;
  try {
    // Build kaydını oluştur.
    const buildResult = await client.query<{ build_id: string }>(`
      INSERT INTO public.road_graph_builds (status)
      VALUES ('building')
      RETURNING build_id
    `);

    buildId = buildResult.rows[0].build_id;

    console.log(`Graf oluşturma başladı. Build ID: ${buildId}`);

    await client.query("BEGIN");

    // 1. OSM yollarını sıralı düğüm çiftlerine ayır.
    // Metrik koordinat sisteminde 20 metrelik parçalara böl.
    await client.query(
      `
      CREATE TEMP TABLE road_graph_build_parts
      ON COMMIT DROP
      AS
      WITH ordered_nodes AS (
        SELECT
          n.osm_way_id,
          n.sequence,
          n.node_id AS source_node,
          LEAD(n.node_id) OVER (
            PARTITION BY n.osm_way_id
            ORDER BY n.sequence
          ) AS target_node
        FROM public.osm_way_nodes n
      ),
      raw_edges AS (
        SELECT
          o.osm_way_id,
          o.sequence,
          o.source_node,
          o.target_node,
          w.highway,
          w.tags,
          ST_Transform(
            ST_MakeLine(
              ST_PointN(w.geom, o.sequence + 1),
              ST_PointN(w.geom, o.sequence + 2)
            ),
            $1::integer
          ) AS metric_geom
        FROM ordered_nodes o
        JOIN public.osm_ways w
          ON w.osm_way_id = o.osm_way_id
        WHERE o.target_node IS NOT NULL
      ),
      split_edges AS (
        SELECT
          r.*,
          GREATEST(
            1,
            CEIL(
              ST_Length(r.metric_geom) / $2
            )::integer
          ) AS part_count
        FROM raw_edges r
        WHERE ST_Length(r.metric_geom) > 0
      ),
      parts AS (
        SELECT
          s.*,
          p.part_number,
          ST_LineSubstring(
            s.metric_geom,
            (p.part_number - 1)::double precision / s.part_count,
            p.part_number::double precision / s.part_count
          ) AS part_geom
        FROM split_edges s
        CROSS JOIN LATERAL generate_series(
          1,
          s.part_count
        ) AS p(part_number)
      )
      SELECT
        osm_way_id,
        sequence,
        part_number,
        part_count,
        source_node,
        target_node,
        highway,
        tags,

        CASE
          WHEN part_number = 1
            THEN CONCAT('o:', source_node)
          ELSE CONCAT(
            'v:',
            osm_way_id,
            ':',
            sequence,
            ':',
            part_number - 1
          )
        END AS from_node_key,

        CASE
          WHEN part_number = part_count
            THEN CONCAT('o:', target_node)
          ELSE CONCAT(
            'v:',
            osm_way_id,
            ':',
            sequence,
            ':',
            part_number
          )
        END AS to_node_key,

        ST_Length(part_geom) AS length_m,

        ST_Transform(
          part_geom,
          4326
        )::geometry(LineString, 4326) AS geom

      FROM parts
      `,
      [METRIC_SRID, MAX_EDGE_LENGTH_METERS]
    );

    // 2. Graf düğümlerini oluştur.
    // Aynı OSM node_id değerine sahip yollar ortak düğüm kullanır.
    await client.query(
      `
      INSERT INTO public.road_graph_nodes (
        build_id,
        node_key,
        node_type,
        osm_node_id,
        osm_way_id,
        sequence,
        part_number,
        geom
      )
      SELECT DISTINCT ON (node_key)
        $1,
        node_key,
        node_type,
        osm_node_id,
        osm_way_id,
        sequence,
        part_number,
        geom
      FROM (
        SELECT
          from_node_key AS node_key,

          CASE
            WHEN part_number = 1 THEN 'osm'
            ELSE 'virtual'
          END AS node_type,

          CASE
            WHEN part_number = 1 THEN source_node
            ELSE NULL
          END AS osm_node_id,

          CASE
            WHEN part_number = 1 THEN NULL
            ELSE osm_way_id
          END AS osm_way_id,

          CASE
            WHEN part_number = 1 THEN NULL
            ELSE sequence
          END AS sequence,

          CASE
            WHEN part_number = 1 THEN NULL
            ELSE part_number - 1
          END AS part_number,

          ST_StartPoint(geom)::geometry(Point, 4326) AS geom

        FROM road_graph_build_parts

        UNION ALL

        SELECT
          to_node_key AS node_key,

          CASE
            WHEN part_number = part_count THEN 'osm'
            ELSE 'virtual'
          END AS node_type,

          CASE
            WHEN part_number = part_count THEN target_node
            ELSE NULL
          END AS osm_node_id,

          CASE
            WHEN part_number = part_count THEN NULL
            ELSE osm_way_id
          END AS osm_way_id,

          CASE
            WHEN part_number = part_count THEN NULL
            ELSE sequence
          END AS sequence,

          CASE
            WHEN part_number = part_count THEN NULL
            ELSE part_number
          END AS part_number,

          ST_EndPoint(geom)::geometry(Point, 4326) AS geom

        FROM road_graph_build_parts
      ) AS endpoints
      ORDER BY node_key
      `,
      [buildId]
    );

    // 3. Graf kenarlarını oluştur.
    await client.query(
      `
      INSERT INTO public.road_graph_edges (
        build_id,
        osm_way_id,
        sequence,
        part_number,
        from_node_key,
        to_node_key,
        length_m,
        highway,
        access_class,
        bridge,
        tunnel,
        layer,
        tags,
        geom
      )
      SELECT
        $1,
        osm_way_id,
        sequence,
        part_number,
        from_node_key,
        to_node_key,
        length_m,
        highway,

        ${ROAD_ACCESS_CLASS_SQL},

        tags->>'bridge',
        tags->>'tunnel',
        tags->>'layer',
        tags,
        geom

      FROM road_graph_build_parts
      `,
      [buildId]
    );

    // 4. Temel sayısal kontroller.
    const stats = await client.query<{
      source_way_count: string;
      node_count: string;
      edge_count: string;
      total_length_m: string;
      max_edge_length_m: string;
      invalid_length_count: string;
    }>(
      `
      SELECT
        COUNT(DISTINCT e.osm_way_id)::text
          AS source_way_count,

        (
          SELECT COUNT(*)::text
          FROM public.road_graph_nodes
          WHERE build_id = $1
        ) AS node_count,

        COUNT(*)::text AS edge_count,

        COALESCE(SUM(e.length_m), 0)::text
          AS total_length_m,

        COALESCE(MAX(e.length_m), 0)::text
          AS max_edge_length_m,

        COUNT(*) FILTER (
          WHERE
            e.length_m <= 0
            OR ST_IsEmpty(e.geom)
            OR NOT ST_IsValid(e.geom)
        )::text AS invalid_length_count

      FROM public.road_graph_edges e
      WHERE e.build_id = $1
      `,
      [buildId]
    );

    const result = stats.rows[0];

    // 5. Sanal düğümlerin tam olarak iki kenara bağlı olduğunu kontrol et.
    const virtualNodeCheck = await client.query<{
      invalid_virtual_nodes: string;
    }>(
      `
      WITH edge_endpoints AS (
        SELECT from_node_key AS node_key
        FROM public.road_graph_edges
        WHERE build_id = $1

        UNION ALL

        SELECT to_node_key AS node_key
        FROM public.road_graph_edges
        WHERE build_id = $1
      ),
      node_degrees AS (
        SELECT
          n.node_key,
          COUNT(e.node_key) AS degree
        FROM public.road_graph_nodes n
        LEFT JOIN edge_endpoints e
          ON e.node_key = n.node_key
        WHERE
          n.build_id = $1
          AND n.node_type = 'virtual'
        GROUP BY n.node_key
      )
      SELECT
        COUNT(*) FILTER (
          WHERE degree <> 2
        )::text AS invalid_virtual_nodes
      FROM node_degrees
      `,
      [buildId]
    );

    // 6. Kenar uçlarının düğüm koordinatlarıyla eşleşmesini kontrol et.
    const endpointCheck = await client.query<{
      inconsistent_endpoints: string;
    }>(
      `
      SELECT COUNT(*)::text AS inconsistent_endpoints
      FROM (
        SELECT
          ST_Distance(
            ST_Transform(ST_StartPoint(e.geom), $2::integer),
            ST_Transform(n.geom, $2::integer)
          ) AS distance_m
        FROM public.road_graph_edges e
        JOIN public.road_graph_nodes n
          ON n.build_id = e.build_id
         AND n.node_key = e.from_node_key
        WHERE e.build_id = $1

        UNION ALL

        SELECT
          ST_Distance(
            ST_Transform(ST_EndPoint(e.geom), $2::integer),
            ST_Transform(n.geom, $2::integer)
          ) AS distance_m
        FROM public.road_graph_edges e
        JOIN public.road_graph_nodes n
          ON n.build_id = e.build_id
         AND n.node_key = e.to_node_key
        WHERE e.build_id = $1
      ) AS endpoint_distances
      WHERE distance_m > $3
      `,
      [
        buildId,
        METRIC_SRID,
        GEOMETRY_TOLERANCE_METERS,
      ]
    );

    // 7. Kaynak yol sayısını kontrol et.
    const sourceCheck = await client.query<{
      source_way_count: string;
    }>(`
      SELECT COUNT(*)::text AS source_way_count
      FROM public.osm_ways
    `);

    const invalidVirtualNodes = Number(
      virtualNodeCheck.rows[0].invalid_virtual_nodes
    );

    const inconsistentEndpoints = Number(
      endpointCheck.rows[0].inconsistent_endpoints
    );

    const sourceWayCount = Number(
      result.source_way_count
    );

    const nodeCount = Number(result.node_count);
    const edgeCount = Number(result.edge_count);

    const maxEdgeLength = Number(
      result.max_edge_length_m
    );

    const invalidLengths = Number(
      result.invalid_length_count
    );

    const expectedSourceWays = Number(
      sourceCheck.rows[0].source_way_count
    );

    console.table({
      build_id: buildId,
      source_ways: sourceWayCount,
      expected_source_ways: expectedSourceWays,
      nodes: nodeCount,
      edges: edgeCount,
      max_edge_length_m: maxEdgeLength,
      invalid_lengths: invalidLengths,
      invalid_virtual_nodes: invalidVirtualNodes,
      inconsistent_endpoints: inconsistentEndpoints,
    });

    // 8. Herhangi bir kontrol başarısızsa işlemi iptal et.
    if (
      sourceWayCount !== expectedSourceWays ||
      nodeCount === 0 ||
      edgeCount === 0 ||
      maxEdgeLength > MAX_EDGE_LENGTH_METERS + 0.001 ||
      invalidLengths > 0 ||
      invalidVirtualNodes > 0 ||
      inconsistentEndpoints > 0
    ) {
      throw new Error(
        "Graf doğrulama kontrollerinden geçemedi."
      );
    }

    // 9. Build özetini kaydet.
    await client.query(
      `
      UPDATE public.road_graph_builds
      SET
        source_way_count = $2,
        node_count = $3,
        edge_count = $4,
        total_length_m = $5,
        status = 'validated',
        completed_at = NOW()
      WHERE build_id = $1
      `,
      [
        buildId,
        sourceWayCount,
        nodeCount,
        edgeCount,
        Number(result.total_length_m),
      ]
    );

    await client.query("COMMIT");

    console.log("\nGraf başarıyla oluşturuldu ve doğrulandı.");
    console.log(`Build ID: ${buildId}`);
    console.log("Durum: validated");
    console.log("Graf henüz aktif değil.");
  } catch (error) {
    await client.query("ROLLBACK");

    const message =
      error instanceof Error
        ? error.message
        : String(error);

    if (buildId !== null) {
      await client.query(
        `
        UPDATE public.road_graph_builds
        SET
          status = 'failed',
          error_message = $2,
          completed_at = NOW()
        WHERE build_id = $1
        `,
        [buildId, message.slice(0, 2000)]
      );
    }

    console.error("Graf oluşturulamadı:", message);
    throw error;
  } finally {
    client.release();
  }
}

buildRoadGraph()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pgPool.end();
  });
