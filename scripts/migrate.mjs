import { readFile } from "node:fs/promises";
import pg from "pg";

const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL;
if (!connectionString) {
  console.error("DATABASE_URL is not set. Example:");
  console.error("  DATABASE_URL=postgres://user:password@host:5432/dbname npm run db:migrate");
  process.exit(1);
}

const schema = await readFile(new URL("../db/schema.sql", import.meta.url), "utf8");
const pool = new pg.Pool({
  connectionString,
  ssl: connectionString.includes("sslmode=require") ? { rejectUnauthorized: false } : undefined,
});

try {
  await pool.query(schema);
  console.log("Migration complete: schema applied.");
} finally {
  await pool.end();
}
