import { Pool, types } from "pg";
import dotenv from "dotenv";

// PostgreSQL DATE (OID 1082) değerini UTC/saat dilimi kayması olmadan 'YYYY-MM-DD' tut
types.setTypeParser(1082, (val: string) => val);
dotenv.config();

const connectionString = process.env.DATABASE_URL?.trim();
const sslEnabled =
  process.env.PGSSLMODE === "require" ||
  process.env.RENDER === "true" ||
  Boolean(connectionString && !connectionString.includes("localhost") && !connectionString.includes("127.0.0.1"));

export const pgPool = new Pool(
  connectionString
    ? {
        connectionString,
        ssl: sslEnabled ? { rejectUnauthorized: false } : undefined,
      }
    : {
        host: process.env.PGHOST ?? "127.0.0.1",
        port: Number(process.env.PGPORT ?? 5432),
        database: process.env.PGDATABASE ?? "kerteriz",
        user: process.env.PGUSER ?? "kerteriz_user",
        password: process.env.PGPASSWORD ?? "",
        ssl: sslEnabled ? { rejectUnauthorized: false } : undefined,
      }
);

export async function verifyPgConnection(): Promise<boolean> {
  const client = await pgPool.connect();
  try {
    await client.query("SELECT 1");
    return true;
  } finally {
    client.release();
  }
}