import pg from "pg";
import { Redis } from "ioredis";
import { buildApp, flushClicks, migrate } from "./app.js";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL ?? "postgres://postgres:dev@127.0.0.1:5432/app" });
const redis = new Redis(process.env.REDIS_URL ?? "redis://127.0.0.1:6379");
await migrate(pool);
const timer = setInterval(() => flushClicks(pool, redis).catch((e) => console.error("flush failed:", e.message)), 5000);
const app = buildApp({ pool, redis });
process.on("SIGTERM", async () => { clearInterval(timer); await flushClicks(pool, redis).catch(() => {}); await app.close(); await pool.end(); redis.disconnect(); });
await app.listen({ port: Number(process.env.PORT ?? 3000), host: "0.0.0.0" });
