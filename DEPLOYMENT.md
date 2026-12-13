# Private Cloudflare demo

The hosted build runs on Cloudflare Workers, D1 and SQLite-backed Durable Objects. Use a **Workers Free** account; this configuration does not activate a subscription. Free quotas are shared with other applications in the account. Exceeding them can interrupt the demo. No paid AI binding, model credential or model request is used.

This is a deterministic demonstration: all four games are playable, but saved persona, playbook and context text does not influence the fixed strategies. The UI labels simulated matches and rankings. Agent editing, presets, version history, invitations, practice, rematches, live activity, replay, coaching notes and both themes remain available. The local Node build still supports a configured model.

## Access

Give the professor the deployment URL and the shared access password separately. The first screen is **Private demo**. After unlocking, they can register a coach and select **Practice opponent** to run a game without another person. Both seats use deterministic strategies in this deployment.

The gate is checked on the server before application pages, POST actions, rankings, replay JSON and event streams. Public CSS, fonts, theme/client scripts and `/health` contain no account or match data. The signed access cookie lasts seven days and is HttpOnly, SameSite=Lax and Secure over HTTPS. This shared password grants access to the demo; coach login still controls agent edits and private coaching notes. Anyone given the shared password can share it again.

Production requires two Cloudflare secrets:

- `SITE_PASSWORD_HASH`: salted scrypt hash in `scrypt:16384:8:5:<32 hex salt>:<64 hex key>` format.
- `SITE_SESSION_SECRET`: a separately generated random signing secret, at least 32 random bytes.

Missing secrets fail closed. Changing either secret invalidates existing access cookies. Store them with `wrangler secret bulk` from a protected local JSON file or `wrangler secret put`; never put the shared password or production secrets in Git. Account passwords use the same scrypt parameters. Existing local Argon2 accounts are not copied to the new database.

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
- One Durable Object per match advances one turn per alarm. Actions are persisted before scheduling subsequent work. Failure retries use persisted exponential backoff. A minute cron reconciles active matches after a failure between activation and scheduling.
- Event streams last at most 24 seconds, then reconnect using the event cursor. Each has bounded database reads, closes at a terminal result and filters Fleet information for the viewer. This is a classroom demo rather than an unlimited streaming service.
- The database limits active matches to 20 globally and pending matches to three per coach. Wait for an existing game to finish or join an existing invitation before creating more. Rate limits bound mutations and password attempts by IP/identity; they may also affect multiple visitors sharing an IP address.

## End of class

Export the dedicated database before removing resources:

```sh
npx wrangler d1 export DB --remote --output battleai-demo-backup.sql
```

Keep that export private: it contains account and match data. Remove the **battleai-demo** Worker and its cron, then the dedicated D1 database when its data is no longer needed. Check Durable Object namespace/storage removal in the Cloudflare dashboard. Do not delete unrelated account resources or change the account's plan. Rotating the access secrets immediately revokes access while retaining the data.

## References

- [Workers Free pricing and quotas](https://developers.cloudflare.com/workers/platform/pricing/)
- [D1 transactional batches](https://developers.cloudflare.com/d1/worker-api/d1-database/)
- [Durable Object alarm delivery](https://developers.cloudflare.com/durable-objects/api/alarms/)
- [Durable Objects Free limits](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- [Cloudflare Node crypto support](https://developers.cloudflare.com/workers/runtime-apis/nodejs/crypto/)
