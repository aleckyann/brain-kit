// `brain-kit land [--vault <dir>]`: merge the queued record pull requests that are safe.
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { EXIT } from '../exit-codes.mjs';
import { CONFIG_FILENAME, loadConfig } from '../config.mjs';
import { findVaultRoot } from '../vault.mjs';
import { acquireLock } from '../guards/lock.mjs';
import { GuardError } from '../guards/location.mjs';
import { landQueue } from '../landing/land.mjs';

export async function runLand(argv, io, t, deps = {}) {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  let dir;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--help' || argv[i] === '-h') { io.stdout.write(`${t('land.usage')}\n`); return EXIT.OK; }
    if (argv[i] === '--vault' && argv[i + 1] !== undefined) { dir = argv[i + 1]; i += 1; continue; }
    io.stderr.write(`${t('land.bad_argument', { arg: argv[i] })}\n${t('land.usage')}\n`);
    return EXIT.USAGE;
  }
  const startDir = dir === undefined ? cwd : resolve(cwd, dir);
  if (!existsSync(startDir) || !statSync(startDir).isDirectory()) {
    io.stderr.write(`${t('land.path_not_a_directory', { dir: startDir })}\n`);
    return EXIT.USAGE;
  }
  const root = findVaultRoot(startDir);
  if (!root) {
    io.stderr.write(`${t('land.no_vault', { dir: startDir, config: CONFIG_FILENAME, index: 'index.md' })}\n`);
    return EXIT.USAGE;
  }
  const config = loadConfig(root);
  if (config.git?.auto_merge !== true) {
    io.stdout.write(`${t('land.disabled')}\n`);
    return EXIT.OK;
  }
  let lock;
  try {
    lock = acquireLock(root, { command: 'land', env });
  } catch (error) {
    if (error instanceof GuardError) {
      io.stderr.write(`${t(error.messageKey, error.params)}\n`);
      return error.exitCode;
    }
    throw error;
  }
  try {
    const { landed, kept, dropped, problem } = await landQueue(root, {
      config, env, now: deps.now, sleep: deps.sleep, pollMs: deps.pollMs, maxWaitMs: deps.maxWaitMs, ghTimeoutMs: deps.ghTimeoutMs, deadlineMs: deps.deadlineMs,
    });
    if (problem !== null) {
      io.stderr.write(`${t('land.queue_unreadable')}\n`);
      return EXIT.FAILURE;
    }
    for (const r of landed) io.stdout.write(`${t('land.landed', { number: r.number, title: r.title, url: r.url })}\n`);
    for (const branch of dropped) io.stdout.write(`${t('land.dropped', { branch })}\n`);
    for (const k of kept) io.stderr.write(`${t('land.kept', { branch: k.branch, reason: k.reason })}\n`);
    return kept.length > 0 ? EXIT.DEGRADED : EXIT.OK;
  } catch (error) {
    io.stderr.write(`${t('land.failed', { detail: error.message })}\n`);
    return EXIT.FAILURE;
  } finally {
    lock.release();
  }
}
