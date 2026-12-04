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

In progress. Store, practice runner and analysis modules have disjoint implementation owners; primary implementation owns HTTP/pages/styles and integration. Required gates: full unit/integration suite, build/type checks, Chromium journeys and axe in both themes, independent all-file review and focused Clef. Commit/push a completed PR only after checks; verify actual head and CI. Dependency PRs remain unmerged; retarget to main after dependencies land, with fresh diff/CI checks.
