import fs from "fs";
import path from "path";
import type { MatchedRoadSegment, SyncSessionInput } from "../types/apiContracts";

export interface StoredSessionRecord {
  userId: string;
  session: SyncSessionInput;
  matchedRoads: MatchedRoadSegment[];
  syncedAt: string;
}

export interface StoredSyncEntry {
  idempotencyKey: string;
  userId: string;
  sessionId: string;
  acceptedRoadsCount: number;
  syncedAt: string;
}

export interface KerterizApiDatabase {
  processedKeys: Record<string, StoredSyncEntry>;
  sessionsByUser: Record<string, StoredSessionRecord[]>;
  roadCountsByUser: Record<
    string,
    Record<string, { roadSegmentId: string; roadName?: string; sessionCount: number }>
  >;
}

const DB_FILE_PATH = path.resolve(process.cwd(), "data", "kerteriz-db.json");

function createEmptyDb(): KerterizApiDatabase {
  return {
    processedKeys: {},
    sessionsByUser: {},
    roadCountsByUser: {},
  };
}

export function loadDatabase(): KerterizApiDatabase {
  try {
    if (!fs.existsSync(DB_FILE_PATH)) {
      const initial = createEmptyDb();
      saveDatabase(initial);
      return initial;
    }
    const raw = fs.readFileSync(DB_FILE_PATH, "utf8");
    const parsed = JSON.parse(raw) as Partial<KerterizApiDatabase>;
    return {
      processedKeys:
        parsed.processedKeys && typeof parsed.processedKeys === "object"
          ? parsed.processedKeys
          : {},
      sessionsByUser:
        parsed.sessionsByUser && typeof parsed.sessionsByUser === "object"
          ? parsed.sessionsByUser
          : {},
      roadCountsByUser:
        parsed.roadCountsByUser && typeof parsed.roadCountsByUser === "object"
          ? parsed.roadCountsByUser
          : {},
    };
  } catch {
    return createEmptyDb();
  }
}

export function saveDatabase(db: KerterizApiDatabase): void {
  const dir = path.dirname(DB_FILE_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tempPath = `${DB_FILE_PATH}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(db, null, 2), "utf8");
  fs.renameSync(tempPath, DB_FILE_PATH);
}