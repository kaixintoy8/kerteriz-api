import { Router } from "express";
import type {
  ApiErrorResponse,
  ApiGpsPoint,
  MatchedRoadSegment,
  MatchPointsRequest,
  MatchPointsResponse,
} from "../types/apiContracts";

export const roadMatchRouter = Router();

interface NominatimAddress {
  road?: string;
  pedestrian?: string;
  footway?: string;
  path?: string;
  cycleway?: string;
  street?: string;
  residential?: string;
}

interface NominatimReverseResponse {
  address?: NominatimAddress;
}

const matchCache = new Map<string, MatchedRoadSegment | null>();
const MAX_POINTS_PER_REQUEST = 120;

function isValidGpsPoint(pt: unknown): pt is ApiGpsPoint {
  if (!pt || typeof pt !== "object") return false;
  const p = pt as Partial<ApiGpsPoint>;
  return (
    typeof p.latitude === "number" &&
    Number.isFinite(p.latitude) &&
    p.latitude >= -90 &&
    p.latitude <= 90 &&
    typeof p.longitude === "number" &&
    Number.isFinite(p.longitude) &&
    p.longitude >= -180 &&
    p.longitude <= 180 &&
    (p.accuracyMeters === undefined ||
      (typeof p.accuracyMeters === "number" && p.accuracyMeters > 0 && p.accuracyMeters <= 250))
  );
}

function buildCellKey(lat: number, lon: number): string {
  return `${lat.toFixed(4)}_${lon.toFixed(4)}`;
}

function normalizeRoadSegmentId(roadName: string): string {
  const slug = roadName
    .toLocaleLowerCase("tr-TR")
    .replace(/ğ/g, "g")
    .replace(/ü/g, "u")
    .replace(/ş/g, "s")
    .replace(/ı/g, "i")
    .replace(/ö/g, "o")
    .replace(/ç/g, "c")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");

  return `road_${slug || "unnamed"}`;
}

async function resolveRoadForPoint(point: ApiGpsPoint): Promise<MatchedRoadSegment | null> {
  const key = buildCellKey(point.latitude, point.longitude);
  if (matchCache.has(key)) {
    return matchCache.get(key) ?? null;
  }

  try {
    const url =
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2` +
      `&lat=${encodeURIComponent(point.latitude)}` +
      `&lon=${encodeURIComponent(point.longitude)}` +
      `&zoom=17&addressdetails=1`;

    const response = await fetch(url, {
      signal: AbortSignal.timeout(4000),
      headers: {
        Accept: "application/json",
        "User-Agent": "KerterizMapMatcher/0.1 (contact@kerteriz.local)",
      },
    });

    if (!response.ok) {
      matchCache.set(key, null);
      return null;
    }

    const data = (await response.json()) as NominatimReverseResponse;
    const addr = data.address;
    const rawName =
      addr?.road ??
      addr?.pedestrian ??
      addr?.footway ??
      addr?.path ??
      addr?.cycleway ??
      addr?.street ??
      addr?.residential;

    if (!rawName || !rawName.trim()) {
      matchCache.set(key, null);
      return null;
    }

    const cleanName = rawName.trim();
    const matched: MatchedRoadSegment = {
      roadSegmentId: normalizeRoadSegmentId(cleanName),
      roadName: cleanName,
    };

    matchCache.set(key, matched);
    return matched;
  } catch {
    matchCache.set(key, null);
    return null;
  }
}

roadMatchRouter.post("/api/roads/match-points", async (req, res) => {
  const body = req.body as Partial<MatchPointsRequest> | undefined;

  if (!body || !Array.isArray(body.points) || body.points.length === 0) {
    const err: ApiErrorResponse = {
      ok: false,
      error: {
        code: "INVALID_POINTS",
        message: "'points' en az bir geçerli GPS noktası içeren dizi olmalıdır.",
      },
    };
    res.status(400).json(err);
    return;
  }

  const validPoints = body.points.filter(isValidGpsPoint).slice(0, MAX_POINTS_PER_REQUEST);
  if (validPoints.length === 0) {
    const err: ApiErrorResponse = {
      ok: false,
      error: {
        code: "NO_VALID_GPS_POINTS",
        message: "Gönderilen GPS noktaları koordinat veya doğruluk kriterlerini karşılamıyor.",
      },
    };
    res.status(400).json(err);
    return;
  }

  const uniqueMatches = new Map<string, MatchedRoadSegment>();

  for (const pt of validPoints) {
    const matched = await resolveRoadForPoint(pt);
    if (matched && !uniqueMatches.has(matched.roadSegmentId)) {
      uniqueMatches.set(matched.roadSegmentId, matched);
    }
  }

  const response: MatchPointsResponse = {
    matches: Array.from(uniqueMatches.values()),
  };
  res.status(200).json(response);
});