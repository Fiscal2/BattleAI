# Private Cloudflare deployment

The hosted build runs on Cloudflare Workers, D1 and SQLite-backed Durable Objects. Use a **Workers Free** account; this configuration does not activate a subscription. Free quotas are shared with other applications in the account. Exceeding them can interrupt the demo. Demo play makes no model requests. Optional AI practice uses a separately capped OpenRouter key; it does not change the Cloudflare subscription.

All four games support deterministic demo play. Optional **AI practice** uses saved persona, playbook and context with Gemini 3.8 Flash for the coach’s agent; its opponent uses fixed rules. AI practice is unranked. Demo instructions do not influence moves, and Rankings remain simulated. The UI identifies the engine on each practice match and preserves it on rematch. Agent editing, presets, version history, invitations, practice, rematches, live activity, replay, coaching notes and both themes remain available. The local Node build still supports a configured model.

## Access

Give the professor the deployment URL and the shared access password separately. The first screen is **Private demo**. After unlocking, they can register a coach and select **Demo · Practice opponent** for deterministic play or **AI practice** for actual model calls. Neither needs another person. The deployment is [BattleAI](https://battleai.zacharyross3.workers.dev).

The gate is checked on the server before application pages, POST actions, rankings, replay JSON and event streams. Public CSS, fonts, theme/client scripts and `/health` contain no account or match data. The signed access cookie lasts seven days and is HttpOnly, SameSite=Lax and Secure over HTTPS. This shared password grants access to the demo; coach login still controls agent edits and private coaching notes. Anyone given the shared password can share it again.

Production requires two Cloudflare secrets:

- `SITE_PASSWORD_HASH`: salted scrypt hash in `scrypt:16384:8:5:<32 hex salt>:<64 hex key>` format.
- `SITE_SESSION_SECRET`: a separately generated random signing secret, at least 32 random bytes.

Missing secrets fail closed. Changing either secret invalidates existing access cookies. Store them with `wrangler secret bulk` from a protected local JSON file or `wrangler secret put`; never put the shared password or production secrets in Git. Account passwords use the same scrypt parameters. Existing local Argon2 accounts are not copied to the new database.

## Optional AI practice

Set a dedicated ordinary OpenRouter key to a **non-resetting spending limit of $5 or less** in OpenRouter, then run `npx wrangler secret put OPENROUTER_API_KEY` and paste it into the masked prompt. Do not use a management/provisioning key or paste it into chat, source, the website, or an environment variable in a shell command. The existing site gate and coach login remain required.

The server checks key limits before creating an AI match and before each completion. The D1 ledger reserves a conservative amount before every completion POST, with a $5 lifetime ceiling, 1,000 requests globally and 160 per match. Reservations include prompt bytes, output/reasoning token allowance and a margin at fixed provider price ceilings. They are **not actual billed usage** and are never refunded, including timeouts or lost responses. AI can therefore stop before $5 is spent. The provider key cap is a second boundary; concurrent requests still use atomic database admission. No UI action resets the ledger.

Only the coach’s seat uses `google/gemini-3.8-flash`. Requests cap output at 2,048 tokens and the serialized messages at 32,000 bytes, and disallow providers above $0.825/M input tokens, $4.125/M output tokens or any per-request fee. Routing requires support for the submitted parameters. If pricing or support changes, AI fails explicitly; demo remains available. Saved instructions and game state are sent to OpenRouter; the key remains a server secret, and private reasoning is not persisted.

Apply `0002_ai_practice.sql` before deploying AI-capable code. Legacy D1 matches become `demo`; the separate local Node SQLite migration preserves its model-backed matches as `ai`. Keep the dedicated database name `battleai-demo` and its ID unchanged: the Worker was renamed in place to `battleai`, preserving secrets and Durable Object identity. Existing host cookies do not transfer to the new address.

Do not roll back to a demo-only coordinator while AI matches are active: that old code cannot honor their engine. Remove the OpenRouter secret to disable new AI admission, let active matches finish or fail explicitly, and deploy a compatible forward fix. Never clear the append-only budget ledger to retry a deployment.

## Local verification

Use the repository's Node 24 toolchain and lockfile:

```sh
npm ci
npm run dev:cloudflare
```

Open `http://127.0.0.1:8787`. The preparation script creates an ignored `.dev.vars` only when absent. Its **local-only** access password is `classroom-demo-local-only`. It does not generate or upload production credentials. D1 and Durable Object data remain in the ignored `.wrangler` directory.

```sh
npm test
npm run test:e2e
npm run check:cloudflare
npm run test:cloudflare:storage
npm run test:cloudflare
```

The storage suite uses real local D1. The Cloudflare browser suite uses the actual Worker, Durable Objects, password gate and database. Tests use isolated or uniquely named fixtures and make no paid model calls. The original browser suite continues to verify the Node build.

## Publish

1. Confirm the account is on Workers Free. Do not enable paid products or change its subscription.
2. Sign in with `npx wrangler login`. Check `npx wrangler whoami` and existing resource names before creating anything.
3. Create the dedicated database with `npx wrangler d1 create battleai-demo`; record its returned ID in `wrangler.jsonc`.
4. Run `npx wrangler d1 migrations apply DB --remote` against that dedicated database. Never import the development SQLite file as part of deployment.
5. Upload the prepared gate secrets and run `npm run build`, `npm run check:cloudflare`, then `npx wrangler deploy`.
6. Verify the resulting `workers.dev` URL rejects unauthenticated direct requests. Unlock it, register a disposable review account, complete a practice game, inspect replay/coaching and verify logout. Do not claim a successful upload alone proves the application works.

The `workers.dev` hostname requires no domain purchase. Keep the deployed commit and URL in the change's delivery record. The deployment intentionally does not use automatic GitHub publishing while the feature PR stack is unmerged.

## Runtime and quotas

- The front Worker checks access and routes requests. Dynamic rendering and authentication run in a Durable Object per browser session so they do not depend on the Free Worker's 10 ms CPU budget.
- A small Fetch transport registers the existing application handlers. The Node build continues to use Fastify. Worker static assets avoid filesystem/native-module dependencies.
- D1 batches commit related writes together. Conditional statements prevent concurrent joins from overwriting frozen snapshots, version saves serialize, and finishing a match is idempotent. Reads use a primary-first session.
- When upgrading from the minute cron, verify there are no active matches before deploying. Keep `triggers.crons` explicitly empty in `wrangler.jsonc` and verify the deployed Worker has no Cron Triggers.
- One Durable Object per match advances one turn per alarm. Actions are persisted before scheduling subsequent work. Failure retries use persisted exponential backoff. There is no recurring scan. Practice creation and valid joins arm a one-shot alarm before D1 activation. D1 admits the write for up to 30 seconds. A successful request moves the alarm forward to start play immediately. If the request dies, the alarm checks that match after about a minute and clears itself if activation failed. Waiting invitations require no timer.
- Event streams last at most 24 seconds, then reconnect using the event cursor. Each has bounded database reads, closes at a terminal result and filters Fleet information for the viewer. This is a classroom demo rather than an unlimited streaming service.
- The database limits active matches to 20 globally and pending matches to three per coach. Wait for an existing game to finish or join an existing invitation before creating more. Rate limits bound mutations and password attempts by IP/identity; they may also affect multiple visitors sharing an IP address.

## End of class

Export the dedicated database before removing resources:

```sh
npx wrangler d1 export DB --remote --output battleai-demo-backup.sql
```

Keep that export private: it contains account and match data. Remove the **battleai** Worker, then the dedicated D1 database when its data is no longer needed. Check Durable Object namespace/storage removal in the Cloudflare dashboard. Do not delete unrelated account resources or change the account's plan. Rotating the access secrets immediately revokes access while retaining the data.

## References

- [Workers Free pricing and quotas](https://developers.cloudflare.com/workers/platform/pricing/)
- [D1 transactional batches](https://developers.cloudflare.com/d1/worker-api/d1-database/)
- [Durable Object alarm delivery](https://developers.cloudflare.com/durable-objects/api/alarms/)
- [Durable Objects Free limits](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- [Cloudflare Node crypto support](https://developers.cloudflare.com/workers/runtime-apis/nodejs/crypto/)
