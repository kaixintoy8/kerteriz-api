import crypto from "crypto";
import fs from "fs";
import path from "path";

export interface StoredUserRecord {
  userId: string;
  username: string;
  passwordHash: string;
  passwordSalt: string;
  createdAt: string;
}

export interface KerterizAuthDatabase {
  usersByUsername: Record<string, StoredUserRecord>;
}

const AUTH_DB_PATH = path.resolve(process.cwd(), "data", "kerteriz-auth.json");

function createEmptyAuthDb(): KerterizAuthDatabase {
  return {
    usersByUsername: {},
  };
}

export function normalizeUsernameForApi(rawUsername: string): string {
  return rawUsername
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "");
}

export function hashPassword(password: string, salt?: string): { hash: string; salt: string } {
  const resolvedSalt = salt ?? crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, resolvedSalt, 64).toString("hex");
  return {
    hash: derived,
    salt: resolvedSalt,
  };
}

export function verifyPassword(password: string, salt: string, expectedHash: string): boolean {
  const computed = crypto.scryptSync(password, salt, 64);
  const target = Buffer.from(expectedHash, "hex");
  if (computed.length !== target.length) return false;
  return crypto.timingSafeEqual(computed, target);
}

export function loadAuthDatabase(): KerterizAuthDatabase {
  try {
    if (!fs.existsSync(AUTH_DB_PATH)) {
      const initial = createEmptyAuthDb();
      saveAuthDatabase(initial);
      return initial;
    }
    const raw = fs.readFileSync(AUTH_DB_PATH, "utf8");
    const parsed = JSON.parse(raw) as Partial<KerterizAuthDatabase>;
    return {
      usersByUsername:
        parsed.usersByUsername && typeof parsed.usersByUsername === "object"
          ? parsed.usersByUsername
          : {},
    };
  } catch {
    return createEmptyAuthDb();
  }
}

export function saveAuthDatabase(db: KerterizAuthDatabase): void {
  const dir = path.dirname(AUTH_DB_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tempPath = `${AUTH_DB_PATH}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(db, null, 2), "utf8");
  fs.renameSync(tempPath, AUTH_DB_PATH);
}