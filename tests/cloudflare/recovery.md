# Worker recovery integration tests

Run with the repository's Node 24 toolchain and installed dependencies:

```sh
npm run check:cloudflare
STORE_MINIFLARE_MODULE=miniflare ./node_modules/.bin/vitest run --config vitest.cloudflare.config.ts
```

The first command must produce a fresh `worker-build/worker.js`. To use a different freshly generated bundle, set `RECOVERY_WORKER_BUNDLE` to its path. The harness uses the installed Miniflare supplied by Wrangler; it installs nothing and does not deploy. It needs permission to bind loopback sockets and start workerd. `vitest.cloudflare.config.ts` includes `tests/cloudflare/store.test.ts` and `tests/cloudflare/recovery.integration.ts`. The `.integration.ts` suffix intentionally excludes recovery from the fast Vitest unit suite. The recovery harness uses real Miniflare regardless of `STORE_MINIFLARE_MODULE`; that variable selects real D1 for the accompanying store suite.

Each test creates an isolated temporary persistence directory and applies the repository's SQL migrations to empty local D1. D1 and both SQLite Durable Object classes are configured from `wrangler.jsonc`. The generated Worker bundle runs unchanged, including its public fetch handler, site gate, application router, scheduled handler and real background DO alarms. Static assets are bound to `public`. Gate credentials are generated in memory using the local-only password `classroom-demo-local-only`; private `.dev.vars`, accounts and local application databases are not read or copied. All outbound Worker requests are rejected and asserted absent.

The first scenario signs in through the shared gate, registers via HTTP, creates a practice match, evicts its real coordinator, observes further alarm progress, disposes the entire Miniflare/workerd runtime, and starts a fresh runtime against the same persistent files. It waits for completion using only D1 reads. It does not dispatch cron or call `start()` to rescue the restart.

The second scenario uses the actual D1 adapter only to construct an active match without scheduling its coordinator, representing a crash after activation but before `start()`. It asserts that the match stays unchanged and has no coordinator, then dispatches the genuine scheduled event through Miniflare's Worker fetcher. Real alarms must complete the match with no HTTP requests. Repeated scheduled delivery must remain harmless.

Both scenarios assert immutable event prefixes and seat snapshots, contiguous sequences, a non-forfeit terminal result, exactly one result event matching the persisted match, final board/result agreement through the public replay route, and no post-completion writes. Polling has bounded deadlines with the last persisted state reported on failure; temporary state and workerd are disposed even when assertions fail.

This proves local workerd eviction and graceful runtime restart recovery, plus explicit delivery of the scheduled handler. It does not simulate an OS kill mid-write, verify production cron delivery, or prove Cloudflare production quotas. The browser suite covers the broader HTTP journeys.
