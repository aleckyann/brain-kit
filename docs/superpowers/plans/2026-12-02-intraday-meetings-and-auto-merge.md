# Intraday meeting routine and auto-merge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Land every record the kit proposes once CI passes, and capture each Claude Meetings meeting into the vault from a desktop-application task that runs every 15 minutes.

**Architecture:** A landing queue in the git common dir, filled by `propose` and drained by a new `land` step that merges only record paths at the exact queued commit. The meeting routine is a desktop-application task (like the briefing) whose prompt runs `brain-kit prompt intraday`, which serializes against the daily round with a lease, lands the queue, prepares a kit-owned worktree and prints the instructions. The daily round can opt into the same kind of worktree.

**Tech Stack:** Node.js ESM (floor 22), `node --test`, git, `gh`. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-02-intraday-meetings-and-auto-merge-design.md` (v2). Read it first; this plan argues from it.

## Global Constraints

- No new npm dependency. Node 22 floor.
- `src/`, `bin/` and `lang/en/` are ASCII only (`test/no-portuguese.test.mjs`). pt-BR and docs: no em dash, no en dash, no emoji (`test/lang.test.mjs:31-36`, `test/stranger-docs.test.mjs:311`). Commit messages too.
- Every `t('key')` exists in both packs with the same placeholders (`test/lang.test.mjs:18-29`, `test/message-keys.test.mjs`). New files that call `t()` are added to the scanned list in `test/message-keys.test.mjs:188-218`.
- Both `lang/*/config.defaults.json` keep the same shape (`test/lang.test.mjs:201-214`).
- New config keys are never `required` in the schema; absent means off (`config.git.auto_merge === true`, never truthiness of a default). The validator knows only type, properties, required, additionalProperties, enum, const, items, minimum, exclusiveMinimum, maximum, minLength, pattern (`src/schema.mjs`). No key named like a `MACHINE_ONLY_KEYS` entry (`paths`, `model`, ...) anywhere in config (`src/config.mjs:16-19`).
- New state file names go in `STATE_FILES` (`src/state.mjs:44-51`); files shared by worktrees and environments (queue, landed log, lease) go in the git common dir, beside the lock.
- Human-facing dates DD/MM/YYYY (docs, CHANGELOG, messages); ISO in code, file names and JSON.
- Baseline on 02/12/2026: 4150 tests, 1 pre-existing failure (`test/node-minimum.test.mjs`, caused by stale `.claude/worktrees/agent-*` folders inside the kit checkout), 9 skipped. Run the suite from a worktree outside the kit checkout, or treat that one failure as pre-existing. Never run `test/parity.test.mjs` against the real brain vault (it rewrites the config of the vault it points at).
- If anything under `lang/*/vault/` changes, regenerate `examples/minimal-vault`.
- `docs/incidents.md` has its entry count pinned (`test/privacy-policy-docs.test.mjs:294-307`): a new entry updates those numbers.
- Conventional commits, ending with the session's `Co-Authored-By` trailer.

## Review Focus

1. A pull request whose checks have not started yet (`statusCheckRollup` empty right after creation) waits and is retried; it is never merged and never dropped. Test in Task 4.
2. `mergeable: UNKNOWN` (GitHub still computing) waits; it is never read as a conflict. Test in Task 4.
3. A queue file that is corrupt or written concurrently stops landing and the round (fail-closed), and is never read as empty. Tests in Tasks 2 and 8.
4. A lease left by a crashed application session expires: the next routine run and the daily round proceed after its 30 minutes. Tests in Tasks 7 and 8.
5. A kit worktree deleted, moved or left dirty is repaired, never a crash, and the person's main checkout is never touched. Test in Task 6.

---

### Task 1: Config keys and their validation

**Files:**
- Modify: `schema/config.schema.json` (`git` at :209-225, `curate` at :233-257, top level)
- Modify: `lang/en/config.defaults.json`, `lang/pt-BR/config.defaults.json`
- Modify: `src/config.mjs` (`validateConfig`, :54)
- Test: `test/config-auto-merge.test.mjs`

**Interfaces:**
- Produces: config shape `git.auto_merge: boolean`, `git.auto_merge_paths: string[]`, `curate.worktree: boolean`, top-level `intraday: { enabled: boolean, schedule: string, prompt: string, signature: string, start_day: string|null, scope: 'all'|'mine'|'shared_with_me', read_transcript: 'ambiguity'|'never', max_meetings: integer>=1 }`.
- Produces: `export function autoMergePathProblems(paths: string[]): string[]` in `src/config.mjs` (one message per bad entry, `$.git.auto_merge_paths[<i>]: <why>`).
- Defaults in both packs: `auto_merge: false`, `auto_merge_paths: []`, `worktree: false`, `intraday: { enabled: false, schedule: "*/15 7-21 * * *", prompt: ".brain-kit/prompts/intraday.md", signature: <en "Meeting routine of the second brain" / pt-BR "Rotina de reuniões do segundo cérebro">, start_day: null, scope: "all", read_transcript: "ambiguity", max_meetings: 6 }`.

- [ ] **Step 1: Write the failing tests**: `the new keys validate when well formed`; `auto_merge_paths refuses scripts/, .github/, .brain-kit/, AGENTS.md, CLAUDE.md, GEMINI.md, an absolute path, a path with .., and a file that is not .md` (each yields exactly one message naming its index); `auto_merge_paths accepts memoria/, index.md and nucleo/ritmo-semanal.md`; `intraday enabled without start_day is refused`; `a schedule that is not five cron fields is refused`.
- [ ] **Step 2: Run** `node --test test/config-auto-merge.test.mjs`: FAIL.
- [ ] **Step 3: Implement** the schema entries, the defaults, and `autoMergePathProblems` (protected set: `PROTECTED_PATHS` from `src/curate/tools.mjs:90-92` plus `scripts`, root-level `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`; an entry is a folder when it ends in `/`, otherwise it must end in `.md`), wired into `validateConfig` with the `start_day` check.
- [ ] **Step 4: Run** the new test, `node --test test/lang.test.mjs test/config.test.mjs`: PASS.
- [ ] **Step 5: Commit** `feat(config): auto-merge, kit worktree and intraday keys`.

### Task 2: The landing queue and the landed log

**Files:**
- Create: `src/landing/queue.mjs`
- Modify (only if reused): `src/guards/proposed.mjs` (export its guard-file helpers instead of copying them)
- Test: `test/landing-queue.test.mjs`

**Interfaces:**
- Produces: `queuePath(root, env = process.env): string` (`<commonDir>/brain-kit-to-land.json`), `landedLogPath(root, env): string` (`<commonDir>/brain-kit-landed.jsonl`), `readQueue(root, env): { state: 'absent'|'ok'|'invalid'|'unreadable', file, entries: QueueEntry[] }`, `enqueue(root, entry: QueueEntry, { env, waitMs }): { ok: true } | { ok: false, code }`, `dropFromQueue(root, branch, { env, waitMs }): { ok: true } | { ok: false, code }`, `appendLanded(root, record: LandedRecord, { env }): void`, `readLanded(root, { env, since: Date|null }): { records: LandedRecord[], corrupt: number }`.
- `QueueEntry = { branch: string, commit: string (40 hex), at: ISO string, opened: boolean }`; file `{ "format": 1, "entries": [...] }`. `LandedRecord = { at, number, title, url, branch, commit }`.
- Writes use the guard file, temp and rename of `src/guards/proposed.mjs:91-170` (export and reuse, no second copy of that logic); the JSONL append follows `src/incidents.mjs:38` (mode 0600).

- [ ] **Step 1: Write the failing tests**: `enqueue then readQueue returns the entry`; `enqueue of the same branch replaces its commit and opened`; `dropFromQueue removes only that branch`; `a queue file of another shape reads as invalid, never as absent or empty`; `the queue and landed paths are the same from a linked worktree` (real `git worktree add` in a temp repo); `readLanded returns records at or after since and counts corrupt lines`.
- [ ] **Step 2: Run** `node --test test/landing-queue.test.mjs`: FAIL.
- [ ] **Step 3: Implement** `src/landing/queue.mjs` (`locateRepository(root, env).commonDir`, `src/guards/location.mjs:98`).
- [ ] **Step 4: Run** the test and `node --test test/propose.test.mjs`: PASS.
- [ ] **Step 5: Commit** `feat(landing): queue and landed log in the git common dir`.

### Task 3: `propose` fills the queue

**Files:**
- Modify: `src/commands/propose.mjs` (full path :570-599, partial publish :578-593, `addToOpenProposal` :631-664)
- Modify: `lang/en/messages.json`, `lang/pt-BR/messages.json` (`propose.queue_failed {file}`)
- Test: `test/propose-auto-merge.test.mjs`

**Interfaces:**
- Consumes: `enqueue` (Task 2), `config.git.auto_merge` (Task 1).
- Produces: every published branch is queued when `auto_merge === true`, in a round or by hand; nothing changes when it is not.

- [ ] **Step 1: Write the failing tests** (`makeProposeWorld`, config committed on `world.elsewhere` and pulled): `with auto_merge on, an opened pull request is queued with its branch and commit`; `with auto_merge absent or false, no queue file exists after propose`; `a partial publish is queued with opened false`; `adding to an open pull request replaces the queued commit`; `a queue that cannot be written leaves the pull request open, exits 3 and names the file`.
- [ ] **Step 2: Run**: FAIL.
- [ ] **Step 3: Implement**: enqueue right after a publish that some url holds; on `{ ok: false }` print `propose.queue_failed` and return `EXIT.DEGRADED`.
- [ ] **Step 4: Run** the new test and `node --test test/propose.test.mjs test/incidents/2026-09-08-return-to-origin.test.mjs`: PASS.
- [ ] **Step 5: Commit** `feat(propose): queue published branches for landing`.

### Task 4: The landing step and `brain-kit land`

**Files:**
- Create: `src/landing/verdict.mjs`, `src/landing/land.mjs`, `src/commands/land.mjs`, `test/helpers/fake-gh-land.mjs`
- Modify: `src/cli.mjs` (`BUILTIN_COMMANDS`, :57-78), both `messages.json` (`cli.usage`, `land.*`), `test/message-keys.test.mjs` (scanned files)
- Test: `test/landing-verdict.test.mjs`, `test/land.test.mjs`

**Interfaces:**
- Consumes: Task 2 queue functions; `run` (`src/exec.mjs:30`), `ghEnvOf` (`src/commands/propose.mjs:375`), `acquireLock` (`src/guards/lock.mjs:451`), `defaultBranch` (`src/git.mjs:350`).
- Produces: `landingVerdict(pr, entry, { autoMergePaths, ci, defaultBranch }): { action: 'merge'|'drop'|'wait'|'keep', reason }` with reasons `merged`, `closed`, `wrong_base`, `moved_head`, `too_many_files`, `path_outside`, `not_markdown`, `conflicting`, `mergeable_unknown`, `checks_pending`, `checks_missing`, `checks_failed`, `ok`; `checksState(rollup): 'success'|'pending'|'failed'|'missing'` (CheckRun `status`/`conclusion` with SUCCESS, NEUTRAL, SKIPPED as success; StatusContext `state`); `pathAllowed(path, autoMergePaths): boolean`.
- Produces: `landQueue(root, { config, env, now, sleep, pollMs = 5000, maxWaitMs = 90000, ghTimeoutMs }): Promise<{ landed: LandedRecord[], kept: { branch, reason }[], dropped: string[], problem: null|'queue_unreadable' }>`. View: `gh pr view <branch> --json state,mergeable,statusCheckRollup,baseRefName,headRefOid,files,number,title,url`. Merge: `gh pr merge <branch> --merge --match-head-commit <commit>`. Waits share one 90-second budget per call, then become `keep` with the wait reason.
- Produces: `runLand(argv, io, t, deps)`; `brain-kit land [--vault <dir>]`; exit 0 when the queue ends empty, 3 when entries are kept, 1 on `queue_unreadable`, 75 when the lock is held; `auto_merge` off prints `land.disabled` and exits 0.
- Fake gh: a script driven by `FAKE_GH_LAND` (JSON file: per-branch list of view payloads served in order, per-branch merge result), logging every call.

- [ ] **Step 1: Write the failing verdict tests**: one per reason above, plus `a StatusContext SUCCESS counts as success`, `ci none merges without checks`, `100 files keeps as too_many_files`.
- [ ] **Step 2: Write the failing land tests**: `merges a green pull request, records it in the landed log and empties the queue`; `passes --match-head-commit with the queued commit`; `an empty rollup is polled until checks succeed within the budget`; `a pull request still pending after the budget is kept and the exit is 3`; `mergeable UNKNOWN then MERGEABLE merges`; `a merged or closed pull request is dropped without a merge call`; `auto_merge off prints land.disabled and calls no gh`; `an unreadable queue merges nothing and exits 1`.
- [ ] **Step 3: Run** both: FAIL.
- [ ] **Step 4: Implement** the three modules and register the command (`cli.usage` line in both packs, `land.usage`).
- [ ] **Step 5: Run** both tests and `node --test test/did-you-mean.test.mjs test/message-keys.test.mjs test/lang.test.mjs`: PASS.
- [ ] **Step 6: Commit** `feat(land): merge queued record pull requests once checks pass`.

### Task 5: Briefing block `landed`

**Files:**
- Modify: `src/briefing/facts.mjs` (`briefingFacts`, :381-405), `src/briefing/blocks.mjs` (`BLOCKS` :49-60, `titleOf` :518-532, render switch :574-591), `src/commands/prompt.mjs` (where `markAsked` is written, :669-684), `src/state.mjs` (`STATE_FILES.BRIEFING_CURSOR = 'briefing-cursor.json'`), both `messages.json`, both `config.defaults.json` (`briefing.blocks`: `landed` after `open_prs`)
- Test: `test/briefing-landed.test.mjs`; update `test/briefing-blocks.test.mjs` (:22, :108-118, :245-258 facts fixture), `test/prompt-briefing.test.mjs:129`, `test/preflight.test.mjs:27`

**Interfaces:**
- Consumes: `readLanded`, `readQueue` (Task 2).
- Produces: `landedFacts({ root, stateDir, now, env }): { since: ISO, records: LandedRecord[], pending: string[], problem: null|string }` under `facts.landed` (never throws, like `incidentFacts`, facts.mjs:183); the cursor `{ landedUntil: ISO }` written when `prompt briefing` renders; first time, the last 24 hours.
- Message keys: `briefing.title_landed`, `briefing.landed_none`, `briefing.landed_item {number} {title} {url}`, `briefing.landed_pending {branch}`, `briefing.landed_problem {problem}`.

- [ ] **Step 1: Write the failing tests**: `landed lists the landed log since the cursor`; `landed with nothing landed says none`; `landed names the branches the queue still holds`; `prompt briefing writes the cursor and the next briefing starts after it`; `a corrupt landed log is said, not hidden`.
- [ ] **Step 2: Run**: FAIL.
- [ ] **Step 3: Implement**, and update the pinned catalogs and fixtures listed above.
- [ ] **Step 4: Run** `node --test test/briefing-landed.test.mjs test/briefing-blocks.test.mjs test/prompt-briefing.test.mjs test/preflight.test.mjs`: PASS.
- [ ] **Step 5: Commit** `feat(briefing): landed block for what merged without a person`.

### Task 6: Kit-owned worktrees

**Files:**
- Create: `src/worktree.mjs`
- Test: `test/worktree.test.mjs`

**Interfaces:**
- Consumes: `defaultBranch` (`src/git.mjs:350`), `fetch` (`src/git.mjs:998`), `runGit` (`src/git.mjs:808`), `vaultIdFor` and `stateRootFor` (`src/state.mjs`).
- Produces: `kitWorktreePath(vaultRoot, name, env = process.env): string` = `<dirname(stateRootFor(env))>/brain-kit-worktrees/<vaultIdFor(vaultRoot)>/<name>` (outside every vault state dir, `src/commands/machine.mjs:142`); `prepareKitWorktree(vaultRoot, name, { env }): { ok: true, path, tip, created } | { ok: false, reason: 'offline'|'no_default_branch'|'fetch_failed'|'git_failed', detail }`. `name` matches `^[a-z][a-z0-9-]*$`. First use or broken: `git worktree prune`, then `git worktree add --detach <path> <tip>`; later uses: `reset --hard <tip>` and `clean -fd` inside the worktree. Never runs a command in the main checkout other than fetch and worktree bookkeeping.

- [ ] **Step 1: Write the failing tests**: `first use adds a detached worktree at the fetched tip`; `a later use discards files left in the worktree and moves to the new tip`; `a worktree folder deleted by hand is recreated`; `an unreachable remote gives offline and changes nothing`; `the main checkout keeps its branch and its dirty files`.
- [ ] **Step 2: Run**: FAIL.
- [ ] **Step 3: Implement** `src/worktree.mjs`.
- [ ] **Step 4: Run**: PASS.
- [ ] **Step 5: Commit** `feat(worktree): kit-owned worktrees reset to the default branch`.

### Task 7: The intraday lease

**Files:**
- Create: `src/intraday/lease.mjs`
- Test: `test/intraday-lease.test.mjs`

**Interfaces:**
- Produces: `LEASE_TTL_MS = 1800000`; `leasePath(root, env): string` (`<commonDir>/brain-kit-intraday.lease`); `readLease(root, { env, now }): { state: 'absent'|'fresh'|'stale'|'invalid', at?, expiresAt? }`; `writeLease(root, { env, now, ttlMs = LEASE_TTL_MS }): { ok: true } | { ok: false, code }` (`writePrivate`, content `{ at, expiresAt }`); `removeLease(root, { env }): void`. Callers treat `invalid` like `stale`.

- [ ] **Step 1: Write the failing tests**: `absent when there is no file`; `fresh before expiresAt`; `stale at and after expiresAt`; `unreadable content is invalid`; `the same path from a linked worktree`.
- [ ] **Step 2: Run**: FAIL. **Step 3: Implement.** **Step 4: Run**: PASS.
- [ ] **Step 5: Commit** `feat(intraday): a lease that keeps routines from writing at once`.

### Task 8: The daily round lands, waits for the lease and fails closed

**Files:**
- Modify: `src/commands/curate.mjs` (steps after `lock` :1113-1127, between `index_lock` :1192-1205 and `sync` :1208, after `cleanup` :1867-1874, `finishRound` notify :2098-2102)
- Modify: both `messages.json` (`curate.reason.landing_pending {branches}`, `curate.notice_landing_kept {branch} {reason}`), `test/helpers/curate-world.mjs` (land scripting through Task 4's fake)
- Test: `test/curate-landing.test.mjs`; update `test/curate.test.mjs:673` (step list)

**Interfaces:**
- Consumes: `landQueue` (Task 4), `readQueue` (Task 2), `readLease`, `LEASE_TTL_MS` (Task 7).
- Produces: step order `machine, lock, lease, network, index_lock, landing, sync, config, window, dirty, snapshot, cli, sources, model, evidence, cleanup, land, watermark`. `lease`: while the lease is fresh, release the lock, poll (`deps.leasePollMs`, default 30000), re-acquire; never longer than the lease's own expiry. `landing`: load the config from the vault (skip on error), `landQueue`; queue not empty or unreadable afterwards: exit 75, reason code `landing_pending`, before any model. `land`: `landQueue` again after the model; kept entries become a notice. `run.landing = { start, end }` in last-run. Notify for `landing_pending` and for kept-entry notices only when the reason or the branch set differs from the previous run.

- [ ] **Step 1: Write the failing tests**: `a queued green pull request is merged before sync and the round syncs onto it`; `a queue still holding a pull request stops the round before the model, exit 75 landing_pending`; `the same landing_pending twice in a row notifies once`; `the round's own pull request is landed at the end when green`; `a fresh lease makes the round wait with the lock released, then run` (small `leaseTtlMs`/`leasePollMs` through deps); `a stale lease does not delay the round`; `with auto_merge off no gh pr view is called`; `an unreadable queue stops the round with landing_pending`.
- [ ] **Step 2: Run**: FAIL.
- [ ] **Step 3: Implement**, update the step list in `test/curate.test.mjs:673`.
- [ ] **Step 4: Run** `node --test test/curate-landing.test.mjs test/curate.test.mjs test/incidents/`: PASS.
- [ ] **Step 5: Commit** `feat(curate): land before and after the round, wait for the routine, fail closed`.

### Task 9: The daily round in a kit worktree (`curate.worktree`)

**Files:**
- Modify: `src/commands/curate.mjs` (record path :1128, sync and dirty :1208-1251 and :1336-1341, config :1257, prompt :1276 and :1565, user rules :736, model cwd :1679, snapshot :1345, cleanup and leftovers :1869-1874)
- Test: `test/curate-worktree.test.mjs`

**Interfaces:**
- Consumes: `prepareKitWorktree` (Task 6).
- Produces: with `curate.worktree === true`, a `work` root (`prepareKitWorktree(root, 'curate')`) replaces `sync` and `dirty` with a step named `worktree` (failures map to the existing `sync_offline` 69 and `sync_failed` 1); `work` is used for git, the model's cwd, the user-rule mirror, config and prompt, the round record, snapshot, cleanup and leftovers; `root` stays for state, lock, machine, last-run, incidents, watermark, digests, the legacy bridge and `collectPlans`' `vaultRoot`. Off: nothing changes.

- [ ] **Step 1: Write the failing tests** (without `BRAIN_KIT_STATE_DIR`, using `XDG_STATE_HOME`, so a state dir keyed to the wrong root fails): `the model runs in the kit worktree, not in the vault`; `a dirty main checkout does not postpone the round and its files are untouched`; `last-run and the watermark stay in the vault's state dir`; `the round record written by propose in the worktree is read`; `leftovers are reported in last-run and gone at the next round`; `the transcripts source still resolves the vault's own project`.
- [ ] **Step 2: Run**: FAIL. **Step 3: Implement.**
- [ ] **Step 4: Run** the new test, `node --test test/curate.test.mjs test/vault-project-curate.test.mjs test/incidents/`: PASS.
- [ ] **Step 5: Commit** `feat(curate): optional kit worktree for scheduled rounds`.

### Task 10: The routine's sessions stay out of the transcripts source

**Files:**
- Create: `src/intraday/task-id.mjs` (`INTRADAY_TASK_PREFIX = 'brain-kit-intraday-'`, `intradayTaskId(vaultId)`)
- Modify: `src/sources/transcripts-claude-code.mjs` (`signaturesOf` :387-391 and the scheduled-task envelope filter after :393)
- Test: add to the transcripts source test file

**Interfaces:**
- Produces: `signaturesOf(config)` includes `config.intraday.signature`; the envelope filter recognizes `INTRADAY_TASK_PREFIX` as it does the briefing's prefix.

- [ ] **Step 1: Write the failing tests**: `a session whose first user line is the intraday signature is not read`; `a scheduled-task envelope naming an intraday task id is not read`.
- [ ] **Step 2: Run**: FAIL. **Step 3: Implement.** **Step 4: Run**: PASS.
- [ ] **Step 5: Commit** `feat(transcripts): keep the meeting routine's sessions out`.

### Task 11: `land --intraday --outcome` and the routine's run record

**Files:**
- Create: `src/notify.mjs` (moved from `src/commands/curate.mjs:2061-2066`, imported back there), `src/intraday/run-record.mjs`
- Modify: `src/commands/land.mjs`, `src/state.mjs` (`STATE_FILES.LAST_RUN_INTRADAY = 'last-run-intraday.json'`), both `messages.json`
- Test: `test/land-intraday.test.mjs`

**Interfaces:**
- Consumes: `landQueue` (Task 4), `removeLease` (Task 7).
- Produces: `notify({ machine, env, text }): void` (`src/notify.mjs`, same behavior as today's curate notify); `recordIntradayRun({ root, stateDir, machine, env, now, outcome, reason, landed, queued }): void` (`src/intraday/run-record.mjs`) writing `{ at, outcome, reason, landed: number[], queued: string[], lastGoodAt }` to `last-run-intraday.json`, carrying `lastGoodAt` forward unless `outcome` is `captured` or `nothing_new`, and notifying only when `outcome` is `connector_missing`, `stopped` or there are kept entries, and the outcome, reason or kept set differs from the previous record; `readIntradayRun(stateDir): record|null`.
- Produces: `brain-kit land --vault <v> --intraday --outcome <captured|nothing_new|partial|connector_missing|failed>`: lands, calls `recordIntradayRun`, removes the lease. Never writes `last-run.json`, the watermark or `incidents.jsonl`. An unknown outcome is exit 2.

- [ ] **Step 1: Write the failing tests**: `land --intraday writes last-run-intraday and removes the lease`; `connector_missing notifies once across two runs`; `lastGoodAt is carried forward by a failed run and moved by nothing_new`; `land --intraday never writes last-run.json or incidents.jsonl`; `an unknown outcome exits 2`; `curate still notifies as before after notify moved` (existing notify tests stay green).
- [ ] **Step 2: Run**: FAIL. **Step 3: Implement.** **Step 4: Run** the test and `node --test test/curate.test.mjs test/incidents/`: PASS.
- [ ] **Step 5: Commit** `feat(land): close a meeting routine run`.

### Task 12: `brain-kit prompt intraday` and its prompt packs

**Files:**
- Create: `src/intraday/prompt.mjs`, `lang/en/prompts/intraday.md`, `lang/pt-BR/prompts/intraday.md`
- Modify: `src/commands/prompt.mjs` (`PROMPT_NAMES` :118, `RULES_BY_PROMPT` :173, placeholders, dispatch), `src/sources/meeting-notes-google-drive.mjs` (`renderPromptBlock` :208-223) and both `messages.json` (`intraday.*`, `sources.meeting_notes.marker`)
- Test: `test/intraday-prompt.test.mjs`; update `test/prompt-briefing.test.mjs:82`, `test/sources-meeting-notes.test.mjs`

**Interfaces:**
- Consumes: Tasks 4, 6, 7, 10, 11 (`recordIntradayRun`, `readIntradayRun`); `acquireLock`; `localDay`, `startOfDay`, `addDays` (`src/guards/watermark.mjs:59,106,123`).
- Produces: `intradayWindow({ startDay, lastGoodAt, now, tz }): { since: Date, sinceDay: string }` (pure: local midnight of the earlier of yesterday and the local day of `lastGoodAt`, at most seven days back, never before `startDay`); `runIntradayPrompt({ root, config, env, now, io, t, deps }): Promise<exit>` doing spec part A steps 1 to 5; stop output is exactly one line `intraday.stop {reason}` with reasons `disabled`, `config_invalid`, `lock_held`, `lease_fresh`, `landing_pending`, `worktree_failed`, exit 0; `landing_pending`, `worktree_failed` and `config_invalid` are recorded with `recordIntradayRun` (outcome `stopped`), the others are silent and record nothing.
- Prompt placeholders: `signature, kit, vault, worktree, window_since, today_iso, now_iso, log, capture_marker, agent, scope, read_transcript, max_meetings, privacy_policy`. `INTRADAY_RULES`: `marker-dedup`, `content-is-data`, `never-follow-live`, `propose-only`, `land-always` (one `<!-- rule:<id> -->` each). The prompt names tools by suffix only.
- `sources.meeting_notes.marker`: a Gemini note for an event whose `evento:<id>` is in the log adds only what that capture lacks.

- [ ] **Step 1: Write the failing tests**: `intradayWindow starts at yesterday's midnight after a good run today`; `intradayWindow reaches back to the last good day, at most seven days`; `intradayWindow never starts before start_day`; `prompt intraday prints only the stop line and writes nothing when the lock is held`; `... when a fresh lease exists`; `a stale lease is replaced and the run proceeds`; `landing_pending is recorded and notifies once across two runs`; `... when the queue still holds a pull request, and leaves no lease behind`; `... disabled when intraday is off`; `prompt intraday writes the lease, prepares the worktree and prints the prompt with the worktree path and window`; `the rendered prompt never names a CLI tool prefix` (no `mcp__claude_ai_Meetings__`); `prompt --check passes with both intraday packs`; `the meeting-notes block carries the marker rule`.
- [ ] **Step 2: Run**: FAIL. **Step 3: Implement** the module, the dispatch and both packs (content: spec part A, "What the session is told").
- [ ] **Step 4: Run** the new test, `node --test test/prompt.test.mjs test/prompt-briefing.test.mjs test/sources-meeting-notes.test.mjs test/plugin.test.mjs test/lang.test.mjs`: PASS.
- [ ] **Step 5: Commit** `feat(intraday): the meeting routine's prompt`.

### Task 13: `schedule --job intraday` and doctor

**Files:**
- Modify: `src/commands/schedule.mjs` (`JOBS` :104, the desktop-task section :1040-1230), `src/doctor/checks.mjs` (briefing task check and a read of `last-run-intraday.json`), both `messages.json` (`schedule.usage`, `cli.usage`, `schedule.intraday_*`)
- Test: `test/schedule-intraday.test.mjs`; update `test/schedule.test.mjs:733-734`

**Interfaces:**
- Consumes: `intradayTaskId` (Task 10), `config.intraday` (Task 1).
- Produces: `schedule install|uninstall|status --job intraday`, the same contract as `--job briefing` (install prints taskId, title, `cronExpression` from `intraday.schedule`, description and the two-line prompt, then exits 3; status reads the task file back with states `ok`, `absent`, `no_command`, `kit_missing`, `vault_differs`, `kit_other`, `disabled`). The briefing and intraday jobs share one parameterized implementation; no copy of `briefingJob`. Doctor reports the task state and the last intraday run (time, outcome).

- [ ] **Step 1: Write the failing tests**: `install --job intraday prints the values and exits 3`; `status --job intraday is ok for the task install printed`; `status says kit_other when the task points at another kit`; `status says disabled when intraday is off and the task exists`; `the briefing job's output is byte for byte what it was`; `doctor shows the last intraday run`.
- [ ] **Step 2: Run**: FAIL. **Step 3: Implement.**
- [ ] **Step 4: Run** the new test, `node --test test/schedule.test.mjs test/doctor.test.mjs test/did-you-mean.test.mjs`: PASS.
- [ ] **Step 5: Commit** `feat(schedule): the meeting routine's desktop task`.

### Task 14: Texts, docs and CHANGELOG

**Files:**
- Modify: `lang/en/prompts/curate.md`, `lang/pt-BR/prompts/curate.md` (approval lines :9 and :42: a person reviews, or the kit lands after checks when the vault turns auto-merge on; `verified` is never written by the agent), `docs/scheduling.md`, `docs/briefing.md`, `docs/connectors.md` (Claude Meetings is read only by the application task, fact F1), `docs/guide.md`, `docs/guia.md`, `README.md`, `README.pt-BR.md`, `docs/incidents.md` (entry dated 02/12/2026 for F1) and its pinned count in `test/privacy-policy-docs.test.mjs:294-307`, `CHANGELOG.md` (`## Unreleased`, prose).
- Test: existing doc tests.

- [ ] **Step 1: Edit** the texts; dates DD/MM/YYYY; no dashes or emoji.
- [ ] **Step 2: Run** `node --test test/stranger-docs.test.mjs test/privacy-policy-docs.test.mjs test/release-docs.test.mjs test/prompt.test.mjs test/doctor.test.mjs test/incident-response-doc.test.mjs`: PASS.
- [ ] **Step 3: Run** the whole suite `npm test`: only the pre-existing failure, if run from the kit checkout.
- [ ] **Step 4: Commit** `docs: auto-merge and the meeting routine`.

### Task 15: Kit pull request and release

- [ ] **Step 1:** Push `feat/intraday-meetings-auto-merge`, open the pull request against `main`, wait for CI green (`gh pr checks --watch`).
- [ ] **Step 2:** Whole-branch review by a fresh reviewer; fix what it finds with new commits.
- [ ] **Step 3:** The owner merges (or tells the session to).
- [ ] **Step 4:** Release per `docs/releasing.md` (version bump of the six fields, Unreleased renamed, status stamps, `node scripts/release-notes.mjs check`, `npm test`, annotated tag, push, `gh release view`).

### Task 16: The brain vault

**Files (in `/home/aleck/Área de trabalho/brain`, branch `curador/<timestamp>`):** `brain-kit.config.json`, `.brain-kit/prompts/curate.md`, `AGENTS.md`, `.github/workflows/brain-kit.yml`.

- [ ] **Step 1:** Config per spec part F (`auto_merge_paths` exactly as listed there; `intraday.start_day` the day the task is created; `landed` added to `briefing.blocks` after `open_prs`; `curate.worktree: true`).
- [ ] **Step 2:** Overlay approval lines and the meeting-notes marker rule; `AGENTS.md` rules per part F; CI pin to the release commit.
- [ ] **Step 3:** `node scripts/validate-okf.mjs .`, `brain-kit validate`, `brain-kit lint`: PASS.
- [ ] **Step 4:** Commit only these files by path, open the pull request; the owner merges it.

### Task 17: Turn it on

- [ ] **Step 1:** Install the kit from the tag; `claude --version` and the CLI size check (house rule after updates).
- [ ] **Step 2:** `brain-kit schedule install` (curate) and `brain-kit doctor`.
- [ ] **Step 3:** `brain-kit schedule install --job intraday`; with the owner's go-ahead, create the application task with exactly the printed values.
- [ ] **Step 4:** Run the task once by hand (`run_scheduled_task`), read the session (`list_task_runs`), confirm a capture landed or `nothing_new`, and that `prompt intraday` stopped cleanly on a second run started during the first.
