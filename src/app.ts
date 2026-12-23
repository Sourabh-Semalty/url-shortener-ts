import Fastify from "fastify";
import pg from "pg";
import { Redis } from "ioredis";
import { randomBytes } from "node:crypto";

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
/** 7 random base62 characters: 62^7 is about 3.5 trillion codes. Random codes cannot be guessed or counted by an outsider,
 *  and need no shared counter between servers. A rare collision is caught by the unique key and retried. */
export const randomCode = (n = 7) => Array.from(randomBytes(n * 2)).filter((b) => b < 248).slice(0, n).map((b) => ALPHABET[b % 62]).join("");

export function validUrl(s: unknown): URL | null {
  if (typeof s !== "string" || s.length > 2048) return null;
  try { const u = new URL(s); return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password ? u : null; } catch { return null; }
}

export interface Deps { pool: pg.Pool; redis: Redis; code?: () => string; cacheSec?: number; missSec?: number; }

export async function migrate(pool: pg.Pool) {
  await pool.query(`create table if not exists links (code text primary key, url text not null, clicks bigint not null default 0, created_at timestamptz not null default now())`);
}

export function buildApp({ pool, redis, code = randomCode, cacheSec = 3600, missSec = 60 }: Deps) {
  const app = Fastify();

  app.post<{ Body: { url?: string } }>("/links", async (req, reply) => {
    const u = validUrl(req.body?.url);
    if (!u) return reply.code(400).send({ error: "url must be http(s), at most 2048 characters, with no username or password" });
    for (let i = 0; i < 5; i++) {
      const c = code();
      const r = await pool.query(`insert into links (code, url) values ($1,$2) on conflict (code) do nothing returning code`, [c, u.href]);
      if (r.rows[0]) return reply.code(201).send({ code: c, short: `/${c}` });
    }
    return reply.code(503).send({ error: "could not allocate a code, retry" });
  });

  app.get<{ Params: { code: string } }>("/:code", async (req, reply) => {
    const c = req.params.code;
    if (!/^[0-9A-Za-z]{1,32}$/.test(c)) return reply.code(404).send({ error: "not found" });
    let url = await redis.get(`url:${c}`);
    if (url === "") return reply.code(404).send({ error: "not found" });            // negative cache: unknown codes do not hit the database
    if (url === null) {
      const r = await pool.query(`select url from links where code=$1`, [c]);
      if (!r.rows[0]) { await redis.set(`url:${c}`, "", "EX", missSec); return reply.code(404).send({ error: "not found" }); }
      url = r.rows[0].url as string; await redis.set(`url:${c}`, url, "EX", cacheSec);
    }
    await redis.incr(`clicks:${c}`);                                                // count in Redis, write to Postgres in batches
    return reply.code(302).header("Cache-Control", "private, max-age=0").redirect(url);
  });

  app.get<{ Params: { code: string } }>("/links/:code/stats", async (req, reply) => {
    const r = await pool.query(`select code, url, clicks::int from links where code=$1`, [req.params.code]);
    if (!r.rows[0]) return reply.code(404).send({ error: "not found" });
    const pending = Number((await redis.get(`clicks:${req.params.code}`)) ?? 0);
    return { ...r.rows[0], clicks: r.rows[0].clicks + pending };
  });

  return app;
}

/** Move click counters from Redis into Postgres. GETDEL takes the number and resets it in one step, so a click that
 *  arrives during the flush is counted next time, not lost. If the database write fails the count is put back. */
export async function flushClicks(pool: pg.Pool, redis: Redis): Promise<number> {
  let total = 0, cursor = "0";
  do {
    const [next, keys] = await redis.scan(cursor, "MATCH", "clicks:*", "COUNT", 200); cursor = next;
    for (const k of keys) {
      const n = Number(await redis.getdel(k) ?? 0); if (!n) continue;
      try { await pool.query(`update links set clicks = clicks + $2 where code = $1`, [k.slice(7), n]); total += n; }
      catch (e) { await redis.incrby(k, n); throw e; }
    }
  } while (cursor !== "0");
  return total;
}
