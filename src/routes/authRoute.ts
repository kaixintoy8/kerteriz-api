import { Router, type NextFunction, type Request, type Response } from "express";
import {
  createUserInPg,
  findUserByUsername,
  normalizeUsernameForApi,
  signSessionToken,
  verifyPasswordForPg,
  verifySessionToken,
  type GenderOption,
} from "../store/authStore";
import type { ApiErrorResponse } from "../types/apiContracts";

export const authRouter = Router();

const ALLOWED_GENDERS = new Set<GenderOption>([
  "female",
  "male",
  "other",
  "prefer_not_to_say",
]);

interface AuthBody {
  username?: unknown;
  password?: unknown;
  firstName?: unknown;
  lastName?: unknown;
  birthDate?: unknown;
  gender?: unknown;
}

function normalizeOptionalText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

function normalizeBirthDate(value: unknown): string | undefined | null {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  const parsed = Date.parse(`${trimmed}T00:00:00Z`);
  if (!Number.isFinite(parsed)) return null;
  return trimmed;
}

export function requireAuthUser(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.header("Authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) {
    const err: ApiErrorResponse = {
      ok: false,
      error: {
        code: "UNAUTHORIZED",
        message: "Geçerli bir Bearer oturum token'ı gereklidir.",
      },
    };
    res.status(401).json(err);
    return;
  }

  const verified = verifySessionToken(match[1].trim());
  if (!verified) {
    const err: ApiErrorResponse = {
      ok: false,
      error: {
        code: "INVALID_TOKEN",
        message: "Oturum token'ı geçersiz veya süresi dolmuş.",
      },
    };
    res.status(401).json(err);
    return;
  }

  res.locals.authUser = verified;
  next();
}

authRouter.post("/api/auth/register", async (req, res) => {
  const body = req.body as AuthBody | undefined;
  const rawUsername = typeof body?.username === "string" ? body.username : "";
  const password = typeof body?.password === "string" ? body.password : "";

  const username = normalizeUsernameForApi(rawUsername);
  if (username.length < 3) {
    const err: ApiErrorResponse = {
      ok: false,
      error: {
        code: "INVALID_USERNAME",
        message: "Kullanıcı adı en az 3 karakter olmalı (sadece harf, rakam ve _).",
      },
    };
    res.status(400).json(err);
    return;
  }

  if (password.length < 6) {
    const err: ApiErrorResponse = {
      ok: false,
      error: {
        code: "INVALID_PASSWORD",
        message: "Şifre en az 6 karakter olmalı.",
      },
    };
    res.status(400).json(err);
    return;
  }

  const birthDate = normalizeBirthDate(body?.birthDate);
  if (birthDate === null) {
    const err: ApiErrorResponse = {
      ok: false,
      error: {
        code: "INVALID_BIRTH_DATE",
        message: "Doğum tarihi YYYY-MM-DD formatında olmalıdır.",
      },
    };
    res.status(400).json(err);
    return;
  }

  const rawGender = typeof body?.gender === "string" ? body.gender.trim() : "";
  const gender: GenderOption = ALLOWED_GENDERS.has(rawGender as GenderOption)
    ? (rawGender as GenderOption)
    : "prefer_not_to_say";
  const firstName = normalizeOptionalText(body?.firstName, 80);
  const lastName = normalizeOptionalText(body?.lastName, 80);

  try {
    const existing = await findUserByUsername(username);
    if (existing) {
      const err: ApiErrorResponse = {
        ok: false,
        error: {
          code: "USERNAME_EXISTS",
          message: "Bu kullanıcı adı zaten kayıtlı.",
        },
      };
      res.status(409).json(err);
      return;
    }

    const created = await createUserInPg({
      username,
      password,
      firstName,
      lastName,
      birthDate,
      gender,
    });

    const token = signSessionToken({ userId: created.id, username: created.username });

    res.status(201).json({
      ok: true,
      userId: String(created.id),
      username: created.username,
      token,
      profile: {
        firstName: created.firstName,
        lastName: created.lastName,
        birthDate: created.birthDate,
        gender: created.gender,
      },
    });
  } catch (err) {
    const pgErr = err as { code?: string; message?: string };
    if (pgErr?.code === "23505") {
      const conflict: ApiErrorResponse = {
        ok: false,
        error: {
          code: "USERNAME_EXISTS",
          message: "Bu kullanıcı adı zaten kayıtlı.",
        },
      };
      res.status(409).json(conflict);
      return;
    }

    const apiErr: ApiErrorResponse = {
      ok: false,
      error: {
        code: "PG_AUTH_ERROR",
        message: pgErr?.message ?? "Kayıt sırasında veritabanı hatası oluştu.",
      },
    };
    res.status(500).json(apiErr);
  }
});

authRouter.post("/api/auth/login", async (req, res) => {
  const body = req.body as AuthBody | undefined;
  const rawUsername = typeof body?.username === "string" ? body.username : "";
  const password = typeof body?.password === "string" ? body.password : "";

  const username = normalizeUsernameForApi(rawUsername);
  if (!username || !password) {
    const err: ApiErrorResponse = {
      ok: false,
      error: {
        code: "MISSING_CREDENTIALS",
        message: "Kullanıcı adı ve şifre zorunludur.",
      },
    };
    res.status(400).json(err);
    return;
  }

  try {
    const user = await findUserByUsername(username);
    if (!user || !verifyPasswordForPg(password, user.passwordHash)) {
      const err: ApiErrorResponse = {
        ok: false,
        error: {
          code: "INVALID_CREDENTIALS",
          message: "Kullanıcı adı veya şifre hatalı.",
        },
      };
      res.status(401).json(err);
      return;
    }

    const token = signSessionToken({ userId: user.id, username: user.username });

    res.status(200).json({
      ok: true,
      userId: String(user.id),
      username: user.username,
      token,
      profile: {
        firstName: user.firstName,
        lastName: user.lastName,
        birthDate: user.birthDate,
        gender: user.gender,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Giriş sırasında veritabanı hatası oluştu.";
    const apiErr: ApiErrorResponse = {
      ok: false,
      error: {
        code: "PG_AUTH_ERROR",
        message,
      },
    };
    res.status(500).json(apiErr);
  }
});

authRouter.post("/api/auth/logout", (_req, res) => {
  res.status(200).json({ ok: true });
});