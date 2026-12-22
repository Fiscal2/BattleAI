# Cloudflare free demo deployment

## Objective and constraints

User authorized migrating BattleAI to Cloudflare's free services and a clearly identified deterministic demo with no paid model requests. Preserve all four games, accounts, agent editing/presets/history, match invitations/practice/rematches, live activity, replay, coaching notes, rankings, themes, keyboard workflows and existing Castling styling. The site must operate independently of the developer's computer. The user subsequently requested a shared-password gate so the professor does not need an email invitation, and explicitly confirmed Workers Free. Do not enable paid plans, provision billable services, expose local private data, or merge existing PRs without authorization.

Starting revision: `f740a07e01af9a3bd43280d984bb970f3b8887b0`, branch `codex/coaching-tools`. Migration branch: `codex/cloudflare-free-demo`. PRs #6–#8 remain open; this work depends on #8 and must be retargeted after that stack merges. Untracked `.agents/`, `output/`, and `tmp/` are unrelated and must remain untouched.

## Implementation and acceptance

| Criterion | Entry point / change | Verification | Evidence / gap |
| --- | --- | --- | --- |
| Free standalone hosting | Worker, static assets, D1, SQLite-backed per-match Durable Objects; no model/AI binding | Dry-run bundle; confirm account free plan before deployment; public smoke | Workers Free confirmed by user; live deployment and smoke passed |
| Existing behavior preserved | Async storage contract used by HTTP and runner; local SQLite remains supported | Existing unit/integration and browser suites | 408 unit/integration tests and 50 original browser cases passed |
| Persistent, concurrent-safe state | D1 migrations and transactional batches; one durable coordinator per match | Concurrent joins/saves, rollback, restart recovery, real local D1 | 19 real D1/recovery tests passed |
| No paid AI calls | Deterministic demo completer for both seats; clear notice on hosted pages | All four games finish, network boundary and bundle inspection | All four game journeys passed in the full 14-case Worker browser suite |
| Live updates and replay | Durable turn alarms; cursor-based event stream using persisted events | Real Worker browser journey through result and replay, Fleet visibility | Replay, notes, cursor continuity and Fleet visibility covered by Worker browser tests |
| Secure deployed accounts | Worker-compatible password hashing, secure cookies, origin validation, private response caching | Registration/login/logout, ownership, malicious origin/cookie cases | Registration/login and gate negative-path browser cases passed |
| Delivery and shutdown | Free workers.dev hostname; documented quotas/export/removal | Deployment/account verification; instructions; reviewed PR and CI | Remote D1 migrated; private Worker published; live smoke passed; PR/CI tracked below |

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

Implementation and deployment complete; PR delivery checks remain. Wrangler login succeeded with account/user read, Workers write/tail and D1 write permissions; no billing or AI scope was requested. The user confirmed Workers Free. Created only the dedicated `battleai-demo` D1 database (`60772e98-048d-4b78-9e4b-b470f777fbac`); no existing application resources changed. Production gate credentials are held outside the repository and uploaded to the dedicated Worker without entering Git.

Executed evidence so far: 408 unit/integration tests passed; 50 original Node browser tests passed; 19 real D1/recovery tests passed, including eviction/full restart and scheduled recovery without a browser. The latest focused Fetch-router/access tests passed 12 cases. Worker binding type checks and deployment dry-run passed. Dependency audit reports zero vulnerabilities. Full Worker browser suite passed 14/14. Independent review fixes were verified; committed-range assessment follows. Clef was attempted but returned unauthorized; the renewed deployment credential has no AI inference permission, and no scope/billing expansion is authorized.

Independent review found three defects: duplicate form-email/account-limit mismatch (also JSON account identity), HEAD event-stream 500, and malformed route encoding 500. All were reproduced, fixed and independently reverified; 15 focused tests passed after the fixes. Real Worker regressions are included. The final Node suite passed 50/50 and real D1/recovery suite passed 19/19. One combined local browser run lost Fleet trace artifacts when the Node suite cleaned the shared output directory; separate artifact directories now prevent that harness collision. The complete Worker suite rerun passed 14/14 in 2.5 minutes, including all four games and the three HTTP regressions.

Published to https://battleai-demo.zacharyross3.workers.dev, Worker version `92f9db09-4772-44e4-b157-c719a7664f88`. Remote migration succeeded. No paid product or inference permission was enabled. Public smoke passed: direct-link protection, wrong-password rejection, browser unlock, Secure/HttpOnly/SameSite cookie, registration, a completed practice match, historical replay, private coaching, theme persistence and logout. Verified match: `efb39404-56bb-4407-8410-6336febff619`. Two smoke-harness assertions were corrected to follow the expected coach-login redirect and await asynchronous replay; neither required a product change.

Final local gates: `npm test` 408/408; `npm run test:e2e` 50/50; `npm run test:cloudflare:storage` 19/19; `npm run test:cloudflare` 14/14; build, Worker type checks and dry-run passed; production dependency audit zero vulnerabilities. Production runtime matches implementation commit `8a3554a33f2289edbe40bb7df4e1fb8cc0c11606` (subsequent delivery-record changes do not alter the deployed code).

Remaining delivery metadata: committed-range assessment and head-specific PR CI. The branch is pushed; open the ready PR against `codex/coaching-tools` after independent review, then verify its actual head, base, conflict state and checks. CI/PR results are recorded on the PR to avoid changing the tested commit solely to record its own check result. No merge is authorized.

## Banner sizing follow-up — 2026-12-13

The user reported the demo notice was oversized. Replaced its generic panel/body styling with scoped notice styles: 12px/16px padding, 12px radius, 14px text, no paragraph margin or narrow measure, and 24px separation from page content. Copy and application behavior are unchanged.

Measured in Chromium against the previous live build: at 1440px the banner height decreased from 119.59px to 48.39px; at 390px from 151.19px to 93.17px. Both light/dark variants fit without horizontal overflow and passed axe. Screenshots are in ignored `output/cloudflare-demo/demo-banner-*.png`. The first screenshot harness sampled a theme transition; reloading the saved theme before measurement corrected that harness issue without a product change. Existing Cloudflare desktop/mobile authenticated-page browser checks passed 2/2, focused demo HTTP tests passed 12/12, build and diff checks passed. Independent review found no actionable issues. Mechanical scan reported only the existing Geist font warnings; the requested Castling typography is retained. Clef was not rerun for this trivial cosmetic adjustment; the prior authentication limitation remains. Final head-specific CI is tracked in PR #9.

## Dropdown and spacing follow-up — 2026-12-13

The user reported the Rankings dropdown arrow was too close to its pill edge and requested a site-wide spacing pass. Source inventory found two selects: Rankings and replay speed. Both now use the same decorative SVG chevron with a 16px inset and 40px reserved text space, while preserving native select behavior and labels. Rankings keeps its original explicit Game label after an initial wrapping-label variant failed the existing label-based E2E selectors.

A bounded browser pass covered Agent, version history, Matches, Rankings, completed replay, coaching notes, login and registration at 320/390/768/1440px. It reproduced a 4px Rankings form overflow at 320px; wrapping controls resolve it. Invitation text at 481px was squeezed to 126.7px wide and 142.8px tall; stacking the actions at the existing 760px breakpoint gives it 441px and 47.6px. Mobile pagination labels can wrap without clipping long page numbers; activity cards use the intended 10px mobile gap in their actual inner grid. No additional document overflow remained in the 32 route/viewport checks. Screenshots are in ignored `output/spacing/`.

The existing Rankings browser test now checks every option’s arrow inset, text clearance, hit target and accessible name/focus at desktop, phone and 320px widths. Replay spacing assertions remain intact with the shared icon selector. Unit suite: 408 passed; the full E2E suite passed 50/50 after the label correction. A final 320px header check found the theme button wrapping alone; reducing the mobile navigation gap from 12px to 8px preserves button sizes and keeps it beside logout. Both affected navigation/dropdown/replay tests passed again after that one-line adjustment. Head-specific CI is tracked in PR #9. Independent source review found no actionable issues. Mechanical scan reported only pre-existing Geist warnings; Castling typography remains unchanged. Clef remains unavailable under the current credential's lack of AI scope; no new permissions or paid calls were introduced.

The first spacing CI run passed 408 unit tests and 49/50 browser tests; the new 320px header assertion exposed a remaining cross-platform wrap. The final correction groups logout/theme controls so they wrap together rather than relying on a near-exact sum of text widths. Regression coverage now includes 305px and waits for fonts before measuring. Live dropdown verification passed 16 control/viewport/theme combinations, with all options, native keyboard type-ahead/Tab, no document overflow, and axe checks at desktop/phone widths. Native popup arrow-key automation was inert in an unstyled baseline on this macOS headless harness as well; no custom keyboard behavior was introduced.

The grouped-control correction passed independent review and the full 50-test browser suite, including 305/320px navigation, both themes, logout, blocked/missing theme scripts and no-JavaScript flows. CI is rerun on the corrected head; the previous failure is retained as evidence, not waived.

## Styled open menus follow-up — 2026-12-13

The user clarified that the opened menus must use Castling styling as well as the closed pills. Enhance both existing selects (Rankings game and replay speed) with one deferred, dependency-free browser component. Keep the native select as the submitted/replay value source and as the visible fallback when JavaScript or the enhancement asset is unavailable. The Agent preset choices are already styled radios and remain unchanged.

Acceptance: opaque themed menu surfaces, rounded options, selection checkmarks, inset chevrons, keyboard exploration/commit/cancel/type-ahead, touch selection, explicit filter submission and unchanged replay integration. Position menus within the viewport and flip upward when necessary. Preserve labels, focus and native fallback; serve the same asset from Node and Cloudflare. No database, authorization, billing or provider behavior changes.

Plan audit: avoid styling only the native closed control again; avoid a framework dependency for two short menus. New keyboard behavior follows the [WAI-ARIA select-only combobox pattern](https://www.w3.org/WAI/ARIA/apg/patterns/combobox/examples/combobox-select-only/). Test actual form navigation and replay, open-menu axe scans in both themes, mobile layout, keyboard cancellation and missing-script fallback. Automated semantics checks do not replace manual assistive-technology testing.

Implementation: `src/web/select.ts`, shared page markup, CSS and Node/Worker asset routes/build commands. A single fixed-position listbox keeps focus on its combobox and synchronizes the original select through normal input/change events. No-JavaScript behavior is retained. Validation/review/deployment results are recorded below and on PR #9 when complete.

Independent review reproduced WebKit touch activation being suppressed by pointerdown cancellation and pointer opening failing to focus the combobox. Both are fixed: focus explicitly on opening, and cancel compatibility mousedown rather than pointerdown to preserve touch clicks. The reviewer reverified both controls in Chromium/WebKit and mobile WebKit with no remaining findings. Regression coverage includes pointer-open focus/Escape and actual touch selection; CI now runs the focused WebKit suite with separate artifacts. macOS WebKit's default Option-Tab convention is reflected in the test; native tab navigation is not overridden.

Local checks: 408 unit/integration, 57 Chromium browser, 7 focused WebKit browser, 19 D1/recovery and 14 Worker browser tests passed; build, Worker types/dry-run and whitespace checks passed. Open menus passed axe in both themes at 320/1440px in Chromium and WebKit. Desktop/mobile screenshots were inspected in one batched pass; Castling surfaces, font and spacing are retained. Mechanical detection reported only existing Geist warnings. Physical-device and screen-reader testing remain unverified. Clef remains unavailable because the existing credential lacks AI scope; no new scope or paid call was introduced. Publication and head-specific CI results are tracked in PR #9.

## Match recovery without idle scans · 2026-12-22

Remove the minute cron while keeping games independent of browser traffic. Arm a per-match startup alarm before practice creation or a valid join, limit admission in the D1 batch to the first 30 seconds, and advance the alarm on commit. An interrupted start recovers after about a minute. Clear the alarm and coordinator storage after completion or abandoned activation. Existing waiting invitations stay idle until a join attempt. Check for active matches before switching over and verify Cloudflare's schedule list after deployment.

Independent review identified stale wake-ups, late commits and abandoned startup state. The guarded deadline and cleanup address all three. Local checks passed with 545 unit/integration, 59 Chromium, 7 WebKit, 27 Cloudflare storage/recovery and 14 Worker browser tests. Recovery tests include a joined match and a practice match that finish after restart with no post-commit start or browser requests. Worker type checks and dry run passed. The Clef review request returned HTTP 401. No permissions changed.
