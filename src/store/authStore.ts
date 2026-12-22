import crypto from "crypto";
import { pgPool } from "../db/pg";

export type GenderOption = "female" | "male" | "other" | "prefer_not_to_say";

export interface UserProfileFields {
  firstName?: string;
  lastName?: string;
  birthDate?: string;
  gender: GenderOption;
}

export interface DbUserRecord extends UserProfileFields {
  id: number;
  username: string;
  passwordHash: string;
  createdAt: string;
}

const TOKEN_SECRET =
  process.env.AUTH_TOKEN_SECRET?.trim() || "dev-only-change-auth-token-secret";

export function normalizeUsernameForApi(rawUsername: string): string {
  return rawUsername
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "");
}

export function hashPasswordForPg(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

export function verifyPasswordForPg(password: string, storedHash: string): boolean {
  const parts = storedHash.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, expectedHex] = parts;
  const computed = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  if (computed.length !== expected.length) return false;
  return crypto.timingSafeEqual(computed, expected);
}

export function signSessionToken(payload: { userId: number; username: string }): string {
  const exp = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 7;
  const body = Buffer.from(
    JSON.stringify({ sub: payload.userId, usr: payload.username, exp }),
    "utf8"
  ).toString("base64url");
  const sig = crypto
    .createHmac("sha256", TOKEN_SECRET)
    .update(body)
    .digest("base64url");
  return `${body}.${sig}`;
}

export function verifySessionToken(
  token: string
): { userId: number; username: string } | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [body, sig] = parts;

  const expectedSig = crypto
    .createHmac("sha256", TOKEN_SECRET)
    .update(body)
    .digest("base64url");

  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as {
      sub?: unknown;
      usr?: unknown;
      exp?: unknown;
    };
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      typeof parsed.sub !== "number" ||
      !Number.isInteger(parsed.sub) ||
      typeof parsed.usr !== "string" ||
      typeof parsed.exp !== "number" ||
      parsed.exp <= nowSec
    ) {
      return null;
    }
    return { userId: parsed.sub, username: parsed.usr };
  } catch {
    return null;
  }
}

function normalizeGender(value: string | null): GenderOption {
  if (
    value === "female" ||
    value === "male" ||
    value === "other" ||
    value === "prefer_not_to_say"
  ) {
    return value;
  }
  return "prefer_not_to_say";
}

function normalizeDateOnly(value: string | Date | null): string | undefined {
  if (!value) return undefined;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

export async function findUserByUsername(username: string): Promise<DbUserRecord | null> {
  const res = await pgPool.query<{
    id: number;
    username: string;
    password_hash: string;
    first_name: string | null;
    last_name: string | null;
    birth_date: string | Date | null;
    gender: string | null;
    created_at: string | Date;
  }>(
    `SELECT id, username, password_hash, first_name, last_name, birth_date, gender, created_at
     FROM users
     WHERE username = $1`,
    [username]
  );

  const row = res.rows[0];
  if (!row) return null;

  return {
    id: row.id,
    username: row.username,
    passwordHash: row.password_hash,
    firstName: row.first_name ?? undefined,
    lastName: row.last_name ?? undefined,
    birthDate: normalizeDateOnly(row.birth_date),
    gender: normalizeGender(row.gender),
    createdAt:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export async function createUserInPg(input: {
  username: string;
  password: string;
  firstName?: string;
  lastName?: string;
  birthDate?: string;
  gender: GenderOption;
}): Promise<DbUserRecord> {
  const passwordHash = hashPasswordForPg(input.password);
  const res = await pgPool.query<{
    id: number;
    username: string;
    password_hash: string;
    first_name: string | null;
    last_name: string | null;
    birth_date: string | Date | null;
    gender: string | null;
    created_at: string | Date;
  }>(
    `INSERT INTO users (username, password_hash, first_name, last_name, birth_date, gender)
     VALUES ($1, $2, $3, $4, $5::date, $6)
     RETURNING id, username, password_hash, first_name, last_name, birth_date, gender, created_at`,
    [
      input.username,
      passwordHash,
      input.firstName ?? null,
      input.lastName ?? null,
      input.birthDate ?? null,
      input.gender,
    ]
  );

  const row = res.rows[0];
  return {
    id: row.id,
    username: row.username,
    passwordHash: row.password_hash,
    firstName: row.first_name ?? undefined,
    lastName: row.last_name ?? undefined,
    birthDate: normalizeDateOnly(row.birth_date),
    gender: normalizeGender(row.gender),
    createdAt:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}