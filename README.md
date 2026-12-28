# forhu-graphify

Finds how the documents in an ilovelawyer client case connect (shared people, amounts and dates,
references, near-copies, similar content) and serves the result as a graph for the client app's
Obsidian-style graph view. Only ilovelawyer-api calls it; the client app never does.

Plan: https://claude.ai/artifact/LAhSKwbQ8s1w6K6tENZRUe

## Status

Phase 1 (free links): the event worker reads `graphify-events`, fingerprints each READY document and links
DUPLICATE, VERSION_OF and SIMILAR_CONTENT with code only (no LLM). The `/v1` graph routes serve the case graph,
a document's local graph and its connections, and let the client hide a link.

Phase 2 (entities): with `OPENAI_API_KEY` set, gpt-5.6-luna (called directly, not through Chat Wonder) lists the
people, organisations, dates, events, amounts, addresses, identifiers and clauses each document names, with a
page and a quote checked against the text. Spellings are merged per case (exact key, Jaro-Winkler, luna only for
close calls), and the case's SHARES_ENTITY, REFERENCES and SAME_EVENT links are rebuilt from them. SAME_THREAD
comes from email subjects, without an LLM. luna reads a document only while its owner lets the AI read their case
(the API's `aiAllowed`); withdrawing that removes the document's mentions. Token usage goes back to the API's
LlmUsage in the signed callback (see [LLM usage](#llm-usage)).

Bedrock fallback (off by default): with `GRAPHIFY_LLM_FALLBACK=bedrock`, a call OpenAI can't answer goes to AWS
Bedrock instead (Claude Haiku 5.5 through the global inference profile, `GRAPHIFY_BEDROCK_MODEL`), with the same
prompts and the same JSON schema through Converse's structured output. A billing or key error (credits used up, a
spend or usage limit, 401/403) makes every worker skip OpenAI for `GRAPHIFY_LLM_COOLDOWN_SECONDS` (a Redis key), logs
"OpenAI unavailable" at error level and raises the `OPENAI_UNAVAILABLE` alarm; meanwhile the backfill holds its
documents for the Batch API instead of sending them to Bedrock. A rate limit or outage that outlasts the OpenAI SDK's
retries sends only that call to Bedrock; a bad request is thrown as before. `GRAPHIFY_LLM_PRIMARY=bedrock` reads with
Bedrock only. Bedrock signs in with `AWS_BEARER_TOKEN_BEDROCK` (a Bedrock API key) when set, else the AWS SDK's usual
credentials. Bedrock's calls are reported as `bedrock/` and the profile ID (`bedrock/global.anthropic.claude-haiku-5-5`),
which ilovelawyer-api records as provider BEDROCK, apart from OpenAI, and prices from its own table.

Phase 3 (groups and the graph view): 20 seconds after a case's last change (`graphify:rebuild-due` in Redis,
one rebuild per case at a time), the worker runs Louvain over the case's links to find groups of documents and
weighted PageRank to find the key ones. A group that keeps at least half its members keeps its id, and keeps its
name when it keeps 80%; luna names new groups in a few words, but only once every member's entities have been
read. A build whose inputs haven't changed is skipped, and the worker fails builds stuck for over 10 minutes.
Group naming reports its tokens as `purpose: "clusters"`. The client app's Graph tab draws the result.

Phase 4 (polish and backfill): the Graph tab has search, link-kind filters, names drawn as dots (shared by two or
more documents) and hiding documents with no link. A link the client hides stays hidden through every rebuild.
The API's `npm run graphify:backfill` sends `document.ready` marked `backfill` for every READY client-case document.
Graphify makes their free links at once and queues their entity reading (`BatchItem`); every minute one worker (a
Redis lock) sends the queue to the OpenAI Batch API (`/v1/responses`, up to 500 documents a batch, once the oldest
has waited 2 minutes) and reads finished batches. Each document is checked again when sent and when its answer
returns (still there, active, same text, AI consent), then goes through the same quote check, name merging and
linking as a direct read. A missing answer sends it again, up to 3 times. Batch files are deleted from OpenAI once
read, and the tokens go to LlmUsage with `batch: true`, which the API prices at half.

Phase 5 (hardening): deleting a document or a case leaves nothing read from it. A document's mentions, links and
backfill row go with it; the entities it shared keep only the spellings other documents still use (mentions now
store their key); its group's label is cleared and named again at the next rebuild. A case's groups go with the case.
`npm run test:db` checks this against a real database, searching every table for a marker word after each deletion.
Every 5 minutes the worker logs a "Graphify metrics" line and checks the alarms (dead letters, queue backlog, overdue,
failing or slow rebuilds, failed backfill, an OpenAI batch open over 25 hours, SQS unreadable, LLM usage the API
hasn't recorded for over an hour). An alarm logs at error
level as `Graphify alarm: <CODE>` when it starts and hourly while it lasts, so a log-based alert can page on it.
`GET /v1/metrics` serves the same numbers. Cost per case is in the API: `npm run graphify:cost -- --budget 0.50`.

## LLM usage

Every LLM call a graph makes (OpenAI's, or its Bedrock backup's) is billed, so every one ends up in ilovelawyer-api's
LlmUsage ledger, under
`graphifyEntities` (reading a document: extraction and name tie-breaks, direct or `batch: true`) or `graphifyClusters`
(naming a case's groups). The API attributes each row to the case's owner and organisation, and the admin's LLM Usage
page shows it with the rest.

- A spend is kept per model: when calls for one document or group switch between OpenAI and Bedrock, each model's
  calls are saved and sent as their own report, so each is priced at its own rate.
- A spend is saved in graphify's `UsageReport` table first (ids, the tenant code and token counts only, no text),
  then sent in the signed `graph.updated` callback with `usageId`, the report's id, which stays the same on every
  resend, and `tenantCode`, the case's tenant (left out when the case has none). The API needs its own change to use
  them: skip a `usageId` it has already recorded, and file the row under that tenant's `LlmUsage.tenantId`.
- A callback that fails (API down, timeout, any non-2xx including 404) leaves the report unsent. Every minute one
  worker (a Redis lock) sends the due ones again, waiting 1, 2, 4... minutes between tries, at most an hour.
- Tokens spent before a failure are reported too: a document whose entities fail to save, a build that fails after
  luna named its groups, a backfill batch whose relinking fails.
- `GET /v1/metrics` shows `usage.unsent` and `usage.oldestUnsentMs`; the `USAGE_UNSENT` alarm fires when a report has
  waited over an hour. Sent reports are kept 30 days for checking against the ledger, then removed.

## Run locally

How to get graphify running next to the rest of the stack, check that the graph works end to end, and fix the problems people usually hit. For the words used here (link, group, build, free links), see [CONTEXT.md](CONTEXT.md); for what each script and endpoint does, see [Scripts](#scripts) and [Endpoints](#endpoints) below.

### How the pieces fit

Graphify is a backend service. Nothing talks to it except ilovelawyer-api.

```
ilovelawyer-client ──HTTP──▶ ilovelawyer-api ──HTTP /v1 (service key)──▶ graphify API   (npm run dev)
                                   │  ▲
                 publishes events  │  │  internal routes + signed callback
                                   ▼  │
                     LocalStack SQS: graphify-events ──▶ graphify worker (npm run dev:worker)
                                                              │
                                              graphify Postgres (pgvector) + Redis
```

- The **API** publishes `document.ready`, `document.deleted` and `case.deleted` to the `graphify-events` queue, and proxies the client's graph requests to graphify.
- The **graphify worker** reads the queue, fetches each document's text from the API, links the documents and rebuilds the case's groups. When something changes it calls the API back, and the client refreshes.
- The **graphify API** serves the finished graph from graphify's own database.
- The **client** needs no graphify settings. It only calls the API.

There is one queue, `graphify-events`, in the API's LocalStack (graphify runs no SQS of its own). The API sends to it and graphify's worker reads it, so both `.env` files name the same `GRAPHIFY_EVENTS_QUEUE_URL`.

So a working local setup needs four things running: the API's Docker stack (Postgres, Redis, LocalStack), the API, graphify's Docker stack (its own Postgres and Redis), and graphify's two processes.

### Prerequisites

- Node 22 and npm
- Docker Desktop
- ilovelawyer-api already set up and running locally (its own README). Graphify borrows its LocalStack.
- Optional: an OpenAI API key for the AI links (shared names, references, same event, group names). Without one, graphify still makes the free links (duplicates, versions, similar content, email threads). Ask the team lead for a key. Never commit it.

### Ports

| What | Port | Notes |
|---|---|---|
| graphify API | **3005** | Not 3010: forhu-payment uses 3010 locally |
| graphify Postgres | 5433 | The API's Postgres is 5432 |
| graphify Redis | 6380 | The API's Redis is 6379 |
| ilovelawyer-api | 3001 | |
| LocalStack (SQS) | 4566 | From the API's docker compose |

### First-time setup

#### 1. The API side

In **ilovelawyer-api**'s `.env`, turn graphify on and point it at port 3005:

```env
GRAPHIFY_ENABLED=true
GRAPHIFY_EVENTS_QUEUE_URL=http://localhost:4566/000000000000/graphify-events
GRAPHIFY_API_URL=http://localhost:3005
GRAPHIFY_API_KEY=local-graphify-key
GRAPHIFY_CALLBACK_SECRET=local-graphify-callback-secret
```

The key and secret can be any strings, as long as both repos use the same ones (step 2). The values above are the defaults in both `.env.example` files.

Make sure the API's database is migrated (`npx prisma migrate deploy` in ilovelawyer-api), then restart the API so it reads the new settings.

#### 2. Graphify's `.env`

```sh
cd forhu-graphify
cp .env.example .env
```

The defaults work as they are for local development. The settings to check:

| Setting | Must be |
|---|---|
| `PORT` | `3005` |
| `GRAPHIFY_API_KEY` | the same as `GRAPHIFY_API_KEY` in the API's `.env` |
| `GRAPHIFY_CALLBACK_SECRET` | the same as `GRAPHIFY_CALLBACK_SECRET` in the API's `.env` |
| `ILOVELAWYER_API_URL` | `http://localhost:3001` |
| `GRAPHIFY_EVENTS_QUEUE_URL` | the same queue as the API's `GRAPHIFY_EVENTS_QUEUE_URL` |
| `OPENAI_API_KEY` | your key, or empty for free links only |

#### 3. Install, start the databases, migrate

```sh
npm install                                        # also generates the Prisma client
docker compose up -d graphify-postgres graphify-redis
npm run prisma:deploy                              # first migration turns on pgvector
```

#### 4. Make sure the queues exist

The API's LocalStack creates `graphify-events` and `graphify-events-dlq` from its init script, but **only when the container starts**. If your LocalStack was started before graphify was added to that script, the queues won't be there. Check:

```sh
docker exec ilovelawyer-localstack awslocal sqs list-queues --region ap-southeast-1
```

If `graphify-events` is missing, either restart LocalStack (`docker compose restart localstack` in ilovelawyer-api) or create the two queues by hand:

```sh
docker exec ilovelawyer-localstack awslocal sqs create-queue --region ap-southeast-1 --queue-name graphify-events-dlq
docker exec ilovelawyer-localstack awslocal sqs create-queue --region ap-southeast-1 --queue-name graphify-events \
  --attributes '{"RedrivePolicy":"{\"deadLetterTargetArn\":\"arn:aws:sqs:ap-southeast-1:000000000000:graphify-events-dlq\",\"maxReceiveCount\":\"5\"}"}'
```

#### 5. Start everything

Start the API's Docker stack first, then the API, then graphify's two processes in their **own terminals**, then the client:

```sh
# forhu-graphify, terminal 1: the HTTP API the ilovelawyer-api calls
npm run dev

# forhu-graphify, terminal 2: the worker that reads the queue and builds the graph
npm run dev:worker
```

Both are needed. Without `dev`, the Graph tab shows "Could not load the graph" (the API logs `GRAPHIFY_UNAVAILABLE`). Without `dev:worker`, uploads never reach the graph and deletions don't take effect.

Prefer Docker? `docker compose up --build` runs graphify's databases, API and worker in containers. The worker reaches the API and LocalStack on the host through `host.docker.internal`.

### Check it works

1. `curl http://localhost:3005/health` returns `{"status":"ok","database":"up","redis":"up"}`.
2. `curl -H "Authorization: Bearer local-graphify-key" http://localhost:3005/v1/ping` returns `{"ok":true,...}`. That confirms the key.
3. In the client, open a case, upload two or three documents and open the **Graph** tab. You should see the loading screen (reading, finding connections, grouping), then the dots. A case's groups are built about 20 seconds after its last upload.
4. For the AI links, the client must allow the AI to read the case, and graphify needs `OPENAI_API_KEY`. Without either, you get the free links only.
5. `curl -H "Authorization: Bearer local-graphify-key" http://localhost:3005/v1/metrics` shows queue depth, dead letters and rebuild times. `"alarms": []` means all is well.

Sample documents that link in known ways are a good test. A lease dispute with 12 `.txt` files, for example, should give duplicates, versions, an email thread, references and shared names. Ask a teammate for the sample case folders, or make your own: emails with the same `Subject:` line link as one thread, and a copy with one changed line links as a duplicate.

### After pulling new code

```sh
npm install
npm run prisma:deploy      # new migrations, if any
```

Then restart `dev` and `dev:worker`. Do the same in ilovelawyer-api (`npx prisma migrate deploy`), because graphify features often come with API changes.

On Windows, stop `dev` and `dev:worker` before `npm install` or `npm run prisma:generate`: the running processes lock Prisma's engine file, and generating fails with `EPERM`.

### Tests

```sh
npm test            # unit specs, no database or Redis needed
npm run lint
npm run test:db     # deletion checks on a real Postgres; creates its own graphify_test database
npm run load-test -- --documents 100   # stop your own dev:worker first; uses its own queue and a fake API
```

`test:db` and `load-test` never touch your graphify data: `test:db` uses a separate database, and `load-test` deletes its synthetic case when it finishes.

### Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `The specified queue does not exist` | LocalStack started before the graphify queues were added to its init script | Step 4: restart LocalStack or create the queues |
| Graph tab: "Could not load the graph"; API logs `GRAPHIFY_UNAVAILABLE` / 503 | Graphify's `npm run dev` isn't running, or the API's `GRAPHIFY_API_URL` points at the wrong port | Start `npm run dev`; check `GRAPHIFY_API_URL=http://localhost:3005` and restart the API |
| `/v1` returns 401 or 403 | The service keys differ | Make `GRAPHIFY_API_KEY` the same in both `.env` files |
| The graph stays on "Reading your documents" or "Finding connections" | The worker isn't running, or it can't reach the API (`ECONNREFUSED localhost:3001` in its log) | Start `npm run dev:worker` and the API. Messages wait in the queue and are processed once both are up |
| Worker logs `P2022` (column does not exist) | Graphify's database is missing a migration | `npm run prisma:deploy`, then restart the worker |
| API calls fail with 500 after a pull | The API's database is missing a migration | `npx prisma migrate deploy` in ilovelawyer-api |
| API `prisma migrate` fails with `P3015` (missing migration file) | An empty folder in `prisma/migrations`, left by switching branches (git doesn't track empty folders) | Delete the empty folder (`rmdir` refuses unless it's empty), then migrate |
| Only free links, no shared names or references | No `OPENAI_API_KEY`, `GRAPHIFY_LLM_ENABLED=false`, or the client hasn't allowed the AI to read the case | Set the key, or allow AI on the case |
| Worker logs "OpenAI unavailable, using Bedrock" | OpenAI refused graphify for credits, a spend limit or the key; documents are read through Bedrock for `GRAPHIFY_LLM_COOLDOWN_SECONDS` at a time | Add credits, raise the limit or fix `OPENAI_API_KEY`. It switches back by itself |
| Bedrock calls fail with `AccessDeniedException` | The Bedrock key or role may not call the model, or the model isn't turned on in the AWS account | Check the key's permissions for `GRAPHIFY_BEDROCK_MODEL` and model access in the Bedrock console |
| Images join the graph but never link | The API reads images with OCR (AWS Textract), which may not be set up on your machine | Expected locally; use PDF, Word or text files to test links |
| `EPERM` during `npm install` or `prisma generate` (Windows) | `dev` / `dev:worker` hold Prisma's engine file | Stop both, run the command, start them again |
| Alarm `USAGE_UNSENT` | The API isn't accepting graphify's callback (down, wrong `ILOVELAWYER_API_URL`, or a different `GRAPHIFY_CALLBACK_SECRET`) | Check the worker log for `callback to the API failed`, fix the setting; the waiting reports are sent within a minute |
| Messages land in `graphify-events-dlq` | An event failed 5 times | Check the worker log for the error (the `/v1/metrics` alarm `DEAD_LETTERS` fires too), fix it, then re-send with the API's `npm run graphify:backfill -- --case <caseId>` |

### Useful API-side scripts

Run these in ilovelawyer-api:

- `npm run graphify:backfill -- --dry-run`: lists the documents a backfill would send. Without `--dry-run`, it sends every READY client-case document to graphify (`--case <id>` for one case).
- `npm run graphify:cost -- --budget 0.50`: what graphify's AI has cost per case over the last 30 days.

And in graphify, `npm run backfill:status` shows how far a backfill's OpenAI batches have got.

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` | REST server with reload |
| `npm run build` / `npm start` | Compile to `dist/` and run it |
| `npm run dev:worker` / `npm run start:worker` | The event worker (`src/worker.ts`) |
| `npm test` | Mocha specs (no database or Redis needed) |
| `npm run backfill:status` | How many backfill documents are pending, sent, done, skipped or failed, and the latest batches |
| `npm run test:db` | Specs that need a real Postgres (`test/db`), such as the deletion checks, on a separate `graphify_test` database it creates and migrates |
| `npm run load-test -- [--documents 2000] [--llm] [--budget 0.50] [--keep]` | A synthetic case through the real worker code, on its own LocalStack queue and a fake API; prints throughput, dead letters, rebuild time and, with `--llm`, cost. Stop your own worker first |
| `npm run lint` | ESLint |
| `npm run eval` | Link precision and recall against hand-labelled pairs (see eval/README.md) |
| `npm run prisma:generate` | Regenerate the Prisma client after a schema change (stop `dev` and `dev:worker` first on Windows: they hold its engine file). `npm install` runs it too |
| `npm run prisma:migrate` | Create a migration from schema changes (dev database) |
| `npm run prisma:deploy` | Apply pending migrations |

## Endpoints

| Route | Auth | Returns |
|---|---|---|
| `GET /health` | none | `{ status, database, redis }`, 200 or 503 |
| `GET /v1/ping` | `Authorization: Bearer <GRAPHIFY_API_KEY>` | `{ ok: true, caller }`, to check the key end to end |
| `GET /v1/metrics` | service key | Queue depth, dead letters, rebuild times, backfill and graph size, with the alarms they raise (no case data) |
| `GET /v1/cases/:caseId/graph?kinds=&minConfidence=` | service key | The case graph, graphology export format |
| `GET /v1/cases/:caseId/documents/:documentId/local-graph?depth=1..3` | service key | Documents within `depth` links of one document |
| `GET /v1/cases/:caseId/documents/:documentId/connections?limit=` | service key | Linked documents with their links, strongest first |
| `PATCH /v1/cases/:caseId/edges/:edgeId` `{ hidden }` | service key | Hides or shows one link; recomputing never unhides it |
| `GET /v1/cases/:caseId/status` | service key | Document and link counts, the last build and when the next is due |
| `POST /v1/cases/:caseId/rebuild` | service key | 202; recomputes the case's groups now (skipped if nothing changed) |

Every route is scoped to the case in its path. The API checks the client may open the case before calling.

What graphify calls on the API (`/api/internal/graphify`, same key): `GET documents/:id` (metadata plus the
centroid of its chunk embeddings, worked out in the API's Postgres), `GET documents/:id/chunks?after&limit`
(opened chunk text) and a signed `POST callback` that tells the client app the graph changed.

## Layout

```
src/
  server.ts       starts the server, connects Postgres and Redis, shuts down cleanly
  app.ts          Express app (helmet, JSON body, routes, 404, error handler); no CORS, no per-IP limit
  config.ts       environment settings
  worker.ts       the event worker: reads graphify-events, shuts down cleanly
  routes/         health.route.ts, v1.route.ts (everything under /v1 needs the service key)
  controllers/    health, graph
  services/       ingest (events → fingerprints → links), free-links (the rules), graph-query, graph-shape,
                  entity-extract (luna), entity-resolve, entity-links (the rules), entity-link (case rebuild)
  repositories/   graph-document, edge, entity, processed-event
  queues/         graphify-events.queue.ts (SQS loop, concurrency 3, visibility heartbeat)
  validation/     event and graph request schemas
  constants/      link thresholds
  middleware/     service-auth, error-handler
  lib/            prisma, redis, sqs, api-client (calls ilovelawyer-api), llm (OpenAI structured outputs), health-checks
  utils/          logger (strips client content), http-error, async-handler, hmac, text-fingerprint,
                  entity-normalize, jaro-winkler
scripts/          eval.ts
eval/             labels template and how to label
prisma/           schema.prisma, migrations/
test/             mocha specs; test/support/env.ts sets test settings
types/            Express Request augmentation
```

See CONTEXT.md for the vocabulary and docs/adr for decisions.
