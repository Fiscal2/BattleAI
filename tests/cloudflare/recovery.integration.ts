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
  await harness.scheduled(); // An ordinary reconciliation after completion must not add more events.
  await delay(750);
  assert.deepEqual(await persisted(harness, matchId), finished);
  console.info(`eviction/restart recovered ${matchId}: ${beforeRestart.events.length} -> ${finished.events.length} persisted events; one result`);
});

test('the real scheduled handler discovers a D1 activation with no coordinator and completes it without a browser', { timeout: 60_000 }, async t => {
  const harness = await recoveryHarness();
  t.onTestFinished(() => harness.close());
  // Simulate only the crash gap: D1 activation committed before the HTTP route could call start().
  const db = await harness.database();
  const store = openD1Store(db.withSession('first-primary'));
  const coach = await store.createCoach({ email: `gap-${randomUUID()}@example.test`, displayName: 'Unscheduled coach', passwordHash: 'unused-fixture' });
  const match = await store.createPracticeMatch(coach.id, 'tictactoe');
  const stranded = await persisted(harness, match.id);
  assert.equal(stranded.match.status, 'active');
  assert.deepEqual(stranded.events.map(event => event.type), ['seated', 'seated']);
  assert.deepEqual(await harness.coordinators(), [], 'No coordinator or alarm was created by the fixture');
  await delay(750);
  assert.deepEqual(await persisted(harness, match.id), stranded, 'Negative control: activation alone cannot advance the match');
  assert.equal(harness.httpRequests, 0);
  const scheduled = await harness.scheduled();
  assert.equal(scheduled.outcome, 'ok');
  // Repeated scheduled delivery can only schedule alarms, never play a second concurrent turn.
  await harness.scheduled();
  const finished = await waitFor('scheduled reconciliation completes stranded match', () => persisted(harness, match.id), state => state.match.status === 'finished');
  assert.equal(harness.httpRequests, 0, 'No browser or HTTP request participated in recovery');
  assertCompleted(stranded, finished);
  assert.equal((await harness.coordinators()).length, 1);
  await enterSite(harness);
  await assertServedFinalPosition(harness, finished);
  await harness.scheduled();
  await delay(750);
  assert.deepEqual(await persisted(harness, match.id), finished);
  console.info(`scheduled recovery completed ${match.id}: 2 -> ${finished.events.length} persisted events; one result`);
});
