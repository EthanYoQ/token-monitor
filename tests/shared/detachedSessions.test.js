'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  detachAllTimeSessions,
  detachedSessionsToken,
  withAttachedAllTimeSessions,
  withRecentAllTimeSessions
} = require('../../src/shared/usage/detachedSessions');
const { pickRecentUsageActivity } = require('../../src/shared/trayText');
const { syncPayload } = require('../../src/shared/syncPayload');

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const entry of Object.values(value)) deepFreeze(entry);
  }
  return value;
}

function summaryWith(sessions) {
  return {
    deviceId: 'local',
    today: { totalTokens: 7, sessions: {} },
    month: { totalTokens: 7, sessions: {} },
    allTime: { totalTokens: 900, clients: { codex: 500, claude: 400 }, sessions }
  };
}

const SESSIONS = {
  'codex:a': { client: 'codex', sessionId: 'a', totalTokens: 100, lastUsedAt: '2026-11-01T00:00:00.000Z' },
  'claude:b': { client: 'claude', sessionId: 'b', totalTokens: 200, lastUsedAt: '2026-12-01T00:00:00.000Z' },
  'codex:c': { client: 'codex', sessionId: 'c', totalTokens: 300, startedAt: '2026-12-01T00:00:00.000Z' },
  'empty:d': { client: '', sessionId: 'd', totalTokens: 50, lastUsedAt: '2026-12-31T00:00:00.000Z' },
  'reasonix:e': { client: 'reasonix', sessionId: 'e', totalTokens: 250, lastUsedAt: '2026-12-30T00:00:00.000Z' }
};

test('a detached summary keeps every all-time total and leaves the summary it came from untouched', () => {
  const summary = deepFreeze(summaryWith(SESSIONS));
  const split = detachAllTimeSessions(summary, 'w:1');

  assert.deepEqual(split.summary.allTime.sessions, {});
  const { sessions: _a, detachedSessions: _b, ...totals } = split.summary.allTime;
  const { sessions: _c, ...originalTotals } = summary.allTime;
  assert.deepEqual(totals, originalTotals);
  assert.equal(split.summary.today, summary.today, 'other periods pass through');
  assert.equal(detachedSessionsToken(split.summary), 'w:1');
  assert.equal(split.sessions['reasonix:e'], undefined, 'filtered as DeviceState filters every period it receives');
  assert.deepEqual(Object.keys(split.sessions), ['codex:a', 'claude:b', 'codex:c', 'empty:d']);
});

test('the tray picks the same recent provider from a detached record as from the whole map', () => {
  const cases = [
    SESSIONS,
    // Equal times: the alphabetically first client wins, and must still win.
    {
      'codex:x': { client: 'codex', sessionId: 'x', lastUsedAt: '2026-12-02T00:00:00.000Z' },
      'claude:y': { client: 'claude', sessionId: 'y', lastUsedAt: '2026-12-02T00:00:00.000Z' }
    },
    { 'codex:z': { client: 'codex', sessionId: 'z' } },
    {}
  ];
  for (const sessions of cases) {
    const filtered = detachAllTimeSessions(summaryWith(sessions), 't').sessions;
    const expected = pickRecentUsageActivity({ periods: { allTime: { sessions: filtered } } });
    const detached = detachAllTimeSessions(summaryWith(sessions), 't').summary;
    const actual = pickRecentUsageActivity({ periods: { allTime: withRecentAllTimeSessions(detached.allTime) } });
    assert.deepEqual(actual, expected);
  }
});

test('restoring the map gives back the record the worker built', () => {
  const summary = summaryWith(SESSIONS);
  const split = detachAllTimeSessions(summary, 'w:2');
  const restored = withAttachedAllTimeSessions(split.summary, split.sessions);
  assert.equal(detachedSessionsToken(restored), null);
  assert.deepEqual(restored.allTime, { ...summary.allTime, sessions: split.sessions });
});

test('a summary without an all-time map is not detached', () => {
  assert.equal(detachAllTimeSessions({ today: { sessions: {} } }, 't'), null);
  assert.equal(detachAllTimeSessions({ allTime: { totalTokens: 1 } }, 't'), null);
  assert.equal(detachedSessionsToken({ allTime: { sessions: {} } }), null);
});

test('the upload carries neither the all-time map nor the detached marker', () => {
  const detached = detachAllTimeSessions(summaryWith(SESSIONS), 'w:3').summary;
  const payload = syncPayload(detached);
  assert.deepEqual(payload.allTime, syncPayload(summaryWith(SESSIONS)).allTime);
  assert.equal(Object.hasOwn(payload.allTime, 'detachedSessions'), false);
});
