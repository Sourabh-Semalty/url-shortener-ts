import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { Redis } from "ioredis";
import { buildApp, flushClicks, migrate, randomCode, validUrl } from "../src/app.js";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL ?? "postgres://postgres:dev@127.0.0.1:5432/app", max: 10 });
const redis = new Redis(process.env.REDIS_URL ?? "redis://127.0.0.1:6379");
const app = buildApp({ pool, redis });
before(async () => { await migrate(pool); });
beforeEach(async () => { await pool.query("truncate links"); await redis.flushdb(); });
after(async () => { await app.close(); await pool.end(); redis.disconnect(); });
const create = async (url = "https://example.com/a?b=1") => (await app.inject({ method: "POST", url: "/links", payload: { url } })).json().code as string;

test("create a link, then the short code redirects (302) to it", async () => {
  const c = await create(); const r = await app.inject(`/${c}`);
  assert.equal(r.statusCode, 302); assert.equal(r.headers.location, "https://example.com/a?b=1");
});

test("only http(s) links without credentials are accepted", async () => {
  for (const bad of ["javascript:alert(1)", "ftp://x.com/a", "not a url", "", "https://user:pw@x.com/", "https://x.com/" + "a".repeat(2100)])
    assert.equal((await app.inject({ method: "POST", url: "/links", payload: { url: bad } })).statusCode, 400, bad.slice(0, 30));
  assert.ok(validUrl("http://x.com") && validUrl("https://x.com/p?q=1#h"));
});

test("second visit is served from the Redis cache", async () => {
  const c = await create(); assert.equal(await redis.get(`url:${c}`), null);
  await app.inject(`/${c}`); assert.equal(await redis.get(`url:${c}`), "https://example.com/a?b=1");
  await pool.query("delete from links where code=$1", [c]);                     // gone from the database, still redirects from cache
  assert.equal((await app.inject(`/${c}`)).statusCode, 302);
});

test("unknown code gives 404 and is negatively cached so repeats skip the database", async () => {
  assert.equal((await app.inject("/nope123")).statusCode, 404);
  assert.equal(await redis.get("url:nope123"), "");
  await pool.query("insert into links (code,url) values ('nope123','https://late.example')");  // created after the miss
  assert.equal((await app.inject("/nope123")).statusCode, 404);                 // still 404 until the 60 s negative cache expires
});

test("a code collision is retried with a new code", async () => {
  const seq = ["dup0001", "dup0001", "new0002"]; let i = 0;
  const a2 = buildApp({ pool, redis, code: () => seq[i++] });
  const first = (await a2.inject({ method: "POST", url: "/links", payload: { url: "https://a.example" } })).json();
  const second = (await a2.inject({ method: "POST", url: "/links", payload: { url: "https://b.example" } })).json();
  assert.equal(first.code, "dup0001"); assert.equal(second.code, "new0002");
  assert.equal((await pool.query("select url from links where code='dup0001'")).rows[0].url, "https://a.example/");  // the first link was not overwritten
  await a2.close();
});

test("100 parallel visits are all counted after a flush", async () => {
  const c = await create();
  await Promise.all(Array.from({ length: 100 }, () => app.inject(`/${c}`)));
  assert.equal((await app.inject(`/links/${c}/stats`)).json().clicks, 100);     // stats include clicks still waiting in Redis
  assert.equal(await flushClicks(pool, redis), 100);
  assert.equal((await pool.query("select clicks::int c from links where code=$1", [c])).rows[0].c, 100);
  assert.equal((await app.inject(`/links/${c}/stats`)).json().clicks, 100);     // and not counted twice
});

test("codes are 7 random base62 characters", () => {
  const set = new Set(Array.from({ length: 2000 }, () => randomCode())); assert.equal(set.size, 2000);
  for (const c of set) assert.match(c, /^[0-9A-Za-z]{7}$/);
});
