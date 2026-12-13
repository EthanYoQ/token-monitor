'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { collectUsageOnce } = require('../../src/shared/collector');
const { importRequestLogs, requestLedgerPath } = require('../../src/shared/providers/pagekin/requestLog');

const model = 'deepseek-ai/DeepSeek-V4.1-Flash';
const now = new Date(2026, 11, 13, 18);
const at = (day, hour) => new Date(2026, 11, day, hour).toISOString();
const request = (promptTokens, completionTokens, extra = {}) =>
  `${JSON.stringify({ model, status: 200, promptTokens, completionTokens, reasoningTokens: 5, ...extra })}\n`;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pagekin-log-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { AI_NOVEL_APP_DATA_HOME: path.join(root, 'app'), TOKEN_MONITOR_SHARED_DIR: path.join(root, 'shared') };
  const scans = path.join(root, 'scans');
  const log = path.join(scans, 'batch', 'task', 'raw', 'requests.jsonl');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const collect = (overrides = {}) => collectUsageOnce({
    clients: 'pagekin', now, allTimeSince: '2026-11-01', env, wslScanEnabled: false, includeHistory: true,
    customScanPaths: { pagekin: [scans] }, runGraph: async () => ({ contributions: [] }), ...overrides
  });
  return { root, env, scans, log, collect };
}

test('direct API request logs count by day without double counting reasoning or failures', async (t) => {
  const { log, collect } = fixture(t);
  fs.writeFileSync(log, request(100, 20, { at: at(12, 23) }) + request(200, 30, { at: at(13, 8) })
    + request(300, 40, { at: at(13, 9) }) + `${JSON.stringify({ model: null, status: 0, error: 'timeout', at: at(13, 9) })}\n`);
  const summary = await collect();
  assert.equal(summary.today.totalTokens, 570);
  assert.equal(summary.allTime.totalTokens, 690);
  assert.deepEqual(summary.history.daily.map((day) => [day.date, day.perClient.pagekin.tokens]), [['2026-12-12', 120], ['2026-12-13', 570]]);
  assert.deepEqual(Object.values(summary.allTime.sessions).map((session) => session.messageCount).sort(), [1, 2]);
});

test('rescans, copied logs and a deleted folder leave the total unchanged', async (t) => {
  const { root, env, scans, log, collect } = fixture(t);
  const line = request(10, 1, { at: at(13, 8) });
  fs.writeFileSync(log, line + line);
  assert.equal((await collect()).allTime.totalTokens, 22);
  fs.mkdirSync(path.join(scans, 'copy'));
  fs.copyFileSync(log, path.join(scans, 'copy', 'requests.jsonl'));
  assert.equal((await collect()).allTime.totalTokens, 22);
  fs.appendFileSync(log, request(5, 1, { at: at(13, 10) }));
  assert.equal((await collect()).allTime.totalTokens, 28);
  assert.equal(path.dirname(path.resolve(scans)), path.resolve(root));
  fs.rmSync(scans, { recursive: true, force: true });
  assert.equal((await collect()).allTime.totalTokens, 28);
  assert.equal((await collect({ customScanPaths: {} })).allTime.totalTokens, 28);
  assert.equal(fs.readFileSync(requestLedgerPath({ env }), 'utf8').trim().split('\n').length, 3);
});

test('a line without a time keeps the date of its first import', async (t) => {
  const { log, collect } = fixture(t);
  fs.writeFileSync(log, request(10, 1));
  fs.utimesSync(log, new Date(2026, 11, 12, 23), new Date(2026, 11, 12, 23));
  await collect();
  fs.appendFileSync(log, request(20, 2));
  fs.utimesSync(log, new Date(2026, 11, 13, 9), new Date(2026, 11, 13, 9));
  const summary = await collect();
  assert.deepEqual(summary.history.daily.map((day) => [day.date, day.perClient.pagekin.tokens]), [['2026-12-12', 11], ['2026-12-13', 22]]);
});

test('an oversized log is skipped while other usage keeps counting', async (t) => {
  const { scans, log, collect } = fixture(t);
  fs.writeFileSync(log, request(10, 1, { at: at(13, 8) }));
  const large = path.join(scans, 'requests.jsonl');
  fs.writeFileSync(large, '');
  fs.truncateSync(large, 64 * 1024 * 1024 + 1);
  const messages = [];
  const summary = await collect({ logger: (message) => messages.push(message) });
  assert.equal(summary.allTime.totalTokens, 11);
  assert.notEqual(summary.clientHealth.clients.pagekin.collection.state, 'failed');
  assert.ok(messages.includes('pagekin request log skipped'));
});

test('a time zone change keeps the recorded day and session ids', async (t) => {
  const { log, collect } = fixture(t);
  const original = process.env.TZ;
  t.after(() => { if (original === undefined) delete process.env.TZ; else process.env.TZ = original; });
  process.env.TZ = 'Asia/Shanghai';
  fs.writeFileSync(log, request(10, 1, { at: '2026-12-11T15:30:00.000Z' }));
  const zoned = { now: new Date('2026-12-13T10:00:00.000Z') };
  const before = await collect(zoned);
  process.env.TZ = 'Asia/Tokyo';
  const after = await collect(zoned);
  assert.equal(new Date('2026-12-11T15:30:00.000Z').getDate(), 12);
  assert.deepEqual(Object.keys(after.allTime.sessions), Object.keys(before.allTime.sessions));
  assert.deepEqual(after.history.daily.map((day) => day.date), ['2026-12-11']);
});

test('a ledger row without its day stops the import instead of counting it again', (t) => {
  const { env, scans, log } = fixture(t);
  const ledgerPath = requestLedgerPath({ env });
  fs.writeFileSync(log, request(10, 1));
  const [{ day, ...row }] = importRequestLogs({ ledgerPath, roots: [scans], now });
  assert.ok(day);
  const broken = `${JSON.stringify(row)}\n`;
  fs.writeFileSync(ledgerPath, broken);
  assert.throws(() => importRequestLogs({ ledgerPath, roots: [scans], now }), /Invalid Pagekin request ledger row/);
  assert.equal(fs.readFileSync(ledgerPath, 'utf8'), broken);
});

test('a complete last line without a newline counts once', async (t) => {
  const { log, collect } = fixture(t);
  fs.writeFileSync(log, request(10, 1, { at: at(13, 8) }).trimEnd());
  assert.equal((await collect()).allTime.totalTokens, 11);
  fs.appendFileSync(log, `\n${request(20, 2, { at: at(13, 9) })}`);
  assert.equal((await collect()).allTime.totalTokens, 33);
});

test('an unfinished log line waits and a torn ledger line is imported again', (t) => {
  const { env, scans, log } = fixture(t);
  const ledgerPath = requestLedgerPath({ env });
  const total = () => importRequestLogs({ ledgerPath, roots: [scans], now }).reduce((sum, row) => sum + row.input + row.output, 0);
  const second = request(20, 2, { at: at(13, 9) });
  fs.writeFileSync(log, request(10, 1, { at: at(13, 8) }) + second.slice(0, 30));
  assert.equal(total(), 11);
  fs.appendFileSync(log, second.slice(30));
  assert.equal(total(), 33);
  fs.truncateSync(ledgerPath, fs.statSync(ledgerPath).size - 15);
  assert.equal(total(), 33);
  assert.equal(total(), 33);
});
