import { describe, expect, it } from "vitest";
import { accessPage } from "../../src/http/access-page.ts";

describe("private demo access page", () => {
  it("uses the existing shell, styles and theme without exposing account navigation", () => {
    const html = accessPage();
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('<title>Private demo · BattleAI</title>');
    expect(html).toContain('href="/app.css"');
    expect(html).toContain('src="/theme.js"');
    expect(html).toContain('href="/fonts/geist-400.woff2"');
    expect(html).toContain('class="auth-layout"');
    expect(html).toContain('class="auth-form"');
    const header = html.match(/<header\b[^>]*>([\s\S]*?)<\/header>/)![1];
    expect([...header.matchAll(/<a\b[^>]*href="([^"]+)"/g)].map(match => match[1])).toEqual(["/"]);
    expect(header).toContain("BattleAI");
    expect(header).toContain('id="theme-toggle"');
    expect(html).not.toMatch(/(?:href|action)="\/(?:login|register|logout|agent|matches|rankings)/);
    expect(html).not.toContain('src="/client.js"');
  });

  it("provides a keyboard-accessible native password form with the invitation help", () => {
    const html = accessPage();
    expect(html).toContain('href="#main">Skip to content</a>');
    expect(html).toContain('<main id="main" class="container" tabindex="-1">');
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(html).toContain('class="page-title">Private demo</h1>');
    expect(html).toContain('id="access-help" class="body">Enter the access password provided with your invitation.</p>');
    expect(html).toContain('<form class="form" method="post" action="/site-access">');
    expect(html).toContain('<label class="field" for="access-password"><span class="label-caps">Access password</span>');
    expect(html).toContain('<input id="access-password" name="password" type="password" autocomplete="current-password" required aria-describedby="access-help">');
    expect(html).toContain('type="submit">Unlock demo</button>');
    expect(html).toContain('<input type="hidden" name="next" value="/">');
    expect(html.match(/<input\b/g)).toHaveLength(2);
    expect(html).not.toMatch(/aria-invalid|role="alert"|\bplaceholder=|\bautofocus/);
  });

  it("announces and associates errors without retaining the password or permitting markup injection", () => {
    const html = accessPage("/matches/invitation", 'Wrong <password> & "try" \'again\'. </p><script>alert(1)</script>');
    expect(html).toContain('<p id="access-error" class="error" role="alert">Wrong &lt;password&gt; &amp; &quot;try&quot; &#39;again&#39;. &lt;/p&gt;&lt;script&gt;alert(1)&lt;/script&gt;</p>');
    expect(html).toContain('aria-describedby="access-help access-error" aria-invalid="true"');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html.match(/<input\b[^>]*name="password"[^>]*>/)![0]).not.toMatch(/\bvalue=/);
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
    expect(new Set(ids).size).toBe(ids.length);
    for (const match of html.matchAll(/aria-(?:describedby|labelledby)="([^"]+)"/g)) {
      for (const id of match[1].split(" ")) expect(ids).toContain(id);
    }
  });

  it("preserves the next destination as escaped hidden data", () => {
    const html = accessPage('/matches/invitation?x="/><script>alert(1)</script>&y=\'next\'');
    expect(html).toContain('<input type="hidden" name="next" value="/matches/invitation?x=&quot;/&gt;&lt;script&gt;alert(1)&lt;/script&gt;&amp;y=&#39;next&#39;">');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html.match(/<form\b/g)).toHaveLength(1);
    expect(html.match(/type="password"/g)).toHaveLength(1);
  });
});
