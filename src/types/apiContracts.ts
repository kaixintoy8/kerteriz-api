export interface ApiGpsPoint {
  id: string;
  sessionId: string;
  latitude: number;
  longitude: number;
  timestamp: string;
  accuracyMeters: number;
}

export interface MatchedRoadSegment {
  roadSegmentId: string;
  roadName?: string;
}

export interface AuthRequest {
  username: string;
  email?: string;
  password: string;
}

export interface AuthResponse {
  ok: true;
  userId: string;
  username: string;
  token: string;
}

export interface MatchPointsRequest {
  points: ApiGpsPoint[];
}

export interface MatchPointsResponse {
  matches: MatchedRoadSegment[];
}

export interface SyncSessionInput {
  id: string;
  title?: string;
  userId?: string;
  startedAt: string;
  endedAt?: string;
  status: "active" | "paused" | "finished" | "completed";
  distanceMeters: number;
  durationSeconds: number;
  synced: boolean;
}

export interface SyncSessionRequest {
  idempotencyKey: string;
  userId: string;
  session: SyncSessionInput;
  points?: ApiGpsPoint[];
  matchedRoads?: MatchedRoadSegment[];
}

export interface SyncSessionResponse {
  ok: true;
  idempotencyKey: string;
  sessionId: string;
  duplicate: boolean;
  acceptedRoadsCount: number;
}

export interface ApiErrorResponse {
  ok: false;
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}