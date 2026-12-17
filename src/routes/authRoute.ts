import crypto from "crypto";
import { Router } from "express";
import {
  hashPassword,
  loadAuthDatabase,
  normalizeUsernameForApi,
  saveAuthDatabase,
  verifyPassword,
} from "../store/authStore";
import type { ApiErrorResponse } from "../types/apiContracts";

export const authRouter = Router();

interface AuthBody {
  username?: unknown;
  password?: unknown;
}

authRouter.post("/api/auth/register", (req, res) => {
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

  const db = loadAuthDatabase();
  if (db.usersByUsername[username]) {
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

  const { hash, salt } = hashPassword(password);
  const userId = `usr_${username}_${crypto.randomBytes(4).toString("hex")}`;
  const now = new Date().toISOString();

  db.usersByUsername[username] = {
    userId,
    username,
    passwordHash: hash,
    passwordSalt: salt,
    createdAt: now,
  };

  saveAuthDatabase(db);

  res.status(201).json({
    ok: true,
    userId,
    username,
    token: `local-dev-token:${userId}`,
  });
});

authRouter.post("/api/auth/login", (req, res) => {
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

  const db = loadAuthDatabase();
  const user = db.usersByUsername[username];

  if (!user || !verifyPassword(password, user.passwordSalt, user.passwordHash)) {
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

  res.status(200).json({
    ok: true,
    userId: user.userId,
    username: user.username,
    token: `local-dev-token:${user.userId}`,
  });
});

authRouter.post("/api/auth/logout", (_req, res) => {
  res.status(200).json({ ok: true });
});