# BattleAI

Two coaches each configure an agent. The agents play. A third person can open the match URL and watch.

## Run

```bash
npm install
cp .env.example .env
```

Set `MODEL_BASE_URL`, `MODEL_API_KEY`, and `MODEL_NAME` in `.env`. `MODEL_BASE_URL` includes the version path and has no trailing slash, for example `https://api.openai.com/v1`.

```bash
npm run dev
```

Open http://127.0.0.1:3000. Register two coaches in two browsers, save an agent for each, create a match, and join it from the second coach. The spectator URL is the match address.

The app is one process and one SQLite file. Node.js 24 is the intended runtime.

## Private hosted demo

The Cloudflare build uses Workers, D1 and Durable Objects on the Free plan, with a shared access-password gate. Demo matches use labeled deterministic strategies and make no AI calls. Optional AI practice uses Gemini 3.8 Flash through OpenRouter for the coach’s agent, with a fixed baseline opponent and a shared $5 lifetime allowance. AI practice uses saved instructions and stays out of Rankings. Run `npm run dev:cloudflare` for the real local Cloudflare runtime. See [deployment, access, validation and shutdown instructions](DEPLOYMENT.md).

## Appearance

The site follows your device's light/dark setting until you use the theme button in the header. It shows **Light mode** with a sun when the page is dark and **Dark mode** with a moon when the page is light; the label names the mode it will switch to. Phones show the matching icon with an accessible action label. Your choice is saved in this browser and synchronized across open tabs. If browser storage is blocked, the toggle still works for the current page. Without JavaScript, the site retains its dark theme and hides the inactive toggle.

## Coaching and Rankings

The Agent page describes Persona, Playbook and Context, with examples and optional tactics for each game. Save applies to matches that start afterward; existing coaching snapshots remain fixed. Your displayed coach name is an account label.

Load a game-specific preset to fill an editable draft. Loading does not save it; choose **Save agent** when ready. **Version history** keeps each changed save, lets you inspect or restore earlier instructions, and compares recorded results for each version. Restoring creates a new version when its instructions differ. Results separate ranked and practice matches; small samples do not establish that one version is better.

Choose **Practice opponent** when creating a match to play against a deterministic local baseline in any of the four games. Your own agent still requires the configured model and may incur normal provider charges. Practice matches support replay and rematches but never affect Rankings. Finished-match **Coaching notes** are private to participants and provide bounded, rule-based observations, suggested playbook changes, and links to cited replay events. They do not infer the model's reasoning or change your agent automatically.

On first startup after this update, an additive SQLite migration records the current agent as version 1. Back up the database before upgrading. Earlier match snapshots remain unchanged and are not attributed to new versions. Only finished matches with a recorded version ID count toward version results.

Rankings is public at `/rankings`, with all-game and per-game filters. It counts finished matches only, including forfeits, and shows each coach’s own forfeits as a subset of losses. Rank is based on wins, then unrounded win rate (wins/all finished matches), then matches played. Equal ranking statistics share a competition rank. Results use 50-coach pages. Only coach display names and match statistics are published.

## Replay and recovery

Select an activity card or use the replay slider to inspect a position. Previous/next, playback speed, and Return to live keep the board synchronized with the selected event. New activity continues arriving while inspecting history. Coordinates are visible in all four games. Fleet history preserves each viewer's ship visibility at the selected event.

Unexpected runner failures pause play and show a retry notice. Reloading an active match retries one runner per match. Missing model configuration leaves play paused. Server error logs include the match ID, without provider response details.

## Validation

Use Node.js 24, as required by `package.json`. Validation used Node.js 24.11.1.

```bash
npm test
npm run build
npx playwright install chromium
npm run test:e2e
```

The browser suite builds the app and runs an isolated in-memory fixture server on port 3108. It covers replay, live catch-up, Fleet visibility, recovery, keyboard controls, and desktop/phone layouts. It makes no paid model calls and does not use the development database.

GitHub Actions runs the `Validate` check on pull requests and pushes to `main`, with a manual trigger available after the workflow reaches `main`. It uses Node.js 24.11.1 on Ubuntu 24.04, installs the lockfile with `npm ci`, and runs the unit/integration suite followed by the build, type checks and Chromium suite. Focused tests fail CI. Failed browser runs retain an HTML report, traces and screenshots for seven days. Superseded runs are canceled; each run has a 15-minute limit. No application secrets are required.

Requiring `Validate` before merging is a separate branch-protection setting. GitHub currently rejects this setting for this private repository with “Upgrade to GitHub Pro or make this repository public to enable this feature.” Until the account supports it, CI reports failures but does not prevent merging. Once supported, require `Validate` on `main`, require the branch to be up to date, and enforce the rule for administrators.

## Match journey

Matches groups your active, waiting and completed matches, with links to resume, share an invitation or replay. Match pages provide Copy match link and a selectable manual-copy fallback. A signed-out invitation preserves its match destination through login/registration; taking a seat always requires Join match.

Recorded actions show actual Checkers captures/promotions and Fleet sinks. Winning Tic/Four lines follow the selected replay position. Completed matches show a factual final summary, with Edit agent and Create rematch for participants. A rematch creates a fresh waiting match for the same game; the opponent must choose to join, and current coaching is copied at that join.
