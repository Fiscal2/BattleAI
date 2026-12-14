# Optional OpenRouter AI practice

## Objective and authorization

Add one explicit AI practice mode to the password-protected Cloudflare classroom site. Preserve default deterministic demo matches and simulated rankings. User approved a low-cost paid OpenRouter model with **$5 maximum total spend**, and asked for a place to paste a dedicated key. Wrangler's masked `secret put OPENROUTER_API_KEY` prompt was opened in Terminal. No key goes in chat, source, browser storage or test fixtures. No hosting-plan change is authorized.

Branch `codex/openrouter-ai-practice` starts at `7ccf7502599aaef819e1500e4801a68a8342597b`, depends on the existing #9 hosting branch. Unrelated `.agents/`, `output/`, `tmp/` remain untouched.

## Acceptance and decisions

| Criterion | Implementation | Verification |
| --- | --- | --- |
| Explicit AI opt-in | AI practice radio alongside existing choices; defaults stay demo; only the coach's seat calls a model | Real form creation, persisted engine, frozen coaching prompt, baseline opponent |
| Honest labels/history | Persist engine per match; label AI practice separately from simulated matches, preserve on rematch | HTTP and browser assertions, old/new database migration cases |
| $5 cap | Require dedicated OpenRouter key's non-resetting limit >0 and <=$5 before every call; reject missing/unlimited/recurring/empty budgets | Provider fixtures and live configured-key check without disclosing key |
| Bounded app usage | Atomic D1 request admission: 1,000 requests lifetime across all AI matches, 160 per match, conservative dollar reservations totaling at most $5 before network; cap prompt bytes and output tokens, restrict provider pricing | Concurrent admission, restarts, retries consume allowance, no calls on denial |
| Efficient fixed model | `google/gemini-3.8-flash`; no UI model selector, external keys or silent model fallback | Request contract and one bounded live match |
| Default demo preserved | Existing deterministic mode makes no provider requests, including ranked play | Existing all-game/Worker suites; explicit negative control |
| Failure behavior | Existing bounded retries/forfeit path; provider/limit failures do not silently switch to demo | Bad key/credit exhaustion/timeout/invalid output fixtures and UI disclosure |
| Delivery | Reviewed implementation, full gates, focused ready PR, green head-specific CI, additive migration and existing Worker deployment | Record actual results; no stack merge authorized |

## Plan audit

Persist engine instead of globally toggling all existing matches to AI. The local Node adapter keeps its existing model behavior; legacy Worker matches migrate as demo. AI is restricted to unranked practice, so simulated rankings stay comparable. Rematches retain engine and need fresh availability checks. The browser never controls provider URL/model/credentials. Key validation is read-only and must fail closed before paid inference. App request admission is one atomic insert, shared across coordinators, and is never refunded on retries/timeouts; this bounds requests even if the provider response is lost. Prompt/output limits and provider maximum prices conservatively bound each admitted request; OpenRouter's dedicated key limit supplies the actual spending boundary. No budget reset mechanism is exposed.

Durable alarms must not overlap slow model calls or switch engine after restart. Existing per-match coordinator ownership remains; inspect runtime concurrency and recovery after external I/O. Test the public route through durable execution to final result, rather than only the provider helper.

## Sources

- https://openrouter.ai/google/gemini-3.8-flash — standard input/output pricing and model identifier.
- https://openrouter.ai/docs/api/api-reference/api-keys/get-current-key — current-key limit, remaining credit and reset fields.
- https://openrouter.ai/docs/api/api-reference/chat/create-a-chat-completion — chat completion request contract.

## Execution

Implemented and independently reviewed the provider, persistence and application integration. Review fixes include workerd-compatible redirect rejection; app allowance checks before creation/rematch; typed budget stops through result/replay/coaching; engine-labeled recent results; and a disclosure that version totals mix demo and AI samples.

Local verification: 537 unit/integration tests, 59 Node browser tests, 7 WebKit dropdown tests and 14 real Worker browser tests passed. The Worker dry-run and Node/web/Worker type checks passed. The full real D1/recovery suite passed all 27 tests, including 8 AI integration cases. Clef was attempted but unavailable (HTTP 401 under the existing OAuth authorization); independent reviews and executable checks remain the evidence. No new authorization scopes or paid infrastructure were enabled.

The existing Worker was renamed in place from `battleai-demo` to `battleai`, preserving identity `0eb2d3fdb082487b97f72cfcd39a6868`, all three secret names, and the existing D1 database. New address: https://battleai.zacharyross3.workers.dev. The additive remote migration `0002_ai_practice.sql` applied successfully before code publication. New-host cookies require unlocking/signing in again.

Plan audit resolved: also cap provider per-request fees at zero and require parameter support; include retry messages in prompt bounds. Expected provider/admission errors return typed failures. Apply migration before deployment; never roll back to the old demo-only coordinator while AI matches are active. Recovery fixtures load additive ALTER/CREATE migrations. Cloudflare documents that only one alarm runs per object, so no network-duration lock is introduced.


## Live delivery evidence

Deployed Worker version `6e8e4a1a-6dbc-421c-8a70-acee4ca3921b`. A fresh review coach unlocked the existing gate, registered, saved a custom persona/playbook/context, selected AI practice through the real form and completed tic-tac-toe as a draw with no forfeit. Match: https://battleai.zacharyross3.workers.dev/matches/2dc20a30-ce01-470a-9063-c5edb48ec636.

The first AI move was `r3c3`, as explicitly requested in its saved playbook. D1 contains four AI request reservations totaling **59,424 microUSD ($0.059424 reserved, not actual billed spend)** and a terminal draw after nine legal moves. Replay seeking and return-to-latest, coaching notes, engine labels and match discovery passed in the live browser. Creation and result pages passed axe and overflow checks on desktop dark and mobile light; screenshots are local in `output/ai-practice/`.

Source delivery is a ready stacked PR against `codex/cloudflare-free-demo` (#9), with head-specific CI and mergeability verified on GitHub before final handoff. No merge is authorized. Live AI validation covered tic-tac-toe; other games retain automated rules/demo coverage rather than an unverified claim of paid model performance.
