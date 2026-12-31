import { pgPool } from "../db/pg";
import { matchGpsRouteWithRoadGraph } from "../services/roadGraphMatchingService";
import type { RoadMatchPoint } from "../services/roadMatchingService";

const SESSION_ID = "session_1798451625733";

function calculateDistanceForTest(
  first: { latitude: number; longitude: number },
  second: { latitude: number; longitude: number }
): number {
  const toRad = (value: number) => (value * Math.PI) / 180;
  const earthRadius = 6_371_000;

  const lat1 = toRad(first.latitude);
  const lat2 = toRad(second.latitude);
  const deltaLat = toRad(second.latitude - first.latitude);
  const deltaLon = toRad(second.longitude - first.longitude);

  const a =
    Math.sin(deltaLat / 2) ** 2 +
    Math.cos(lat1) *
      Math.cos(lat2) *
      Math.sin(deltaLon / 2) ** 2;

  return (
    2 *
    earthRadius *
    Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
  );
}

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
      SELECT
        latitude,
        longitude,
        accuracy_meters,
        recorded_at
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

    console.log("\n--- GPS VERİSİ ---");
    console.log("Oturum:", SESSION_ID);
    console.log("Toplam GPS noktası:", points.length);

    const match = await matchGpsRouteWithRoadGraph(points, client);

    console.log("\n--- EŞLEŞTİRME ÖZETİ ---");
    console.table({
      gpsNoktası: points.length,
      eşleşenNokta: match.matchedPoints.length,
      eşleşmeyenNokta: match.unmatchedPointCount,
      aynıYolGeçişi: match.sameWayTransitionCount,
      çözülemeyenYolGeçişi: match.unresolvedTransitionCount,
      atlananAralık: match.skippedGapCount,

      yolAdayıBulunamayan: match.noRoadCandidateCount,
      geçersizZamanAralığı: match.nonPositiveElapsedCount,
      "30SaniyedenUzunAralık": match.longGapCount,
      "1_5MetredenAzHareket": match.tooLittleMovementCount,
      "50MetredenFazlaHareket": match.tooMuchMovementCount,

      bilinenYolMesafesiMetre: Number(
        match.totalKnownRoadDistanceMeters.toFixed(2)
      ),
    });

    console.log("\n--- SEÇİLEN YOLLAR ---");
    console.table(
      match.matchedPoints.map((point, index) => ({
        sıra: index + 1,
        saat: point.timestamp.slice(11, 19),
        osmWayId: point.candidate.osmWayId,
        yolTürü: point.candidate.highway,
        yolaUzaklık: Number(point.candidate.distanceMeters.toFixed(2)),
        yolÜzerindekiKonum: Number(
          point.candidate.fraction.toFixed(4)
        ),
      }))
    );

    console.log("\n--- YOL GEÇİŞLERİ ---");
    console.table(
      match.transitions.map((transition) => ({
        başlangıçYolu: transition.fromWayId,
        bitişYolu: transition.toWayId,
        süreSn: Number(transition.elapsedSeconds.toFixed(1)),
        gpsHareketiM: Number(
          transition.gpsMovementMeters.toFixed(2)
        ),
        yolaYansıtılanAralıkM: Number(
          transition.snappedGapMeters.toFixed(2)
        ),
        bilinenYolMesafesiM:
          transition.sameWayDistanceMeters === null
            ? "-"
            : Number(transition.sameWayDistanceMeters.toFixed(2)),
        mesafeyeKatıldı: transition.countedInDistance,
      }))
    );

    const diagnostics: {
      gpsMovement: number;
      roadMovement: number;
      signedRoadMovement: number;
      elapsed: number;
      nearRoadEndpoint: boolean;
    }[] = [];

    for (let i = 1; i < match.matchedPoints.length; i++) {
      const previous = match.matchedPoints[i - 1];
      const current = match.matchedPoints[i];

      if (
        previous.candidate.osmWayId !==
        current.candidate.osmWayId
      ) {
        continue;
      }

      const elapsed =
        (Date.parse(current.timestamp) -
          Date.parse(previous.timestamp)) / 1000;

      const gpsMovement = calculateDistanceForTest(
        previous,
        current
      );

      const signedRoadMovement =
        (current.candidate.fraction -
          previous.candidate.fraction) *
        current.candidate.wayLengthMeters;

      if (elapsed <= 0 || elapsed > 30 || gpsMovement > 50) {
        continue;
      }

      diagnostics.push({
        gpsMovement,
        roadMovement: Math.abs(signedRoadMovement),
        signedRoadMovement,
        elapsed,
        nearRoadEndpoint:
          current.candidate.fraction < 0.02 ||
          current.candidate.fraction > 0.98,
      });
    }

    console.log("\n--- KÜÇÜK HAREKET / YOL İLERLEMESİ ---");

    console.table({
      aynıYoldakiAralık: diagnostics.length,
      gpsHareketi15mAltı: diagnostics.filter(
        (x) => x.gpsMovement < 1.5
      ).length,
      yolİlerlemesi15mAltı: diagnostics.filter(
        (x) => x.roadMovement < 1.5
      ).length,
      gps15mAltıYol15mÜstü: diagnostics.filter(
        (x) => x.gpsMovement < 1.5 && x.roadMovement >= 1.5
      ).length,
      gps15mÜstüYol15mAltı: diagnostics.filter(
        (x) => x.gpsMovement >= 1.5 && x.roadMovement < 1.5
      ).length,
      tersYönlüİlerleme: diagnostics.filter(
        (x) => x.signedRoadMovement < -0.5
      ).length,
      yolUcuYakınındakiNoktalar: diagnostics.filter(
        (x) => x.nearRoadEndpoint
      ).length,
      toplamMutlakYolİlerlemesi: Number(
        diagnostics.reduce(
          (sum, x) => sum + x.roadMovement,
          0
        ).toFixed(2)
      ),
      toplamİmzalıYolİlerlemesi: Number(
        diagnostics.reduce(
          (sum, x) => sum + x.signedRoadMovement,
          0
        ).toFixed(2)
      ),
    });

    console.log("\n--- AYRINTILI KÜÇÜK HAREKETLER ---");
    console.table(
      diagnostics.map((x) => ({
        gpsHareketi: Number(x.gpsMovement.toFixed(2)),
        yolHareketi: Number(x.roadMovement.toFixed(2)),
        yönlüHareket: Number(x.signedRoadMovement.toFixed(2)),
        süre: Number(x.elapsed.toFixed(1)),
        yolUcunaYakın: x.nearRoadEndpoint,
      }))
    );
        // Kesintisiz yol bölümlerini oluştur.
    const routeGroups: Array<
      Array<(typeof match.matchedPoints)[number]>
    > = [];

    if (match.matchedPoints.length > 0) {
      let currentGroup = [match.matchedPoints[0]];

      for (let i = 1; i < match.matchedPoints.length; i++) {
        const previous = match.matchedPoints[i - 1];
        const current = match.matchedPoints[i];

        const elapsed =
          (Date.parse(current.timestamp) -
            Date.parse(previous.timestamp)) / 1000;

        const gpsMovement = calculateDistanceForTest(
          previous,
          current
        );

        const shouldSplit =
          previous.candidate.osmWayId !==
            current.candidate.osmWayId ||
          elapsed < 0 ||
          elapsed > 30 ||
          gpsMovement > 50;

        if (shouldSplit) {
          routeGroups.push(currentGroup);
          currentGroup = [current];
        } else {
          currentGroup.push(current);
        }
      }

      routeGroups.push(currentGroup);
    }

    const groupStats = routeGroups.map((group, index) => {
      const first = group[0];
      const last = group[group.length - 1];

      let gpsPathMeters = 0;
      let absoluteRoadMovementMeters = 0;

      for (let i = 1; i < group.length; i++) {
        const previous = group[i - 1];
        const current = group[i];

        gpsPathMeters += calculateDistanceForTest(
          previous,
          current
        );

        absoluteRoadMovementMeters += Math.abs(
          (current.candidate.fraction -
            previous.candidate.fraction) *
            current.candidate.wayLengthMeters
        );
      }

      const straightLineMeters = calculateDistanceForTest(
        first,
        last
      );

      const signedRoadMovementMeters =
        (last.candidate.fraction -
          first.candidate.fraction) *
        first.candidate.wayLengthMeters;

      const durationSeconds =
        (Date.parse(last.timestamp) -
          Date.parse(first.timestamp)) / 1000;

      const averageRoadDistance =
        group.reduce(
          (sum, point) => sum + point.candidate.distanceMeters,
          0
        ) / group.length;

      return {
        grup: index + 1,
        yol: first.candidate.osmWayId,
        yolTürü: first.candidate.highway,
        nokta: group.length,
        başlangıç: first.timestamp.slice(11, 19),
        bitiş: last.timestamp.slice(11, 19),
        süreSn: Number(durationSeconds.toFixed(1)),
        gpsToplamHareket: Number(gpsPathMeters.toFixed(2)),
        gpsKuşUçuşu: Number(straightLineMeters.toFixed(2)),
        yolNetİlerleme: Number(
          Math.abs(signedRoadMovementMeters).toFixed(2)
        ),
        yolMutlakİlerleme: Number(
          absoluteRoadMovementMeters.toFixed(2)
        ),
        ortalamaYolUzaklığı: Number(
          averageRoadDistance.toFixed(2)
        ),
      };
    });

    console.log("\n--- KESİNTİSİZ YOL GRUPLARI ---");
    console.table({
      toplamGrup: groupStats.length,
      birdenFazlaNoktalıGrup: groupStats.filter(
        (x) => x.nokta > 1
      ).length,
      tekNoktalıGrup: groupStats.filter(
        (x) => x.nokta === 1
      ).length,
    });

    console.log("\n--- GRUP MESAFE ANALİZİ ---");
    console.table(
      groupStats.filter((x) => x.nokta > 1)
    );
  }   
  finally {
    client.release();
    await pgPool.end();
  }
}

main().catch((error) => {
  console.error("Test başarısız:", error);
  process.exitCode = 1;
  
});
