import { brandGraphic, gameGraphic } from "./graphics.js";
import { escapeHtml } from "./page.js";

export function accessPage(next: string = "/", error: string = ""): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Private demo · BattleAI</title>
  <meta name="theme-color" content="#0a0a0a">
  <script src="/theme.js"></script>
  <link rel="preload" href="/fonts/geist-400.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="/app.css">
</head>
<body>
  <a class="skip-link" href="#main">Skip to content</a>
  <header class="top">
    <a class="brand-name" href="/">${brandGraphic}<span>BattleAI</span></a>
    <div class="nav-actions">
      <button id="theme-toggle" class="pill pill-ghost theme-toggle" type="button" hidden><svg class="theme-icon-dark" viewBox="0 0 20 20" aria-hidden="true"><path d="M17 11A7 7 0 0 1 9 3a7 7 0 1 0 8 8Z"/></svg><svg class="theme-icon-light" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="3.5"/><path d="M10 1v2m0 14v2M1 10h2m14 0h2M3.6 3.6 5 5m10 10 1.4 1.4M3.6 16.4 5 15M15 5l1.4-1.4"/></svg><span>Light mode</span></button>
    </div>
  </header>
  <main id="main" class="container" tabindex="-1">
    <div class="auth-layout">
      <section class="auth-intro" aria-labelledby="access-heading">
        <div class="arena-diagram" aria-hidden="true">${gameGraphic("tictactoe")}${gameGraphic("four")}${gameGraphic("checkers")}${gameGraphic("fleet")}</div>
        <h1 id="access-heading" class="page-title">Private demo</h1>
        <p id="access-help" class="body">Enter the access password provided with your invitation.</p>
      </section>
      <section class="auth-form" aria-labelledby="access-form-heading">
        <h2 id="access-form-heading" class="section-title">Enter the demo</h2>
        <form class="form" method="post" action="/site-access">
          <input type="hidden" name="next" value="${escapeHtml(next)}">
          ${error ? `<p id="access-error" class="error" role="alert">${escapeHtml(error)}</p>` : ""}
          <label class="field" for="access-password"><span class="label-caps">Access password</span>
            <input id="access-password" name="password" type="password" autocomplete="current-password" required aria-describedby="access-help${error ? " access-error" : ""}"${error ? ' aria-invalid="true"' : ""}>
          </label>
          <button class="pill pill-primary" type="submit">Unlock demo</button>
        </form>
      </section>
    </div>
  </main>
</body>
</html>`;
}
