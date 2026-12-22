import { Pool,types } from "pg";
import dotenv from "dotenv";

types.setTypeParser(1082, (val: string) => val);
dotenv.config();

export const pgPool = new Pool({
  host: process.env.PGHOST ?? "127.0.0.1",
  port: Number(process.env.PGPORT ?? 5432),
  database: process.env.PGDATABASE ?? "kerteriz",
  user: process.env.PGUSER ?? "kerteriz_user",
  password: process.env.PGPASSWORD ?? "",
});

export async function verifyPgConnection(): Promise<boolean> {
  const client = await pgPool.connect();
  try {
    await client.query("SELECT 1");
    return true;
  } finally {
    client.release();
  }
}