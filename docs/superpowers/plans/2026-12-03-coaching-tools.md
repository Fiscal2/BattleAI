# Coaching tools

Source: December 3 request to implement practice opponents, game-specific presets, factual post-match coaching notes, and agent version history. Base `0cd0b73` (PR #7, depending on #6). Preserve Castling typography, surfaces, responsive layouts, both themes, keyboard behavior and Fleet visibility. No hosting changes or paid model calls during validation.

| Acceptance | Entry point and implementation | Required verification |
| --- | --- | --- |
| Practice opponents in all four games | Match creation starts an active match against a built-in baseline opponent; the user's agent still uses the configured model | Legal bot actions, normal human completion, full match completion, missing-model handling, rematch, replay, exclusion from rankings |
| Editable game-specific presets | Agent page loads a preset into a draft, then explicit Save creates a version | All four presets, unsaved vs saved state, existing instructions preserved until Save, invalid selection |
| Grounded coaching notes | Participant-only finished-match review; deterministic analysis of recorded actions, event links, specific suggested playbook lines | Known tactical mistake and counterexample, all games, provider failures, no hidden Fleet data, no auto-save |
| Version history and comparison | Immutable revisions, restore as new revision, per-version ranked/practice result counts | Old database migration/reopen, ownership, unchanged saves, frozen snapshots, old unattributed matches, compare rows and restore workflow |

## Decisions and plan audit

- Practice is explicitly unranked. The built-in opponent has no login/account and cannot enter Rankings. It sees only its legal actions and seat-visible observation. The user's configured model remains responsible for interpreting their persona/playbook/context.
- Coaching notes are bounded rule-based analysis, not claims about the model's reasoning or comprehensive strategic strength. They separate verified tactical observations from suggestions and require no second model call.
- Version 1 represents an existing agent at migration time. Older match snapshots stay unchanged and are not retroactively attributed. Only finished matches with an explicit version ID contribute to revision results; practice and ranked samples are separate.
- Preset loading does not save or delete a revision. Restoring changes future matches only. History is private to its coach even though existing match snapshots remain public by design.
- Migrations are additive and idempotent. Back up the SQLite file before deployment; no destructive migration or database replacement.
- New HTTP forms/actions require existing authentication and owner checks. Keep output escaped, use bounded pagination, and exercise production entry points with disposable fixtures.

## Execution and delivery

Implemented all four features. Store, practice runner, coaching analysis and integration tests had disjoint implementation owners; primary implementation owns HTTP/pages/styles and integration. A separate reviewer examined all 23 changed files at implementation commit `90bd2c6` and found no actionable issues. The review packet and assessment are local at `/private/tmp/battleai-coaching-review-v1/`; they include per-file evidence and actual checks. Final documentation is reviewed separately in the refreshed packet.

Validation on Node 24.11.1:

- `npm test`: 339 passed, including independent reviewer rerun.
- `npm run build`: server/client type checks and both browser bundles passed.
- `npm run test:e2e`: 50 passed after the picker follow-up. Covers all four full practice matches and rematches, keyboard preset/save/restore, no-JavaScript preset loading/saving, immutable snapshots, pagination, notes-to-replay jumps, malformed replay sequences, and existing adjacent journeys.
- New pages passed axe and viewport checks in light/dark themes at 1440px and 390px. These are local automated checks, not a new public PageSpeed score or comprehensive accessibility certification.
- Eight refreshed screenshots captured in `output/coaching-tools/`: presets, practice setup, notes and history, including phone layouts and the replacement picker. The new light/dark picker and full editor captures were inspected after the follow-up; other screens were unchanged. Artifacts are local and excluded from the PR. The design detector flagged only incumbent Geist typography, retained to meet the Castling requirement.
- `git diff --check`: passed. Initial integration failures were stale button/mode expectations and an overstrict citation assertion; corrected tests retain explicit contract checks.
- Clef review was attempted but authentication requires renewal of the existing Cloudflare login. No advisory inference completed. The review checker reports complete independent coverage/no open findings but cannot mark readiness while this check is unavailable.

The local UI runs on port 3001 with the existing signed-in development account and database. A SQLite backup was taken before startup/migration. The environment has no configured model, so live practice correctly requires configuration. Browser validation used disposable fixtures and no paid calls. The fixture server was stopped after captures.

The dependency PRs remain unmerged: this feature targets `codex/light-mode` (#7), which targets the accessibility branch (#6). After dependencies land, retarget to main and recheck the diff, ancestry, conflicts and CI. No merge is authorized here. No external deployment or live provider validation was performed.

## Preset picker follow-up

The user reported that the browser-native dropdown popup did not fit the design. Replaced it with four compact, themed native radio choices: game and strategy on separate lines, clear checked/focus states, and no popup or new JavaScript. Arrow keys select options; loading still creates an unsaved draft and Save remains explicit. Forced-colors mode restores the browser's native radio appearance. Independent review checked accessible names, keyboard selection/focus and forced colors without actionable findings.

The first new no-JavaScript test timed out because its nested locator searched for the parent group inside a label. Replaced that locator with the visible native radio's `check()` action; the full 50-test suite then passed. Unit/integration tests remained 339 passed and build/type checks passed. PR #8 is open; the original `d16015b` head passed GitHub CI before this follow-up. The final revised head must pass CI before handoff. Clef authentication remains unavailable.
