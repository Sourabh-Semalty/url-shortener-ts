# url-shortener-ts

A URL shortener built the way the system-design question asks for it: unguessable codes, a cache in front of the database,
unknown codes that do not hammer the database, and click counts that do not turn every redirect into a database write.

Node.js, TypeScript, Fastify, PostgreSQL (source of truth), Redis (cache and counters).

## How it works

| Piece | Choice | Why |
|---|---|---|
| Code | 7 random base62 characters (62^7 = about 3.5 trillion) | Cannot be guessed or counted by outsiders, and needs no shared counter between servers. A collision is caught by the primary key (`on conflict do nothing`) and retried up to 5 times. |
| Storage | Postgres `links(code primary key, url, clicks)` | The database is the truth. The unique key makes allocation safe with many servers. |
| Read path | Redis `url:<code>` for 1 h, **negative cache** `url:<code> = ""` for 60 s | Redirects are almost all reads. Repeated hits on unknown codes (scanners, typos) do not reach Postgres. |
| Clicks | `INCR clicks:<code>` in Redis, a flusher moves them to Postgres with `GETDEL` every 5 s | A redirect costs one Redis call, not a database write. `GETDEL` reads and resets in one step, so a click during a flush is counted next time, not lost. If the database write fails the count is put back. |
| Validation | `http` or `https` only, at most 2048 characters, no username or password in the URL | Blocks `javascript:` links and obvious abuse. |
| Redirect | `302` | A `301` is cached by browsers for good, which would hide clicks and make edits impossible. |

## Run it

```bash
docker compose up -d        # Postgres :5432 and Redis :6379
npm install
npm test                    # 7 tests against the real services
npm start
curl -XPOST localhost:3000/links -H 'content-type: application/json' -d '{"url":"https://example.com/long/path"}'
curl -i localhost:3000/<code>             # 302 with Location
curl localhost:3000/links/<code>/stats
```

## Tests

Create then redirect; bad URLs refused (`javascript:`, `ftp:`, credentials, too long, not a URL); second visit served from cache
(the row is deleted from Postgres and it still redirects); unknown code gives 404 and is negatively cached; a forced code collision
retries and does not overwrite the first link; 100 parallel visits are all counted after a flush, and not counted twice;
codes are 7 characters and unique across 2000 samples. Removing the retry loop makes the collision test fail.

## Trade-offs and limits (honest)

- **Negative cache hides new links for up to 60 s.** A code that was looked up before it existed returns 404 until the entry expires. Fine for random codes (nobody looks up a code before it exists); it would matter for custom aliases.
- **Clicks can be lost if Redis loses data** between flushes (no persistence configured). Acceptable for analytics, not for billing.
- **A deleted link keeps redirecting from cache** until its TTL ends. There is no delete endpoint or cache invalidation yet.
- No custom aliases, no expiry dates, no per-user ownership, no rate limit on creation (the sibling project `redis-token-bucket` is the piece you would add).
- It does not check that the target is safe. A real service would screen for phishing and malware.
