import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'vitest';
import { openD1Store } from '../../src/store/d1.ts';
import { recoveryHarness, persisted, sitePassword, waitFor } from './recovery-harness.mjs';

async function enterSite(harness) {
  const denied = await harness.request('/matches');
  assert.equal(denied.status, 303, 'The actual Worker entry must enforce the shared site gate');
  assert.match(denied.headers.get('location'), /^\/site-access\?/);
  await denied.arrayBuffer();
  const rejected = await harness.request('/site-access', { password: 'incorrect-local-password' });
  assert.equal(rejected.status, 401);
  await rejected.arrayBuffer();
  const admitted = await harness.request('/site-access', { password: sitePassword });
  assert.equal(admitted.status, 303, await admitted.text());
  assert.match(admitted.headers.get('set-cookie'), /site_access=.*HttpOnly/);
}

function assertCompleted(before, after) {
  assert.equal(after.match.status, 'finished');
  assert.ok(['draw', 'decided'].includes(after.match.result), 'A demo model must complete without forfeiting');
  assert.equal(after.match.forfeit_cause, '');
  assert.ok(after.match.ended_at);
  assert.deepEqual(after.events.slice(0, before.events.length), before.events, 'Recovery must preserve the committed event prefix');
  assert.deepEqual(after.seats, before.seats, 'Recovery must preserve the frozen coaching snapshots');
  assert.deepEqual(after.events.map(event => event.seq), after.events.map((_, i) => i + 1));
  const actions = after.events.filter(event => event.type === 'action');
  assert.ok(actions.length > before.events.filter(event => event.type === 'action').length);
  const results = after.events.filter(event => event.type === 'result');
  assert.equal(results.length, 1, 'Exactly one terminal event must survive replay and retries');
  assert.equal(after.events.at(-1).type, 'result');
  assert.deepEqual(JSON.parse(results[0].payload_json), {
    result: after.match.result, winnerSeat: after.match.winner_seat,
    forfeitSeat: null, forfeitCause: '',
  });
}

async function assertServedFinalPosition(harness, state) {
  const response = await harness.request(`/matches/${state.match.id}/position?seq=${state.events.at(-1).seq}`);
  assert.equal(response.status, 200, await response.clone().text());
  const position = await response.json();
  assert.notEqual(position.view.outcome, 'ongoing', 'The genuine Worker replay route must serve a terminal board');
  assert.equal(position.result.result, state.match.result);
  assert.equal(position.result.winnerSeat, state.match.winner_seat);
  assert.equal(position.view.outcome === 'draw' ? null : position.view.outcome.winner, state.match.winner_seat);
}

// No app.inject, direct playTurn, manually fired alarms, browser, or SSE connection.
test('a gated HTTP-created match survives DO eviction and a complete workerd restart without browser traffic', { timeout: 60_000 }, async t => {
  const harness = await recoveryHarness();
  t.onTestFinished(() => harness.close());
  await enterSite(harness);
  const registered = await harness.request('/register', {
    email: `recovery-${randomUUID()}@example.test`, displayName: 'Recovery coach', password: 'Recovery-local-password-2026!',
  });
  assert.equal(registered.status, 303, await registered.text());
  assert.match(registered.headers.get('set-cookie'), /(?:^|[, ])session=/);
  const created = await harness.request('/matches', { gameId: 'four', mode: 'practice' });
  assert.equal(created.status, 303, await created.text());
  const location = created.headers.get('location');
  assert.match(location, /^\/matches\/[0-9a-f-]{36}$/);
  const matchId = location.split('/').at(-1);
  const stoppedHttpAt = harness.httpRequests;
  const beforeEviction = await waitFor('first persisted action', () => persisted(harness, matchId),
    state => state.match.status === 'active' && state.events.some(event => event.type === 'action'));
  await harness.evict(matchId);
  const beforeRestart = await waitFor('alarm progress after object eviction', () => persisted(harness, matchId),
    state => state.match.status === 'active' && state.events.length > beforeEviction.events.length);
  assert.deepEqual(beforeRestart.events.slice(0, beforeEviction.events.length), beforeEviction.events);
  assert.equal(harness.generation, 1);
  await harness.restart(); // Disposes workerd, then starts a new instance on the same persisted D1/DO files.
  assert.equal(harness.generation, 2);
  const finished = await waitFor('persisted alarm completes after restart', () => persisted(harness, matchId), state => state.match.status === 'finished');
  assert.equal(harness.httpRequests, stoppedHttpAt, 'Recovery must happen without HTTP traffic that could call start()');
  assertCompleted(beforeRestart, finished);
  await assertServedFinalPosition(harness, finished);
  await (await harness.coordinator(matchId)).start(matchId); // Simulate a late reconnect.
  await delay(750);
  assert.deepEqual(await persisted(harness, matchId), finished);
  console.info(`eviction/restart recovered ${matchId}: ${beforeRestart.events.length} -> ${finished.events.length} persisted events; one result`);
});

test('prepared alarms recover practice and joined matches if the request dies after D1 activation', { timeout: 100_000 }, async t => {
  const harness = await recoveryHarness();
  t.onTestFinished(() => harness.close());
  const db = await harness.database();
  const store = openD1Store(db.withSession('first-primary'), async id => (await harness.coordinator(id)).prepare(id));
  const coach = await store.createCoach({ email: `gap-${randomUUID()}@example.test`, displayName: 'Unscheduled coach', passwordHash: 'unused-fixture' });
  const guest = await store.createCoach({ email: `guest-${randomUUID()}@example.test`, displayName: 'Guest', passwordHash: 'unused-fixture' });
  const ranked = await store.createMatch(coach.id, 'tictactoe');
  assert.equal((await store.joinMatch(ranked.id, coach.id)).ok, false);
  assert.deepEqual(await harness.coordinators(), [], 'An unjoined invitation needs no coordinator');
  assert.equal((await store.joinMatch(ranked.id, guest.id)).ok, true);
  const practice = await store.createPracticeMatch(coach.id, 'tictactoe');
  const matches = await Promise.all([ranked, practice].map(m => persisted(harness, m.id)));
  assert.equal((await harness.coordinators()).length, 2);
  const abandoned = await store.createMatch(coach.id, 'tictactoe');
  const coordinator = await harness.coordinator(abandoned.id);
  const deadline = await coordinator.prepare(abandoned.id);
  assert.ok(deadline > Date.now());
  assert.equal(await coordinator.prepare(abandoned.id), deadline, 'Contending joins share the fallback');
  // Neither activation gets the normal post-commit start() call.
  await harness.restart();
  await delay(750);
  for (const before of matches) {
    assert.equal(before.match.status, 'active');
    assert.deepEqual(before.events.map(event => event.type), ['seated', 'seated']);
    assert.deepEqual(await persisted(harness, before.match.id), before);
  }
  const completed = await Promise.all(matches.map(before =>
    waitFor('startup fallback completes match', () => persisted(harness, before.match.id), state => state.match.status === 'finished', 90_000)));
  assert.equal(harness.httpRequests, 0, 'No browser or HTTP request participated in recovery');
  const retry = await harness.coordinator(abandoned.id);
  assert.ok(await retry.prepare(abandoned.id) > Date.now(), 'An abandoned join must allow a fresh attempt after cleanup');
  await enterSite(harness);
  for (const [i, finished] of completed.entries()) {
    assertCompleted(matches[i], finished);
    await assertServedFinalPosition(harness, finished);
    assert.deepEqual(await persisted(harness, finished.match.id), finished);
  }
});
