export interface OsmRoad {
  osmWayId: number;
  roadName: string | null;
  highway: string;
  tags: Record<string, string>;
  nodes: number[];
  coordinates: Array<{
    latitude: number;
    longitude: number;
  }>;
}

interface OverpassWay {
  type: "way";
  id: number;
  nodes?: number[];
  tags?: Record<string, string>;
  geometry?: Array<{
    lat: number;
    lon: number;
  }>;
}

interface OverpassResponse {
  elements?: OverpassWay[];
}

const OVERPASS_URL = "https://overpass-api.de/api/interpreter";

export async function fetchOsmRoads(
  south: number,
  west: number,
  north: number,
  east: number
): Promise<OsmRoad[]> {
  if (
    ![south, west, north, east].every(Number.isFinite) ||
    south < -90 ||
    north > 90 ||
    west < -180 ||
    east > 180 ||
    south >= north ||
    west >= east
  ) {
    throw new Error("Geçersiz OSM arama alanı.");
  }

  const query = `
    [out:json][timeout:25];
    way["highway"](${south},${west},${north},${east});
    out body geom;
  `;

  const response = await fetch(OVERPASS_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      "User-Agent": "Kerteriz/0.1",
    },
    body: new URLSearchParams({ data: query }),
    signal: AbortSignal.timeout(30000),
  });

  if (!response.ok) {
    throw new Error(`Overpass API hatası: HTTP ${response.status}`);
  }

  const data = (await response.json()) as OverpassResponse;

  return (data.elements ?? [])
    .filter(
      (way) =>
        way.type === "way" &&
        Boolean(way.tags?.highway) &&
        Array.isArray(way.nodes) &&
        way.nodes.length >= 2 &&
        Array.isArray(way.geometry) &&
        way.geometry.length >= 2
    )
    .map((way) => ({
      osmWayId: way.id,
      roadName: way.tags?.name?.trim() || null,
      highway: way.tags?.highway ?? "unknown",
      tags: way.tags ?? {},
      nodes: way.nodes ?? [],
      coordinates: (way.geometry ?? []).map((point) => ({
        latitude: point.lat,
        longitude: point.lon,
      })),
    }));
}
