import { randomUUID } from "node:crypto";
import { expect, test as baseTest, type APIRequestContext, type APIResponse } from "@playwright/test";

const base = "http://127.0.0.1:8787";
const test = baseTest.extend({
  extraHTTPHeaders: async ({}, use) => {
    const suffix = randomUUID().replaceAll("-", "").slice(0, 24).match(/.{4}/g)!.join(":");
    await use({ "CF-Connecting-IP": `2001:db8:${suffix}`, Origin: base });
  },
});
test.setTimeout(45_000);

test.beforeEach(async ({ request }) => {
  const access = await request.post("/site-access", {
    form: { password: "classroom-demo-local-only" }, maxRedirects: 0,
  });
  expect(access.status()).toBe(303);
});

async function register(request: APIRequestContext) {
  const email = `http-${randomUUID()}@example.test`;
  const response = await request.post("/register", {
    form: { email, displayName: "HTTP regression", password: "Correct-local-password-2026!" }, maxRedirects: 0,
  });
  expect(response.status()).toBe(303);
  return email;
}

async function expectWrongPassword(response: APIResponse) {
  expect(response.status()).toBe(200);
  expect(await response.text()).toContain("Email or password is wrong");
  expect(response.headers()["set-cookie"]).toBeUndefined();
}

test("duplicate form emails charge the final authenticated account, not rotating decoys", async ({ request }) => {
  const email = await register(request);
  // The form parser uses its final email value. Rotate the FIRST value so a
  // limiter reading the first key would mistakenly give every guess a new bucket.
  // 25 guesses exceed two 12-attempt windows even when a minute rolls over;
  // registration plus these guesses is still below the 30-request IP limit.
  const responses = await Promise.all(Array.from({ length: 25 }, () => {
    const form = new URLSearchParams();
    form.append("email", `decoy-${randomUUID()}@example.test`);
    form.append("email", email);
    form.append("password", "Wrong-local-password-2026!");
    return request.post("/login", {
      data: form.toString(), headers: { "Content-Type": "application/x-www-form-urlencoded" }, maxRedirects: 0,
    });
  }));
  expect(responses.some(response => response.status() === 200)).toBe(true);
  expect(responses.some(response => response.status() === 429)).toBe(true);
  for (const response of responses) {
    if (response.status() === 429) {
      expect(await response.text()).toBe("Too many sign-in attempts. Please try again later.");
      expect(response.headers()["retry-after"]).toBe("60");
      expect(response.headers()["set-cookie"]).toBeUndefined();
    } else {
      await expectWrongPassword(response);
    }
  }
});

test("JSON login emails have independent account buckets rather than a shared empty bucket", async ({ request }) => {
  // Unknown, unique emails avoid password hashing while still exercising the real
  // authentication route and limiter. A shared empty bucket would throttle this burst.
  const responses = await Promise.all(Array.from({ length: 25 }, () => request.post("/login", {
    data: { email: `json-${randomUUID()}@example.test`, password: "Wrong-local-password-2026!" },
    headers: { "Content-Type": "application/json" }, maxRedirects: 0,
  })));
  for (const response of responses) await expectWrongPassword(response);
});

test("HEAD returns bodyless success/not-found responses and malformed route parameters return 400", async ({ request }) => {
  await register(request);
  const created = await request.post("/matches", {
    form: { gameId: "tictactoe", mode: "ranked" }, maxRedirects: 0,
  });
  expect(created.status()).toBe(303);
  const matchPath = created.headers().location;
  const missingPath = `/matches/${randomUUID()}`;
  const cases = [
    ["/login", 200],
    ["/agent", 200],
    [matchPath, 200],
    [`${matchPath}/position?seq=1`, 200],
    [`${matchPath}/events`, 200],
    ["/missing-http-regression-route", 404],
    [missingPath, 404],
    [`${missingPath}/position?seq=0`, 404],
    [`${missingPath}/events`, 404],
  ] as const;
  for (const [path, status] of cases) {
    // HEAD on a waiting event stream must settle, not open an idle SSE pump.
    const response = await request.head(path, { maxRedirects: 0, timeout: 5_000 });
    expect(response.status(), path).toBe(status);
    expect((await response.body()).length, path).toBe(0);
    if (path === `${matchPath}/events`) {
      expect(response.headers()["content-type"]).toContain("text/event-stream");
      expect(response.headers()["cache-control"]).toContain("no-store");
    }
  }
  const malformed = await request.get("/agent/versions/%ZZ", { maxRedirects: 0 });
  expect(malformed.status()).toBe(400);
  expect((await request.get("/agent/history")).status()).toBe(200);
});
