# Cloudflare free demo deployment

## Objective and constraints

User authorized migrating BattleAI to Cloudflare's free services and a clearly identified deterministic demo with no paid model requests. Preserve all four games, accounts, agent editing/presets/history, match invitations/practice/rematches, live activity, replay, coaching notes, rankings, themes, keyboard workflows and existing Castling styling. The site must operate independently of the developer's computer. The user subsequently requested a shared-password gate so the professor does not need an email invitation, and explicitly confirmed Workers Free. Do not enable paid plans, provision billable services, expose local private data, or merge existing PRs without authorization.

Starting revision: `f740a07e01af9a3bd43280d984bb970f3b8887b0`, branch `codex/coaching-tools`. Migration branch: `codex/cloudflare-free-demo`. PRs #6–#8 remain open; this work depends on #8 and must be retargeted after that stack merges. Untracked `.agents/`, `output/`, and `tmp/` are unrelated and must remain untouched.

## Implementation and acceptance

| Criterion | Entry point / change | Verification | Evidence / gap |
| --- | --- | --- | --- |
| Free standalone hosting | Worker, static assets, D1, SQLite-backed per-match Durable Objects; no model/AI binding | Dry-run bundle; confirm account free plan before deployment; public smoke | Local evidence below; live deployment pending |
| Existing behavior preserved | Async storage contract used by HTTP and runner; local SQLite remains supported | Existing unit/integration and browser suites | 408 unit/integration tests and 50 original browser cases passed |
| Persistent, concurrent-safe state | D1 migrations and transactional batches; one durable coordinator per match | Concurrent joins/saves, rollback, restart recovery, real local D1 | 19 real D1/recovery tests passed |
| No paid AI calls | Deterministic demo completer for both seats; clear notice on hosted pages | All four games finish, network boundary and bundle inspection | All four game browser cases passed in focused runs; full suite underway |
| Live updates and replay | Durable turn alarms; cursor-based event stream using persisted events | Real Worker browser journey through result and replay, Fleet visibility | Replay, notes, cursor continuity and Fleet visibility covered by Worker browser tests |
| Secure deployed accounts | Worker-compatible password hashing, secure cookies, origin validation, private response caching | Registration/login/logout, ownership, malicious origin/cookie cases | Registration/login and gate negative-path browser cases passed |
| Delivery and shutdown | Free workers.dev hostname; documented quotas/export/removal | Deployment/account verification; instructions; reviewed PR and CI | Remote D1 migrated; gate secrets uploaded; Worker published, public smoke and PR pending |

## Architecture

- Keep Fastify routes and existing HTML renderers. Add an asynchronous storage boundary so local SQLite and Cloudflare D1 share application behavior.
- Serve static files through Workers assets. Register the shared HTTP handlers through a bounded Fetch transport in the Worker build; the Node build retains Fastify. Handle SSE using durable records rather than process-local subscriptions. The Fetch transport avoids runtime code generation and unsupported Node response internals in workerd.
- Use one SQLite-backed Durable Object per match. A persisted alarm advances a bounded turn and schedules the next turn. Reconstruct from recorded actions after restart. Duplicate scheduling must not run competing loops; terminal-result persistence must be idempotent.
- Keep expensive password derivation outside the Free Worker's short CPU budget, in per-identity Durable Objects using supported Node crypto. Dynamic pages run in per-session Durable Objects for the same CPU-budget reason. Do not weaken the local Argon2 path or silently import local accounts.
- Demo instructions remain editable and versioned but are explicitly not used by the deterministic agents. Demo rankings describe simulated results and live in a separate deployment database.

- Protect dynamic pages, mutations, replay JSON and streams with a shared-password gate. Store only a salted scrypt hash and a random cookie-signing key as Cloudflare secrets. Seven-day signed cookies are HttpOnly, SameSite=Lax and Secure on HTTPS; changing either secret invalidates access. Missing secrets fail closed. Account authorization remains separate.
- Bound concurrent active games, per-coach pending games, mutation/password rates, request bodies, stream duration and database calls. A minute reconciliation cron recovers the activation-to-alarm scheduling gap.

## Plan audit

Risks requiring explicit validation: D1 has no arbitrary interactive transactions; use atomic conditional batches, not read-modify-write assumptions. Alarm delivery is at least once. Node native SQLite/Argon2 dependencies must not enter the Worker bundle. Free Worker CPU limits require real deployment checks, especially password hashing and replay rendering. Streams must preserve event cursor order and Fleet viewer filtering. Existing private data must stay local. Deployment may require renewed Cloudflare authentication; implement and validate all independent work first.

## Source evidence

- [Workers free pricing](https://developers.cloudflare.com/workers/platform/pricing/): free quotas, no paid upgrade authorized.
- [D1 batches](https://developers.cloudflare.com/d1/worker-api/d1-database/): statements execute in one transaction.
- [Durable Object alarms](https://developers.cloudflare.com/durable-objects/api/alarms/): at-least-once retries and persistent scheduling.
- [Node crypto compatibility](https://developers.cloudflare.com/workers/runtime-apis/nodejs/crypto/): Argon2 unsupported; supported alternatives require runtime verification.
- [Workers best practices](https://developers.cloudflare.com/workers/best-practices/): generated binding types, bounded work, explicit errors and durable state.

## Execution and continuation

In progress. Wrangler login succeeded with account/user read, Workers write/tail and D1 write permissions; no billing or AI scope was requested. The user confirmed Workers Free. Created only the dedicated `battleai-demo` D1 database (`60772e98-048d-4b78-9e4b-b470f777fbac`); no existing application resources changed. Production gate credentials are held outside the repository and uploaded to the dedicated Worker without entering Git.

Executed evidence so far: 408 unit/integration tests passed; 50 original Node browser tests passed; 19 real D1/recovery tests passed, including eviction/full restart and scheduled recovery without a browser. The latest focused Fetch-router/access tests passed 12 cases. Worker binding type checks and deployment dry-run passed. Dependency audit reports zero vulnerabilities. Full Worker browser journeys and independent review remain in progress. Clef was attempted but returned unauthorized; the renewed deployment credential has no AI inference permission, and no scope/billing expansion is authorized.

Independent review found three defects: duplicate form-email/account-limit mismatch (also JSON account identity), HEAD event-stream 500, and malformed route encoding 500. All were reproduced, fixed and independently reverified; 15 focused tests passed after the fixes. Real Worker regressions are included. The final Node suite passed 50/50 and real D1/recovery suite passed 19/19. One combined local browser run lost Fleet trace artifacts when the Node suite cleaned the shared output directory; separate artifact directories now prevent that harness collision. A complete Worker suite rerun is underway.

Published to https://battleai-demo.zacharyross3.workers.dev, Worker version `92f9db09-4772-44e4-b157-c719a7664f88`. Remote migration succeeded. No paid product or inference permission was enabled. Public smoke is underway.

Remaining: finish Worker browser checks and committed-range review, record final test totals/public smoke, push a complete PR against `codex/coaching-tools`, and verify head-specific CI. No merge is authorized.
