'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { sharedDataDir } = require('../../config');
const { localDayKey } = require('../../history');

const LOG_NAME = 'requests.jsonl';
const LEDGER_NAME = 'pagekin-request-usage.jsonl';
const MAX_DEPTH = 4;
const MAX_LOG_BYTES = 64 * 1024 * 1024;
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;

function requestLedgerPath(options = {}) {
  return path.join(sharedDataDir(options), LEDGER_NAME);
}

function findRequestLogs(roots = []) {
  const logs = new Set();
  const pending = roots.filter((root) => typeof root === 'string' && path.isAbsolute(root)).map((root) => [root, 0]);
  while (pending.length) {
    const [directory, depth] = pending.pop();
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch (_) { continue; }
    for (const entry of entries) {
      if (entry.isFile() && entry.name === LOG_NAME) logs.add(path.join(directory, entry.name));
      else if (entry.isDirectory() && depth < MAX_DEPTH && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
        pending.push([path.join(directory, entry.name), depth + 1]);
      }
    }
  }
  return [...logs].sort();
}

function validCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validRow(row) {
  return typeof row?.id === 'string' && validCount(row.at) && row.at > 0 && row.at <= 8.64e15
    && DAY_KEY.test(row.day) && typeof row.model === 'string' && row.model && typeof row.log === 'string'
    && validCount(row.input) && validCount(row.output) && row.input + row.output > 0;
}

function readLedger(ledgerPath) {
  let text = '';
  try { text = fs.readFileSync(ledgerPath, 'utf8'); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const rows = new Map();
  for (const line of text.split('\n')) {
    if (!line) continue;
    let row;
    // A torn final write is re-imported from its log; complete rows are unaffected.
    try { row = JSON.parse(line); } catch (_) { continue; }
    // Skipping a complete but invalid row would import it again under a new day.
    if (!validRow(row)) throw new Error('Invalid Pagekin request ledger row');
    if (!rows.has(row.id)) rows.set(row.id, row);
  }
  return { rows, needsNewline: text !== '' && !text.endsWith('\n') };
}

function parseRequest(line) {
  let record;
  try { record = JSON.parse(line); } catch (_) { return null; }
  const input = record?.promptTokens ?? record?.usage?.prompt_tokens;
  const output = record?.completionTokens ?? record?.usage?.completion_tokens;
  const model = typeof record?.model === 'string' ? record.model.trim() : '';
  if (!model || model.length > 256 || !validCount(input) || !validCount(output) || input + output === 0) return null;
  const at = typeof record.at === 'string' ? Date.parse(record.at) : NaN;
  return { at, model, input, output };
}

function importRequestLogs({ ledgerPath, roots, now = new Date(), logger }) {
  const { rows, needsNewline } = readLedger(ledgerPath);
  const added = [];
  for (const log of findRequestLogs(roots)) {
    let text;
    let modifiedAt;
    try {
      const info = fs.statSync(log);
      if (info.size > MAX_LOG_BYTES) throw new Error('Pagekin request log is too large');
      modifiedAt = info.mtimeMs;
      text = fs.readFileSync(log, 'utf8');
    } catch (error) {
      // Imported rows live in the ledger, so skipping one log cannot lower a total.
      if (error.code !== 'ENOENT') logger?.('pagekin request log skipped');
      continue;
    }
    const occurrences = new Map();
    for (const line of text.split('\n')) {
      const hash = createHash('sha256').update(line.trimEnd()).digest('hex');
      const occurrence = (occurrences.get(hash) || 0) + 1;
      occurrences.set(hash, occurrence);
      const id = `${hash}:${occurrence}`;
      if (rows.has(id)) continue;
      // A half-written last line does not parse, so it waits for the next read.
      const request = parseRequest(line);
      if (!request) continue;
      const logged = request.at > 0 && request.at <= now.getTime();
      const at = Math.floor(logged ? request.at : Math.min(modifiedAt, now.getTime()));
      // The stored day keeps session ids stable when the system time zone changes;
      // a changed id would make the session archive count the same usage twice.
      const row = { id, at, day: localDayKey(new Date(at)), model: request.model, input: request.input, output: request.output, log };
      rows.set(id, row);
      added.push(row);
    }
  }
  if (added.length) {
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.appendFileSync(ledgerPath, `${needsNewline ? '\n' : ''}${added.map((row) => JSON.stringify(row)).join('\n')}\n`, { mode: 0o600 });
  }
  return [...rows.values()];
}

// One row per log, day and model keeps thousands of requests out of the session list.
function collectRequestLogRows(options = {}) {
  const groups = new Map();
  const requests = importRequestLogs({ ledgerPath: requestLedgerPath(options), roots: options.projectPaths, now: options.now, logger: options.logger });
  for (const { at, day, model, input, output, log } of requests) {
    const key = JSON.stringify([log, day, model]);
    const group = groups.get(key) || { createdAt: at, lastUsedAt: at, day, model, totalTokens: 0, input: 0, output: 0, messages: 0 };
    group.createdAt = Math.min(group.createdAt, at);
    group.lastUsedAt = Math.max(group.lastUsedAt, at);
    group.totalTokens += input + output;
    group.input += input;
    group.output += output;
    group.messages += 1;
    groups.set(key, group);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([key, group]) => ({
    ...group, sessionId: createHash('sha256').update(key).digest('hex')
  }));
}

module.exports = { collectRequestLogRows, importRequestLogs, requestLedgerPath };
