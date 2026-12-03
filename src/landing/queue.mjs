// The landing queue and the landed log: both live in the git common dir, so
// every linked worktree and every environment sees the same two files.
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { locateRepository } from '../guards/location.mjs';
import { RECORD_GUARD_WAIT_MS, readRecordFile, rewriteRecord } from '../guards/proposed.mjs';

const QUEUE_NAME = 'brain-kit-to-land.json';
const LANDED_NAME = 'brain-kit-landed.jsonl';
const KEY = 'entries';
const COMMIT = /^[0-9a-f]{40}$/;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function isQueueEntry(e) {
  const keys = isObject(e) ? Object.keys(e).sort().join() : '';
  return keys === 'at,branch,commit,opened'
    && typeof e.branch === 'string' && e.branch !== ''
    && typeof e.commit === 'string' && COMMIT.test(e.commit)
    && typeof e.at === 'string' && !Number.isNaN(Date.parse(e.at))
    && typeof e.opened === 'boolean';
}

export const queuePath = (root, env = process.env) => join(locateRepository(root, env).commonDir, QUEUE_NAME);
export const landedLogPath = (root, env = process.env) => join(locateRepository(root, env).commonDir, LANDED_NAME);

const codeOf = (error) => (typeof error.code === 'string' ? error.code : 'error');

// { state: 'absent' | 'ok' | 'invalid' | 'unreadable', file, entries }; never throws.
export function readQueue(root, env = process.env) {
  let file;
  try {
    file = queuePath(root, env);
  } catch (error) {
    return { state: 'unreadable', file: null, entries: [], detail: codeOf(error) };
  }
  try {
    const record = readRecordFile(file, KEY, isQueueEntry);
    if (record === undefined) return { state: 'absent', file, entries: [] };
    if (record === null) return { state: 'invalid', file, entries: [] };
    return { state: 'ok', file, entries: record[KEY] };
  } catch (error) {
    return { state: 'unreadable', file, entries: [], detail: codeOf(error) };
  }
}

// Whether a landing has anything to look at: an entry, or a queue that cannot
// be read, which is never taken for an empty one. Nothing there: the daily round
// reads no rules and fetches nothing (ruling R20b); `prompt intraday` reads the
// rules at the tip on every run anyway (ruling R27).
export function holdsAnything(queue) {
  return queue.state === 'invalid' || queue.state === 'unreadable' || queue.entries.length > 0;
}

function change(root, env, waitMs, fn) {
  let file;
  try {
    file = queuePath(root, env);
  } catch (error) {
    return { ok: false, code: codeOf(error) };
  }
  const done = rewriteRecord(file, fn, waitMs, KEY, isQueueEntry);
  return done.ok ? { ok: true } : { ok: false, code: done.invalid ? 'invalid' : done.code };
}

// One entry per branch: a second enqueue replaces the first.
export function enqueue(root, entry, { env = process.env, waitMs = RECORD_GUARD_WAIT_MS } = {}) {
  if (!isQueueEntry(entry)) return { ok: false, code: 'invalid_entry' };
  return change(root, env, waitMs, (entries) => [...entries.filter((e) => e.branch !== entry.branch), entry]);
}

export function dropFromQueue(root, branch, { env = process.env, waitMs = RECORD_GUARD_WAIT_MS } = {}) {
  return change(root, env, waitMs, (entries) => entries.filter((e) => e.branch !== branch));
}

export function appendLanded(root, record, { env = process.env } = {}) {
  appendFileSync(landedLogPath(root, env), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

// Records at or after `since` (all when null), in the order written; lines that
// are not a JSON object with a valid `at` are counted, never raised. No file is no records.
export function readLanded(root, { env = process.env, since = null } = {}) {
  let text;
  try {
    text = readFileSync(landedLogPath(root, env), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { records: [], corrupt: 0 };
    throw error;
  }
  const records = [];
  let corrupt = 0;
  for (const raw of text.split('\n')) {
    if (raw.trim() === '') continue;
    let record;
    try {
      record = JSON.parse(raw);
    } catch {
      corrupt += 1;
      continue;
    }
    if (!isObject(record) || typeof record.at !== 'string' || Number.isNaN(Date.parse(record.at))) corrupt += 1;
    else if (since === null || Date.parse(record.at) >= since.getTime()) records.push(record);
  }
  return { records, corrupt };
}
