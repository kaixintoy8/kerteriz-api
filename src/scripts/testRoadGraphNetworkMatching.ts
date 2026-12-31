import { pgPool } from "../db/pg";
import { matchGpsRouteWithRoadNetwork } from "../services/roadGraphNetworkMatchingService";
import { PARKING_AISLE_ACCESS_FILTER_SQL } from "../services/roadGraphAccessClassification";
import type { RoadMatchPoint } from "../services/roadMatchingService";

const SESSION_ID = "session_1798447896720";

async function main() {
  const client = await pgPool.connect();

  try {
    const result = await client.query<{
      latitude: number;
      longitude: number;
      accuracy_meters: number;
      recorded_at: string;
    }>(
      `
      SELECT latitude, longitude, accuracy_meters, recorded_at
      FROM gps_points
      WHERE session_id = $1
      ORDER BY recorded_at ASC
      `,
      [SESSION_ID]
    );

    const points: RoadMatchPoint[] = result.rows.map((row) => ({
      latitude: Number(row.latitude),
      longitude: Number(row.longitude),
      accuracyMeters: Number(row.accuracy_meters),
      timestamp: new Date(row.recorded_at).toISOString(),
    }));

    console.log("\n--- GPS TEST VERİSİ ---");
    console.log("Oturum:", SESSION_ID);
    console.log("GPS noktası:", points.length);

    const startedAt = Date.now();
    const match = await matchGpsRouteWithRoadNetwork(points, client);
    const elapsedMs = Date.now() - startedAt;

    console.log("\n--- YENİ AĞ EŞLEŞTİRME ÖZETİ ---");
    console.table({
      aktifBuild: match.buildId,
      grafDüğümü: match.graphNodeCount,
      grafKenar: match.graphEdgeCount,
      gpsNoktası: match.gpsPointCount,
      eşleşenNokta: match.matchedPointCount,
      eşleşmeyenNokta: match.unmatchedPointCount,
      bağlantılıGeçiş: match.connectedTransitionCount,
      çözülemeyenGeçiş: match.unresolvedTransitionCount,
      hesaplananAğMesafesiMetre: Number(
        match.totalNetworkDistanceMeters.toFixed(2)
      ),
      çalışmaSüresiMs: elapsedMs,
    });

    const matchedIndexes = new Set(
      match.matchedPoints.map((item) => item.index)
    );

    console.log("\n--- EŞLEŞMEYEN GPS NOKTALARI ---");
    console.table(
      points
        .map((point, index) => ({
          index,
          latitude: point.latitude,
          longitude: point.longitude,
          accuracy: point.accuracyMeters,
          timestamp: point.timestamp,
        }))
        .filter((point) => !matchedIndexes.has(point.index))
    );
    console.log("\n--- EŞLEŞMEYEN NOKTALARIN 40 METRE ÇEVRESİNDEKİ YOLLAR ---");

    for (const point of points
      .map((point, index) => ({ ...point, index }))
      .filter((point) => !matchedIndexes.has(point.index))) {
      const nearby = await client.query(`
        SELECT
          e.osm_way_id,
          e.highway,
          e.access_class,
          ROUND(
            ST_Distance(
              e.geom::geography,
              ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography
            )::numeric,
            2
          ) AS distance_m,
          e.from_node_key,
          e.to_node_key
        FROM road_graph_edges e
        INNER JOIN road_graph_builds b
          ON b.build_id = e.build_id
         AND b.status = 'active'
        WHERE e.access_class NOT IN ('blocked', 'ambiguous')
            AND e.highway NOT IN ('trunk', 'trunk_link', 'motorway', 'motorway_link')
            AND ${PARKING_AISLE_ACCESS_FILTER_SQL}
          AND e.geom && ST_Expand(
            ST_SetSRID(ST_MakePoint($1, $2), 4326),
            0.0005,
            0.0005
          )
          AND ST_DWithin(
            e.geom::geography,
            ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography,
            40
          )
        ORDER BY distance_m ASC
        LIMIT 3
      `, [point.longitude, point.latitude]);

      console.log(`GPS ${point.index}:`, {
        latitude: point.latitude,
        longitude: point.longitude,
        adaylar: nearby.rows,
      });
    }
    const diagnosticRows = match.transitions.map((transition) => {
      const first = points[transition.fromIndex];
      const second = points[transition.toIndex];
      const elapsedSeconds =
        (new Date(second.timestamp).getTime() -
          new Date(first.timestamp).getTime()) / 1000;

      const network = transition.networkDistanceMeters;
      const gps = transition.gpsDistanceMeters;

      return {
        from: transition.fromIndex,
        to: transition.toIndex,
        elapsedSeconds,
        gps,
        network,
        difference: network === null ? null : network - gps,
        ratio: gps > 0.5 && network !== null ? network / gps : null,
      };
    });

    const sumGpsDistance = diagnosticRows.reduce(
      (sum, row) => sum + row.gps, 0
    );

    const sumNetworkDistance = diagnosticRows.reduce(
      (sum, row) => sum + (row.network ?? 0), 0
    );

    const smallMovementRows = diagnosticRows.filter(
      (row) => row.gps < 1.5
    );

    const longGapRows = diagnosticRows.filter(
      (row) => row.elapsedSeconds > 30
    );

    const largeMovementRows = diagnosticRows.filter(
      (row) => row.gps > 50
    );

    const suspiciousRows = diagnosticRows.filter(
      (row) =>
        row.elapsedSeconds > 30 ||
        row.gps > 50 ||
        row.difference !== null && Math.abs(row.difference) > 15 ||
        (row.ratio !== null && row.ratio > 2)
    );

    const accuracyValues = points
      .map((point) => point.accuracyMeters)
      .filter((value) => Number.isFinite(value))
      .sort((a, b) => a - b);

    const percentile = (values: number[], p: number) =>
      values[Math.min(
        Math.floor(values.length * p),
        values.length - 1
      )] ?? 0;

    console.log("\n--- GPS KONUM DOĞRULUĞU ---");
    console.table({
      noktaSayısı: accuracyValues.length,
      minimumDoğrulukMetre: Number((accuracyValues[0] ?? 0).toFixed(2)),
      ortancaDoğrulukMetre: Number(percentile(accuracyValues, 0.5).toFixed(2)),
      p90DoğrulukMetre: Number(percentile(accuracyValues, 0.9).toFixed(2)),
      maksimumDoğrulukMetre: Number((accuracyValues.at(-1) ?? 0).toFixed(2)),
      doğruluk10mÜzeri: accuracyValues.filter((value) => value > 10).length,
      doğruluk20mÜzeri: accuracyValues.filter((value) => value > 20).length,
    });

    console.log("\n--- ŞÜPHELİ GEÇİŞLERİN GPS DOĞRULUĞU ---");
    console.table(
      suspiciousRows.map((row) => ({
        başlangıç: row.from,
        bitiş: row.to,
        süreSaniye: Number(row.elapsedSeconds.toFixed(1)),
        gpsMetre: Number(row.gps.toFixed(2)),
        ağMetre: (row.network === null ? "-" : (row.network === null ? "-" : (row.network === null ? "-" : Number(row.network.toFixed(2))))),
        başlangıçDoğruluk: points[row.from].accuracyMeters,
        bitişDoğruluk: points[row.to].accuracyMeters,
      }))
    );
    console.log("\n--- 30 SANİYEYİ AŞAN GPS BOŞLUKLARI ---");
    console.table(
      diagnosticRows
        .filter((row) => row.elapsedSeconds > 30)
        .map((row) => {
          const fromPoint = points[row.from];
          const toPoint = points[row.to];
          const fromMatch = match.matchedPoints.find(
            (item) => item.index === row.from
          )?.candidate;
          const toMatch = match.matchedPoints.find(
            (item) => item.index === row.to
          )?.candidate;

          return {
            başlangıç: row.from,
            bitiş: row.to,
            başlangıçZamanı: fromPoint.timestamp,
            bitişZamanı: toPoint.timestamp,
            süreSaniye: Number(row.elapsedSeconds.toFixed(1)),
            gpsMetre: Number(row.gps.toFixed(2)),
            ağMetre: (row.network === null ? "-" : (row.network === null ? "-" : (row.network === null ? "-" : Number(row.network.toFixed(2))))),
            başlangıçDoğruluk: Number(fromPoint.accuracyMeters.toFixed(2)),
            bitişDoğruluk: Number(toPoint.accuracyMeters.toFixed(2)),
            başlangıçYol: fromMatch?.osmWayId,
            bitişYol: toMatch?.osmWayId,
            başlangıçKesir: fromMatch?.fraction,
            bitişKesir: toMatch?.fraction,
            başlangıçKenar: fromMatch?.edgeKey,
            bitişKenar: toMatch?.edgeKey,
            başlangıçDüğümleri: fromMatch ? `${fromMatch.fromNode} -> ${fromMatch.toNode}` : null,
            bitişDüğümleri: toMatch ? `${toMatch.fromNode} -> ${toMatch.toNode}` : null,
            başlangıçYolKoordinatı: fromMatch ? `${fromMatch.latitude}, ${fromMatch.longitude}` : null,
            bitişYolKoordinatı: toMatch ? `${toMatch.latitude}, ${toMatch.longitude}` : null,
            başlangıçKoordinat: `${fromPoint.latitude}, ${fromPoint.longitude}`,
            bitişKoordinat: `${toPoint.latitude}, ${toPoint.longitude}`,
          };
        })
    );
    const candidateDistances = match.matchedPoints.map(
      (item) => item.candidate.distance
    );

    console.log("\n--- MESAFE VE GPS KALİTE ANALİZİ ---");
    console.table({
      GPSNoktalarıArasıToplamMesafe: Number(sumGpsDistance.toFixed(2)),
      AğMesafesiToplamı: Number(sumNetworkDistance.toFixed(2)),
      KüçükHareketAralığı: smallMovementRows.length,
      UzunZamanAralığı: longGapRows.length,
      ElliMetreÜzeriGPSHareketi: largeMovementRows.length,
      ŞüpheliGeçiş: suspiciousRows.length,
      OrtalamaYolaUzaklık: Number(
        (candidateDistances.reduce((a, b) => a + b, 0) /
          Math.max(candidateDistances.length, 1)).toFixed(2)
      ),
      MaksimumYolaUzaklık: Number(
        Math.max(...candidateDistances).toFixed(2)
      ),
    });

    console.log("\n--- İNCELENMESİ GEREKEN GEÇİŞLER ---");
    console.table(
      suspiciousRows.map((row) => ({
        başlangıç: row.from,
        bitiş: row.to,
        süreSaniye: Number(row.elapsedSeconds.toFixed(1)),
        gpsMetre: Number(row.gps.toFixed(2)),
        ağMetre: (row.network === null ? "-" : (row.network === null ? "-" : (row.network === null ? "-" : Number(row.network.toFixed(2))))),
        farkMetre: row.difference === null ? null : Number(row.difference.toFixed(2)),
        oran: row.ratio === null ? "-" : Number(row.ratio.toFixed(2)),
      }))
    );
    console.log("\n--- GEÇİŞ DETAYLARI ---");
    console.log(JSON.stringify(
      match.transitions.map((transition) => {
        const fromMatch = match.matchedPoints.find(
          (item) => item.index === transition.fromIndex
        )?.candidate;
        const toMatch = match.matchedPoints.find(
          (item) => item.index === transition.toIndex
        )?.candidate;
        return {
          from: transition.fromIndex,
          to: transition.toIndex,
          gpsMeters: Number(transition.gpsDistanceMeters.toFixed(2)),
          networkMeters: transition.networkDistanceMeters,
          connected: transition.connected,
          fromWay: fromMatch?.osmWayId,
          toWay: toMatch?.osmWayId,
          fromEdge: fromMatch?.edgeKey,
          toEdge: toMatch?.edgeKey
        };
      }),
      null,
      2
    ));
    console.log("\n--- GPS NOKTALARININ ALTERNATİF YOL ADAYLARI ---");

    const diagnosticIndexes = [6, 7, 8, 9, 12, 13, 14, 15, 16, 30, 31, 35, 36, 37, 38, 41, 42];

    for (const pointIndex of diagnosticIndexes) {
      const point = points[pointIndex];
      if (!point) continue;

      const radius = Math.min(
        25,
        Math.max(15, point.accuracyMeters * 3)
      );

      const latitudeDelta = radius / 110540;
      const longitudeDelta =
        radius / (111320 * Math.cos((point.latitude * Math.PI) / 180));

      const candidates = await client.query(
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
            ST_Y(ST_ClosestPoint(e.geom, gps.geom)) AS snapped_latitude,
            ST_X(ST_ClosestPoint(e.geom, gps.geom)) AS snapped_longitude,
            e.highway,
            e.access_class,
            ST_Distance(
              e.geom::geography,
              gps.geom::geography
            ) AS distance_m,
            ST_LineLocatePoint(
              e.geom,
              ST_ClosestPoint(e.geom, gps.geom)
            ) AS fraction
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
        ) candidates
        ORDER BY distance_m ASC
        LIMIT 8
        `,
        [
          point.longitude,
          point.latitude,
          latitudeDelta,
          longitudeDelta,
          radius,
        ]
      );

      console.log(`\nGPS ${pointIndex}:`, {
        latitude: point.latitude,
        longitude: point.longitude,
        accuracy: point.accuracyMeters,
        seçilenYol: match.matchedPoints.find(
          (item) => item.index === pointIndex
        )?.candidate.osmWayId,
      });

      console.table(
        candidates.rows.map((row: any) => ({
          osmYol: row.osm_way_id,
          seçildi: match.matchedPoints.find(
            (item) => item.index === pointIndex
          )?.candidate.osmWayId === String(row.osm_way_id),
          yolTürü: row.highway,
          erişim: row.access_class,
          uzaklıkMetre: Number(Number(row.distance_m).toFixed(2)),
          kenarUzunluğu: Number(Number(row.length_m).toFixed(2)),
          yolaOturanEnlem: Number(row.snapped_latitude),
          yolaOturanBoylam: Number(row.snapped_longitude),
          kesir: Number(Number(row.fraction).toFixed(3)),
          başlangıçDüğümü: row.from_node_key,
          bitişDüğümü: row.to_node_key,
        }))
      );
    }
    console.log("\n--- SEÇİLEN YOL ADAYLARI ---");
    console.table(
      match.matchedPoints.map(({ index, candidate }) => ({
        gpsNoktası: index,
        osmYol: candidate.osmWayId,
        yolTürü: candidate.highway,
        erişim: candidate.accessClass,
        yolaUzaklık: Number(candidate.distance.toFixed(2)),
        yolİçindekiKonum: Number(candidate.fraction.toFixed(3)),
        kenarAnahtarı: candidate.edgeKey,
        başlangıçDüğümü: candidate.fromNode,
        bitişDüğümü: candidate.toNode,
        yolaOturanEnlem: candidate.latitude,
        yolaOturanBoylam: candidate.longitude,
      }))
    );
  } finally {
    client.release();
  }
}

main()
  .catch((error) => {
    console.error("\nYENİ AĞ TESTİ BAŞARISIZ:");
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pgPool.end();
  });

























