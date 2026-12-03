// The landing queue, the landed log and the record of the queue's notices: all
// live in the git common dir, so every linked worktree, every environment and
// both routines see the same files.
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { locateRepository } from '../guards/location.mjs';
import { RECORD_GUARD_WAIT_MS, readRecordFile, rewriteRecord } from '../guards/proposed.mjs';
import { writePrivate } from '../state.mjs';
import { WAIT_REASONS } from './verdict.mjs';

const QUEUE_NAME = 'brain-kit-to-land.json';
const LANDED_NAME = 'brain-kit-landed.jsonl';
const NOTIFIED_NAME = 'brain-kit-notified.json';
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
export const notifiedPath = (root, env = process.env) => join(locateRepository(root, env).commonDir, NOTIFIED_NAME);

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
// rules at the tip on every run anyway, where auto-merge off is its brake (ruling R43).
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

// Ruling R42: the reasons a kept entry only waits on, in both routines: the
// verdict's, a fetch that failed and a pull request gh could not show. A wait is
// told once the same branch and reason have been seen this long.
export const NOTICE_WAITS = Object.freeze([...WAIT_REASONS, 'fetch_failed', 'view_failed']);
const WAIT_NOTICE_MS = 2 * 60 * 60 * 1000;

// Ruling R42, one notice rule for the queue in both routines: of the kept entries
// ({ branch, reason }), those a person is told about now. A wait is due once the
// same `branch:reason` has been seen for two hours, counted from the first run
// that saw it, never from the queue entry's `at` (the follow-up of 03/12/2026: an
// entry queued at 21:45 that meets a failed fetch at 07:00 waits two hours of its
// own); anything else at once; and each `branch:reason` once, whichever routine
// meets it first. The record ({ told, seen }, each `{ "<branch>:<reason>": "<at>" }`)
// is pruned of branches neither queued nor kept. A record that does not read
// counts as empty and is rewritten; one that cannot be written is told again
// later. Callers hold the kit lock. Never throws.
export function dueNotices(root, kept, { env = process.env, now = new Date() } = {}) {
  let file;
  try {
    file = notifiedPath(root, env);
  } catch {
    return [];
  }
  let record = {};
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (isObject(value)) record = value;
  } catch {
    // None yet, or not a record: as empty.
  }
  const queue = readQueue(root, env);
  const live = new Set([...queue.entries.map((e) => e.branch), ...kept.map((k) => k.branch)]);
  // A queue that cannot be read says nothing about which branches are gone.
  const known = queue.state === 'ok' || queue.state === 'absent';
  const pruned = (map) => Object.fromEntries(Object.entries(isObject(map) ? map : {}).filter(([key]) => !known || live.has(key.slice(0, key.lastIndexOf(':')))));
  const next = { told: pruned(record.told), seen: pruned(record.seen) };
  const keyOf = (k) => `${k.branch}:${k.reason}`;
  for (const k of kept) if (NOTICE_WAITS.includes(k.reason)) next.seen[keyOf(k)] ??= now.toISOString();
  const due = kept.filter((k) => !(keyOf(k) in next.told)
    && (!NOTICE_WAITS.includes(k.reason) || now.getTime() - Date.parse(next.seen[keyOf(k)]) >= WAIT_NOTICE_MS));
  for (const k of due) next.told[keyOf(k)] = now.toISOString();
  if (JSON.stringify(next) !== JSON.stringify(record)) {
    try {
      writePrivate(file, `${JSON.stringify(next, null, 2)}\n`);
    } catch {
      // Told now all the same; the next run tells it again.
    }
  }
  return due;
}
