# Scheduling the curator

`brain-kit curate` runs one curator round: it reads the Claude Code sessions you had
since the last round, and your calendar and meeting notes when you have turned them on,
gives them to a model that can act only through the kit's own commands, and ends with a
pull request against your vault that you review and merge.
`brain-kit schedule install` makes that happen on its own a few times a day. This page
explains what a round does, when it runs, how it knows which days it has already read,
and what to look at when it seems to do nothing.

Every date on this page is written DD/MM/YYYY. What isolates the model from your own
Claude Code settings, and why, is in [security.md](security.md); how a round reaches your
calendar and meeting notes is in [connectors.md](connectors.md). The failures that shaped
each step are in [incidents.md](incidents.md).

## Before the first round

```bash
brain-kit machine set transcripts_dir ~/.claude/projects    # the default; set it only if yours differs
brain-kit machine set notify_command '["notify-send", "brain-kit"]'
brain-kit curate --dry                                      # what a round would do, nothing written
brain-kit curate --check                                    # every step up to the model, repairs included; no model call
brain-kit curate                                            # one real round
brain-kit schedule install
brain-kit doctor
```

`--check` is not a pure preview: it moves an orphaned index lock aside as a round would
(step 4b) and, when the window is not empty, reinstalls a launcher stub an npm install left
behind (step 10).

`sources.transcripts.include_projects` in `brain-kit.config.json` lists the Claude Code
project directories (the names under `~/.claude/projects`) whose sessions feed the vault.
Nothing outside that list is ever offered to the model. An empty list makes every round
refuse to run, and `doctor` says so. An entry of the list is one of two things:

- `"{vault}"`: the project of this vault, on whatever machine it is opened. It is what
  `brain-kit init` writes for you, and what to write when the list is empty.
- The name of a project directory, written out, as the next paragraph explains.

The string `"all"` takes the place of the whole list (below).

Claude Code names a project's directory after the folder its sessions ran in: the absolute
path with every character that is not a letter or a digit replaced by a dash, one dash for
each. The vault at `/home/ana/brain` is `-home-ana-brain`, one at `/home/ana/My Notes/brain`
is `-home-ana-My-Notes-brain`, and an accented letter or a dot is a dash too. The name comes
from the real path of the folder, so a link or a trailing slash is followed first.

That name depends on the path of the clone, and `brain-kit.config.json` is versioned: it
travels to every machine that clones the vault. A name written out is right on the machine
that wrote it, and on a clone at another path (`/Users/ana/my-brain` against
`/home/ana/my-brain`) it names a project that is not there. `"{vault}"` is the entry that is
right on both: on each machine it means the project Claude Code names for that clone's
folder, by the rule above. It is the only entry of its kind, so any other string between
braces is a project name that will not be found, and `doctor` says so. It can stand beside
names (`["{vault}", "-home-ana-code"]`). A vault whose path is longer than 200 characters has
no `{vault}`: Claude Code shortens the name of such a path in a way the kit cannot predict,
so the entry stands for nothing there, `doctor` and the round say so, and the project has to
be listed by its name (or with `"all"`).

Claude Code makes the vault's project directory the first time a session runs in the vault,
so until then the project has no sessions yet, which is no fault: `doctor` is `ok` and says so
(the line shows with `brain-kit doctor --verbose`; the default report leaves the `ok` lines
out), and a round treats it as a project with no sessions, an empty window (`curate --dry`
says so in a line; the round exits 0 with nothing to curate, and the day closes empty). That
holds for `"{vault}"` and for the vault's own name written out. A name that is not the
vault's own and is not there is reported as missing. And it holds while the kit looks where
Claude Code keeps its projects: with `CLAUDE_CONFIG_DIR` set, name that folder with
`brain-kit machine set transcripts_dir`, or the vault's own project missing from
`~/.claude/projects` is a missing project like any other (for `"{vault}"`, `doctor` and the
round then point at `machine.json`, not at the configuration, since the entry is right and
the folder it is looked for in is this machine's).

A vault that an earlier `brain-kit init` made lists its project by the name it had on the
machine that created it. That keeps working there, unchanged: nothing rewrites a
configuration for you. On a second machine, where the clone is at another path, that name is
a project that is not there, and `doctor` fails `include-projects`: first because the
projects folder does not exist (Claude Code never ran on this machine), then because the name
is not in it, and both messages say the way out.

To switch, first bring the kit up to date: every machine that opens the vault needs a kit
that knows `"{vault}"`. An older kit reads it as the name of a project, so its `doctor` fails
`include-projects` with advice that does not help (point `machine.json` elsewhere, or fix the
names in `brain-kit.config.json`: do not, that would write this machine's name over the entry,
the failure above again) and its rounds refuse. Install the new kit on every machine, then
run `brain-kit update` with it before you touch the entry, once, on the machine where you will
edit the file: the other machines only install the kit. `brain-kit update` sets `kit_version`
in `brain-kit.config.json` to the running kit's version (that one value, in the working tree,
the rest of the file as it was) and refreshes the kit's own files you have not edited. An older
kit then warns in `kit-version` and `manifest-valid` and refuses to run `update`, which names
the real cause; a vault whose entry was changed by hand keeps its old `kit_version`, both
checks say ok, and nothing points at the kit.

Then replace the entry with `"{vault}"` and propose the file like any other change:
`brain-kit propose "<summary>" --only brain-kit.config.json` (add the files `update` reported
as updated, if any), merge the pull request, then run `brain-kit sync` on each machine. Leave
the file uncommitted until the pull request is merged: committed before `propose`, it leaves
nothing to propose, and committed after, it makes `sync` refuse later, saying the branches have
diverged. Do not repair the failure by writing the second machine's name there: the file is
shared, and the first machine's rounds would stop reading their own sessions.

If `update` was run on another machine too, that machine's copy of `brain-kit.config.json`
(and of any other file `update` refreshed) is changed and uncommitted, and its `sync`
postpones (exit 75), naming the files. Do not propose them: that copy still has the
machine-specific name, and the pull request would put it back over `"{vault}"`. Discard those
changes with `git restore <the files>` (the merged pull request carries the same
`kit_version`) and run `brain-kit sync` again.

To feed the vault from every project instead, write the string `"all"` in place of the list:
`"include_projects": "all"`. Nothing reads every project unless the configuration says so in
those words, and it is your choice to make: every session on this machine becomes something
a round may read. Each round lists the transcripts directory again, so a project you start
tomorrow is read from tomorrow on. `sources.transcripts.exclude_path_patterns` still
applies: a directory a pattern covers whole (such as `/-tmp-` for scratch folders) is no
project at all, and a file a pattern names is left out as with a list. With
`--only include-projects`, `doctor` says `all (N project(s) today)`. Any other string is
refused as configuration, and a list holding "all" names a directory called `all`.

"all" that finds no project directory reads nothing, and so does a list none of whose
projects exists: the transcripts source then counts as failed, never as empty, and its mark
never moves on it, whether the transcripts are required or best effort. With them in
`curate.sources.required`, the default, every round refuses to run (exit 1). With them in
`curate.sources.best_effort`, the round goes on with its other sources and does not exit 4
for them, and their days stay open. `doctor` fails in both cases. The one exception is the
case above: a list that names only the vault's own project, before any session has run in
the vault, is a project with no sessions, not a list none of whose projects exists.

The calendar and the meeting notes are off until you turn them on:
[connectors.md](connectors.md) says how, and `brain-kit doctor --only connectors --probe`
checks, without a round, that their connectors are there.

## What a round does, step by step

The order is fixed and tested; each step exists because doing it later, or not at all,
once broke a real routine.

1. **The vault and its machine file.** No `machine.json`, or an invalid one: exit 2.
2. **`--dry` stops here.** It prints the window, the sources and each one's days, the
   files each source would offer and how many digests a round would write for them, the
   launch mode with every user rule that refuses connector mode, the full command line of
   the model, the round's limits and the privacy policy in effect, in one line, reading the
   configuration as it is in the working tree now, unsynced. It takes no lock and writes
   nothing, no digest included.
3. **The vault lock.** Another kit command holds it (a `propose` of yours, a run of the
   meeting routine, another round): the round looks again every five seconds for up to two
   and a half minutes (`lock_wait` in the log), because the meeting routine holds it for
   seconds and its runs can fall on the round's own hours; still held then, or a lock whose
   holder cannot be read: exit 75 naming the holder. `--check` never waits. Once it holds the lock, a round (never `--check`) removes the
   digests a round killed outright left behind. With `paths.legacy_lock` set, the legacy lock too
   ([below](#moving-from-a-legacy-lock)): held, exit 75 naming the file; unusable, exit 1.
   `last-run.json` records a held lock as `lock_held` and every other refusal of this step
   (a legacy lock that cannot be used, a file system without hard links, a vault that is
   not a repository, a reclaim that died) as `lock_unusable`, with its own exit code.
3b. **The meeting routine's lease** (`lease_wait`, `lease_done` in the log). A fresh
   lease, in the git common directory, means a session of the meeting routine
   ([below](#auto-merge-the-kit-worktree-and-the-meeting-routine)) is writing. The round
   waits with the lock released, so that session's own `propose` and `land` can take it,
   and looks again under the lock, never longer than the lease's 30 minutes. A lease still
   fresh after that long belongs to a newer run: exit 75 (`lease_held`).
4. **The network.** The round waits for a connection, up to two minutes, by running
   `machine.network_check` or, when that is unset, by opening a connection to the model's
   endpoint. None: exit 69. A `machine.network_check` that answers in under 100
   milliseconds (`curate.network_min_wait_ms`) on its first try is accepted but noted as
   "did not wait" in the log and in `last-run.json`: it may be answering about something
   other than the connection. The default connection is never noted: it proves a
   connection, however fast it answers. The note is never a failure, but the morning briefing and `brain-kit
   preflight` repeat it (see [Incidents](#incidents-what-the-rounds-leave-behind)).

   **4b. An orphaned index lock** (the `index_lock` step in the code). Before sync meets
   it, an `index.lock` in this working tree's git directory that cannot belong to a live
   git command is renamed to `index.lock.stale-<YYYYMMDDTHHMMSS>` beside itself, never
   deleted. All four must hold: the file is empty (a commit waiting in an editor has
   already written the new index into its lock), it is more than 10 minutes old, no
   operation (rebase, merge, cherry-pick, revert, bisect) is half done, and the tree has no
   change of its own. The move is said on the output and in the log, and recorded in the
   round's `repairs`. Any other lock stays where it is, and so does one the file system
   refuses to rename (`EBUSY`, `EPERM` on Windows): the log says it was kept, and sync then
   fails with git's own words. This step never ends the round. The stale file can be
   deleted by hand.
   **4c. The landing queue** (the `landing` step; only when the queue holds something, and
   `--check` only says what it holds, it lands nothing). Before sync, the round lands the
   pull requests `propose` queued earlier, under the rules at the default branch's fetched
   tip ([below](#auto-merge-the-kit-worktree-and-the-meeting-routine)). Anything still
   queued afterwards, or a queue that cannot be read, stops the round before any model:
   exit 75, `reasonCode` `landing_pending`, so a capture waiting to land is never captured
   a second time. It is notified by the rule the meeting routine shares
   ([below](#auto-merge-the-kit-worktree-and-the-meeting-routine)): a pull request kept for
   a reason a person must act on at once, a wait only once the same wait has been seen for
   two hours, and each condition once, whichever routine meets it first. A queue that cannot
   be read is notified once per change.
5. **Sync.** The default branch is brought level with its remote. Behind: fast-forward.
   Diverged: exit 1, because retrying cannot fix it and a person has to reconcile the two
   histories. An operation in progress or a dirty tree in the way: exit 75. The reasons
   of a sync that is diverged, postponed or failed carry git's own line where git said one,
   else the last line sync wrote, never "see the message above". When that line says the remote's host cannot
   be reached (could not resolve a host name, name or service not known, temporary failure
   in name resolution, nodename nor servname provided, network is unreachable), the round
   exits 69 with `reasonCode` `sync_offline`: a machine just back from sleep whose name
   resolution is not up, a known cause that the next window retries, with no mark moved. A
   failure of git itself (a fetch, a checkout or a fast-forward git refused, or a git command
   that could not run) is exit 1 `sync_failed`, unless git's line is one of the name
   resolution errors above, which is exit 69 `sync_offline`; a `sync_failed` reason ends by
   saying that the cause is not one the kit knows.

   With `curate.worktree: true` this step is `worktree` instead: the round prepares its own
   checkout, a kit-owned worktree at the default branch's fetched tip, with anything an
   earlier round left there discarded, and works there from here on (git, the model, the
   configuration and prompt, the round record, the cleanup and the leftovers). The vault's
   working tree is never checked or written, so a person's uncommitted edit neither
   postpones a round (step 8 does not apply) nor ends up in a pull request. It is only
   fast-forwarded, because the briefing reads it: once the worktree is prepared, and again
   after a closing landing (step 15b) that merged something, and only when it is on the
   default branch, no operation is half done, `git status` shows nothing, no ignored file is
   in the way and the fetched tip descends from its HEAD. Otherwise it is left exactly as it
   is (no branch switched, no stash, no reset) and the round goes on; either way the log says
   so in one line (`fast_forward`). `--check` never touches it. Offline: exit 69
   `sync_offline`; any other failure: exit 1 `sync_failed`. The lock, the state directory,
   the watermark and the transcripts source stay the vault's.
6. **The configuration and the prompt, as synced.** Only now, so a change you merged
   upstream is what runs. A `curate.prompt` that points outside the vault, or a rule in
   `curate.allowed_tools_extra` that grants a path or command tool with no scope: exit 2.
   From here on the round speaks the vault's language (`lang`), whatever the scheduler's
   environment says: its output, `last-run.json` and the notification.
7. **The window**, from the watermark (below). Nothing open: exit 0, "up to date".
8. **A clean tree.** Any uncommitted file postpones the round: exit 75, naming every file
   with its modification time.
9. **The round's own snapshot**, so the `propose` the model runs can tell what the round
   wrote from what was already there.
10. **The CLI.** `claude_bin` must be a real program: not missing, not a launcher of a few
    hundred bytes left by an interrupted install, and `--version` must print a version.
    Otherwise exit 1. A launcher stub is repaired first, when all of this holds: it is not
    Windows (npm's launcher there is a batch file, named as such), the stub is inside an npm
    package of the CLI (`<package>/bin/<file>`, the `package.json` above it naming that
    package), the package's `install.cjs` is a regular file, not a link, and the stub is more
    than 10 minutes old, so an install in progress, the CLI's own update included, is never
    raced. The round then runs that installer with your environment (never the round's, which
    carries its token), no shell and a 120 second limit, checks the CLI again and records
    `cli_reinstalled` with the version in `repairs`. The installer needs no network. When it
    fails or leaves the CLI unusable, the round exits 1 as before (`cli_stub`), and its
    reason adds that the repair was tried and quotes the installer's first line of error
    output. A stub that is not eligible exits 1 as before with nothing tried; the log's
    `cli_repair` line says which condition failed.
11. **The sources, each over its own days.** Every source reads only its own open days,
    the days of the window after its own mark (see the watermark, below). A listed source
    that is off is recorded in `last-run.json` (`notConfigured`); when it is off for any
    reason but its own `"enabled": false` (half configured, such as a calendar listed with
    no `enabled`), the round also says so, and a required source that is off stops the
    round: exit 1. A source with no open day of its own is not collected, not offered and
    not advanced. For the transcripts: a required source that is misconfigured (no
    projects, a missing transcripts directory, every listed project missing): exit 1, and
    no mark moves. A required source listing a file it cannot read (an I/O error, a file of
    which no line is JSON, a conversation none of whose messages carries a timestamp this
    version can read, or a path no read rule can name exactly): exit 4 before the model,
    naming the file, since no round could close its day. The transcripts cap
    (`curate.caps.transcripts`) takes whole days, oldest first: the days that do not fit
    wait for the next round and are said on the output, in the log and in
    `last-run.json`, and this round curates, and advances through, only the days it took;
    a first open day that alone passes the cap: exit 4 before the model, naming the day and
    the counts. A window whose offered sources are all local and hold nothing advances the
    marks and exits 0 without calling the model; a connector source never counts as empty
    that way, since an empty day of a calendar is a listing still to prove. Each transcript
    the plan keeps is given a digest, built in memory ([below](#what-the-model-reads-of-a-transcript));
    the model is granted those digests, never the transcripts, and the days the digests
    cannot hold whole wait for the next round, said like the cap's. A state directory
    whose path holds a character no read rule can name exactly (`* ? [ ] { } ( ) \ ,`,
    from a vault folder named `Notes (old)`, say): exit 1 (`digest_dir_unsafe`) before
    the model; `brain-kit doctor` (check `digest-dir`) says it before any round, and the
    fix is to rename the vault's folder, then `brain-kit machine register --from <its
    previous path>` and `brain-kit schedule install`.
12. **The launch mode.** With a connector source to read, the round reads your Claude Code
    user settings and mirrors every allow rule in them as a deny: connector mode, unless a
    rule refuses it, in which case every connector source gets the state
    `blocked_by_user_rules` and the round runs isolated, on the transcripts alone. Without
    one, the isolated mode ([security.md](security.md), [connectors.md](connectors.md)).
    **`--check` stops here.** It prints the plan, the mode, every rule that refused it,
    the command line, the round's three limits, the privacy policy line and the prompt's
    size. It has passed steps 4b and 10 on the way, so it can move an orphaned index lock
    aside and run the CLI's installer over a launcher stub, exactly as a round would. What it
    repaired goes to the log (the lock move also to the output); it writes no `last-run.json`
    and no incident.
13. **The model.** The round writes the digests, says every one it had to cut, and then
    its three limits and the privacy policy in effect, one line: what the model is told to
    record about personal and sensitive subjects (`privacy.sensitive`,
    `privacy.never_topics`; [security.md](security.md), "What the curator records"), the
    same line the parameters block hands it. The cost cap: `curate.budget_usd`, the
    default of 5 USD when the key is left out, or none when it is `null`, in which case the
    command line carries no `--max-budget-usd` at all. The turn limit: `curate.max_turns`,
    the default of 100 when the key is left out, or none when it is `null` (no
    `--max-turns`). The time limit: `curate.timeout_minutes`, a number of minutes (at
    most 35791, the longest Node's timer holds) after which the model is killed and the
    round exits 1 (`timed_out`), or none when it is `null` or left out, the default: the
    model then runs until it ends by itself ([a round that hangs](#a-round-that-hangs)).
    The prompt goes on standard input. The first
    event the CLI prints says which permission mode, hooks, MCP servers, built-in tools and
    memory folders are in effect; if it is not exactly the isolation of the mode the round
    asked for, the model is stopped at once: exit 1. In connector mode the same event says
    each connector's state: a connector that needs authentication, failed, is absent, lacks
    its tools or reports a status the kit does not know makes the round kill the model
    before its first turn and launch once more without that source, told it is unavailable
    and forbidden to reach it any other way. There is never a second relaunch, and a
    connector still connecting (`pending`) stays in the round. When nothing is left for a
    model to read, no second launch happens at all. The model runs in a process group of
    its own, and the whole group is killed at the time limit, when one is set, or when the round is
    interrupted (SIGINT, SIGTERM, SIGHUP, SIGQUIT, or a rarer signal that would end it:
    SIGUSR2, SIGALRM, SIGXCPU, SIGXFSZ, SIGVTALRM, SIGPROF, SIGPWR where the system has
    it), so no command it started outlives the round. A hook event later in the stream
    kills the model the moment it is seen, and the reason says the model had already
    started. A SIGKILL of `curate` itself cannot be handled: the model then keeps running
    until it ends, and the lock is taken back as stale only after that.
14. **What the model read.** For every file the plan offered, the round looks for a
    successful Read of exactly that path; for the calendar, a listing of each calendar that
    covers its window with the event-type filter and every page; for the meeting notes, the
    literal title search with its bound, to its last page ([connectors.md](connectors.md)).
    It also reads the model's last line, which names every source the round offered, and
    the record of every pull request the model's `propose` opened.
15. **Cleanup.** Every file the round proposed that is still byte for byte what was pushed
    is brought back to the default branch's content, so the next round does not stop on a
    dirty tree made by this one.

    **15b. The closing landing** (`land` in the log, `landing.end` in `last-run.json`). With
    auto-merge on, the round lands what it just queued, outside the model, once the pull
    request's checks pass. What stays queued is notified by the same rule as step 4c.
16. **The exit code**, first match wins: isolation broken 1; interrupted or timed out 1;
    an expired login 69 (`auth_expired`, [below](#when-the-login-expires)); a spent usage
    limit 75 (`usage_limited`, [below](#when-the-usage-limit-is-spent)); the model failed
    69 (an API error) or 1, the reason quoting the start of the CLI's error text when the
    run ended in an error result and, for the exit 1 (`model_failed`), ending by saying that
    the cause is not one the kit knows; a required source whose mark would
    not advance 4 (a file not read, or no `BRAIN_KIT_SOURCES` line reporting it); a round
    record that cannot be read 1; anything still dirty 1; a pull request not opened 3
    (the reason names the branch and the `gh pr create --head <branch> --fill` that opens
    it); otherwise 0. A best-effort source (the calendar and the meeting notes, by
    default) never changes it, read or not.
17. **The watermark** advances, only on exit 0 or 3, each source through its own last day
    (below).
18. **Always:** the round's digests are removed (unless the stream is kept), on a failure,
    an exit 4 or a signal as on a success; `last-run.json` is written, a line goes to
    `incidents.jsonl` when the round failed, repaired something or ran the model to its end
    ([below](#incidents-what-the-rounds-leave-behind)), the log gets its last line, the lock
    is released
    (the model's process group is already dead), and `machine.notify_command` runs on any
    non-zero exit, with the reason as its last argument, and once more for each
    best-effort connector source whose state changed since the last round.

## The windows, and why daytime

The default windows are 09:30, 14:00 and 20:00, set in `curate.schedule`. Every window
must fall between 07:00 and 22:59; `schedule install` refuses anything else. A round
scheduled overnight does not run at night: the laptop is asleep, the scheduler fires at
resume instead, and the round starts before the network is up (incident of 14/09/2026).
Three windows are retries of one another: a round that was postponed at 09:30 runs again at
14:00. That is safe only because of the watermark, which makes a second round of the same
day a no-op.

The windows fire on the machine's clock. The round itself counts days in
`vault.timezone`, and `schedule install` warns when the two clocks differ.

The entry runs the round with a `PATH` of its own, not your shell's: `machine.path_extra`,
the directory of `claude_bin`, node's directory and the system directories. The model's
`propose` needs two commands on it: `brain-kit`, because the vault's pre-push gate runs the
`brain-kit` on `PATH`, and `gh`, which opens the pull request. On Windows it needs a third,
`git`, which Git for Windows keeps in a folder of its own (Claude Code also finds Git Bash
through it), and the `PATH` is joined at `;`. `schedule install` looks for each there, adds
the directory where your shell finds one that is missing, and refuses (exit 2) when your
shell does not find it either, saying how to install it. Run it again after moving one.
`doctor` (check `brain-kit-on-path`) reads the installed entry's `PATH` back and says when
it does not reach them.

What each platform does with a window missed while the machine was off or asleep:

- **systemd** (the reference on Linux): user units with `Persistent=false`, so a window
  missed while the timer was not running (the machine off) is skipped, not run late. A
  window that passed while the machine slept is not one of those: a realtime timer fires
  when the machine wakes, whatever `Persistent=` says (the unit started in the same second
  as the resume, on 07/10/2026 at 06:24:15 and on 09/10/2026 at 07:58:26). What absorbs that
  fire is the round's own wait for the network (step 4): a round that finds none, or that
  gets past the check and still cannot resolve the remote's host (`sync_offline`), ends
  with exit 69, and the next window tries again. A user timer runs only while you are
  logged in, unless lingering is enabled for your user: `loginctl enable-linger $USER`.
- **launchd** (macOS): launchd has no switch to skip a missed window. It fires once at wake
  for a window missed during sleep. The round's own network wait is what covers that.
- **cron**: a missed window is not caught up.
- **Task Scheduler** (Windows, the only platform there): one daily trigger per window with
  "run as soon as possible after a missed start" off, so a missed window is not caught up.
  The task runs as you and only while you are logged on to Windows: Windows keeps git's
  credential manager and gh's login for a logged-on session, and a round run outside one
  could not push. At each window a terminal window opens for as long as the round lasts;
  closing it stops the round. See [On Windows](#on-windows) below.

`brain-kit schedule status` compares what is installed with what `install` would write
now (the directories `install` added for `brain-kit` and `gh` are taken from the installed
entry, not from the shell `status` runs in), asks the scheduler whether the entry is enabled, and prints the next three fire times
and the last round's summary, both as DD/MM/YYYY HH:MM on the machine's clock.

## On Windows

Added on 06/10/2026, after the report of the first run of the kit on Windows 10 (the
incident of 05/10/2026 in [incidents.md](incidents.md)). Everything below is what the kit
does there; what was tested where is at the end.

`brain-kit schedule install` registers a task named `brain-kit-curate-<vault_id>` in the
Task Scheduler, from two files it writes under `%LOCALAPPDATA%\brain-kit\schedule`:

- `brain-kit-curate-<vault_id>.xml`, the task: one daily trigger per window, the account
  that installed it (by its SID) as the user it runs as, only while logged on, a new start
  ignored while one runs, no time limit of its own (`curate.timeout_minutes` is the round's).
  It is registered with `schtasks /Create /TN <name> /XML <file> /F`.
- `brain-kit-curate-<vault_id>.cmd`, what the task runs: it sets `PATH` and
  `LC_ALL=C.UTF-8` and runs `node <kit> curate <vault>`. A task of the Task Scheduler cannot
  set an environment of its own, so this file carries it, as the unit does on Linux. It
  switches its console to UTF-8 first, so a vault in a folder with an accent is read right.
  `TZ` is not set, unlike on the other platforms: the programs a round starts on Windows (git
  above all) do not read a zone name the way Node does, and the windows fire on the
  machine's clock anyway. `install` says when that clock and `vault.timezone` differ.

A percent sign anywhere in those paths (the vault, node, the kit, a `PATH` directory, your
user folder) is refused, since cmd.exe expands it even inside quotes.

`schedule status` reads the two files and asks the Task Scheduler for the task through
PowerShell's `Get-ScheduledTask`, whose state (Ready, Disabled, Running) Windows does not
translate. `schedule uninstall` runs `schtasks /Delete` and removes the files.

The rest of a round is the same as on Linux and macOS, with five differences the kit takes
care of:

- **Read rules.** Claude Code reads a path in a permission rule in POSIX form on Windows
  (`C:\Users\ana` is `/c/Users/ana`), so the round grants each digest as
  `Read(//c/Users/ana/...)`, and a backslash between folders is no longer a character a rule
  cannot carry. Before, every round with a transcript stopped before the model
  (`digest_dir_unsafe`).
- **The vault's project.** Claude Code names a project from a Windows path the same way,
  colon and backslashes included: the vault at `C:\Users\ana\my-brain` is
  `C--Users-ana-my-brain`, which is what `"{vault}"` resolves to.
- **The state directory.** Node reports the mode 0666 for every folder on Windows, so the
  0700 check meant nothing there. Who may open the state directory is its ACL: the kit makes
  it open to you, the system and the machine's administrators when it creates it (and when
  `init` or `brain-kit machine register` run), with `icacls`, by SID. `doctor` reads it back
  with PowerShell's `Get-Acl` and fails `state-dir-mode` when another account can open it;
  `brain-kit machine register`, run in the vault, closes it again.
- **The command line.** Windows caps a process's command line at 32 767 characters, and a
  round grants each digest by its own rule, some 120 characters each. When those rules would
  pass 16 000 characters (a week of catching up can list a few hundred digests), the round
  grants its digest folder instead, with one rule: the folder is the round's own and holds
  only the digests of the files its plan lists, so the grant reaches the same files.
- **claude.exe.** The round starts Claude Code with no shell, so it needs the native
  `claude.exe` (the official installer puts it in `%USERPROFILE%\.local\bin`). npm's
  `claude.cmd` is a batch file only cmd.exe starts: `doctor` and the round name it as such
  instead of failing on it.

What was tested where: the suite runs these paths on every machine through each function's
platform seam and stand-ins for whoami, icacls, PowerShell and schtasks, and the CI's
Windows job runs the same suite plus the tests that need Windows itself (a real lookup of
node and git, a real ACL, a real task registered, read back and removed). A full scheduled
round on a Windows machine in daily use has not been observed yet.

## What the model reads of a transcript

A session transcript is JSON, one line per event, and most of its bytes are tool results:
real ones run to hundreds of kilobytes, with single lines of more than a hundred, which the
Read tool refuses whole over 256 KB and in slices over 25 000 tokens
([incidents.md](incidents.md), 01/10/2026). So the model never reads one. Before it starts,
the round writes a digest of each transcript its plan keeps, one small text file each, and
hands the model those:

- only the messages whose own time falls inside the source's window (the days the round
  covers, never the file's modification time), in order of time;
- only what the person and the assistant wrote: a user message's text and the assistant's
  text blocks, never a tool call, a tool result or a thinking block, and never what Claude
  Code writes on its own: a line it marks as its own (`isMeta`, a compact summary), a user
  line whose `origin` says another program wrote it, and, from what you wrote, every block
  of its own tags wherever it stands (a system reminder appended after your words
  included); what you typed as a slash command or a `!` command stays. [security.md](security.md),
  "The digests", lists exactly what is filtered;
- one line per message, `[HH:MM user] <text>` or `[HH:MM assistant] <text>`, the time on
  the vault's clock (`[DD/MM HH:MM ...]` when the window spans more than one day), its
  whitespace folded to single spaces, each message cut at 1 800 characters with ` [...]`;
- under 24 000 bytes as Read prints it, its line numbers included. Every token covers at
  least one byte, so a digest is under Read's 25 000 tokens whatever its script (Chinese,
  emoji or a pasted blob as much as prose), and far under its 256 KB and 2 000 lines: it is
  always read whole. For prose that is about 22 000 characters;
- whole days only: when the source's days do not all fit one digest, the round offers the
  oldest days that fit whole in every digest, and the others stay open for the next round,
  which reads them; the round's mark stops at the last day offered whole. This is said in
  each digest's first line, in the prompt, on the round's output, in `last-run.json` and at
  the end of the round's reason. A first day that alone does not fit is the one cut: the
  digest keeps that day's most recent messages, and says what it left out, which no round
  reads;
- a first line naming the session and its project, the window, the time zone, how many
  messages the window held and how many the digest keeps, every cut and the days left, in
  the vault's language.

Those bounds are the Read tool's, not a policy. A transcript whose window holds no text at
all still gets its digest, which says so. The digests live in a folder of the state
directory only you can read ([security.md](security.md), "The digests"), and the round
removes them when it ends; `--dry` writes none and says how many a round would write, and
`--check` writes none either.

A vault with a curate prompt of its own (`.brain-kit/prompts/curate.md`) written before
the digests still tells the model to read a transcript from its `sampleLine`. That read is
denied, so such a round reads nothing and exits 4; `brain-kit prompt --check` warns about
it, and the round's reason says so when its model tried. Copy the rule `sample-from-end`
from the language pack's prompt into the overlay.

A curate prompt of its own written before 02/10/2026 carries the privacy rule as the fixed
sentence the template had then: its rule `third-party-privacy` holds no
`{{privacy_policy}}`, so `privacy.sensitive` and `privacy.never_topics` never reach its rounds,
whatever they say. `brain-kit doctor` (check `privacy-policy`) and `brain-kit prompt --check`
warn about it, naming the file, and `brain-kit update` prints the same line; `update` never
rewrites the overlay, which is yours. Replace the old paragraph under the rule's marker with
the two paragraphs the language pack's prompt has there, or delete the overlay to run the
pack's prompt. An overlay that carries `{{privacy_policy}}` and still the old sentence is
warned about too, since the two rules contradict: delete the old sentence.

## The watermark

The watermark holds, per source, the last day a round swept. It lives in
`watermark.json` in the state directory. A mark at yesterday is the normal state: today
is read tomorrow, once it has ended.

- **Which days a round reads.** From the day after the mark up to yesterday, in
  `vault.timezone`. With no mark yet, only yesterday. A round reads at most the seven
  oldest open days; when more are open it reads the oldest seven, moves the mark through
  the last one it read, says how many remain, and the next round continues from there.
  Days are caught up oldest first, and none is skipped. A round also takes only whole
  days that fit in `curate.caps.transcripts` together: the rest wait for the next round,
  and a first open day that alone holds more transcripts than the cap stops the round
  (exit 4) until you raise the cap or exclude some projects.
- **One window per source.** Each source reads only its own open days, the days of the
  round's window after its own mark (an unset mark: yesterday only), and advances only
  through the last of them. The round's window is their union, from the earliest mark. A
  calendar two days behind the transcripts reads its own two days while the transcripts
  read only theirs, and no source reads a day it already covered, so nothing is captured
  twice. The one exception is the calendar while the meeting notes are on: it is listed
  over every day the meeting notes have open too, within its own seven, so the notes can
  reach the documents attached to those days' events; a day the calendar already closed is
  listed again for that alone, and the model is told to capture nothing new from it. When
  the two are more than seven days apart, the oldest seven are listed and the later
  meeting-notes days wait ([connectors.md](connectors.md), "The meeting notes").
- **When it moves.** Only on exit 0 or 3, and for each source only when the model exited
  0, the source's evidence shows it read (every file the plan offered, for the
  transcripts; every calendar listed, for the calendar; the literal search, for the
  meeting notes, and, while the calendar is on, the calendar's listing of the same day in
  the same round), and the model's last line reports the source `ok`, or `empty` when that
  means nothing was there: for the transcripts, a plan that offered nothing; for a
  connector source, a listing or search that was made and listed nothing. `partial` (the
  meeting notes past their caps), `unavailable` and `failed` never move a mark. A round
  that dies halfway leaves the day open, and the next round reads it again.
- **The meeting notes wait for the calendar.** While the calendar is on, a round that will
  not read it (its connector missing at the first launch, or a user rule that blocks it)
  does not offer the meeting notes at all: no model work is spent on them, and their days
  stay open (`waiting_for_calendar`) until a round reads the calendar again.
- **Why a mark did not move** is the reason on the `watermark` log line and in the
  `the watermark of <source> did not move (<reason>)` line on stderr: `model_exit` (the
  model did not exit 0), `no_evidence` (the record does not show the read), `no_sources_line`
  and `not_reported` (the last line is missing, or does not name the source),
  `reported_failed` (any state but `ok` or `empty`, `invalid` included), `empty_with_files`
  (the transcripts reported empty with files offered), `empty_nothing_listed` and
  `inconsistent_empty` (a connector source reported empty with no listing made, or with a
  listing that found something), `second_door_unread` (meeting notes whose day the
  calendar did not list in the same round), `waiting_for_calendar` (meeting notes not
  offered, above), `not_vacuous` (no model ran, and the source could not close on
  nothing), `future_day`, and `not_later` (the mark already covers the day; never
  reported as a problem).
- **The last line** names every source the round offered, with the states each may be
  given:

  ```
  BRAIN_KIT_SOURCES: transcripts=<ok|empty|failed> calendar=<ok|empty|failed|unavailable> meeting_notes=<ok|empty|partial|failed|unavailable>
  ```

  A source the round could not read this time (its connector missing at the first launch,
  or blocked by a user rule) is still named, to be written `unavailable`.
- **It never closes a day unread.** A required source whose mark would not advance makes
  the round exit 4: a file the model did not read, a transcript or a listed project
  directory that cannot be read (the model is then not started at all), a first day over
  the cap, or a last line that is missing or does not report the source. The mark stays,
  and the next round reads the day again. A transcript with no conversation at all (no
  user or assistant line: only a title or a summary) belongs to no day: it is counted as
  `noTimestamp` in `last-run.json` and blocks nothing. One whose user or assistant lines
  carry no timestamp this version can read is not empty: it stops the round (exit 4).

The commands:

```bash
brain-kit watermark show                              # each source's mark and how far behind yesterday it is
brain-kit watermark reopen transcripts 2026-09-20     # read 20/09/2026 and every later day again
brain-kit watermark set transcripts 2026-09-22        # record 22/09/2026 as the last day swept
brain-kit watermark assume-covered transcripts        # mark yesterday as swept, listing every day it skips
brain-kit watermark import --from /path/to/last-date  # a legacy setup's own mark, for every enabled source
brain-kit watermark import --from /path/to/last-date --sources transcripts   # only the sources it swept
```

`watermark import` carries over the mark of a legacy setup that kept one date in a file of
its own. The file must hold exactly one line, the day written YYYY-MM-DD (a final LF or
CRLF allowed), and the day must not be after yesterday; anything else is refused, exit 2,
quoting the start of the file, and nothing is written. What it trusts, by design:

- The file's day becomes the last day swept of every enabled source (the ones a round
  reads), unless `--sources` names fewer. A legacy job that swept only some of them would
  close the others' days too: name the sources it really swept.
- It prints one line per source, the day written and the mark it replaced, and never the
  "closed without having been read" line of `set` and `assume-covered`: every day up to
  the imported one is taken as swept by the legacy job.
- A day before a source's current mark moves that mark back, and the next round reads
  the days after it again: read twice, never lost.
- The file is read, and every check made, before the vault lock is taken. A legacy run
  that ends in between writes a later day this import does not see, and the next round
  reads that day again. The file is only read: never written, moved or removed.

Days on the command line are written YYYY-MM-DD; everything the kit prints for you is
DD/MM/YYYY. A mark can never name today or a later day. If one does (a clock that was
wrong, a hand edit), every round refuses with exit 1 and names the `reopen` command that
fixes it.

What counts as read has limits, by design:

- A transcript counts as read when the model read its digest whole, in one successful
  Read with no offset past the first line and no limit short of the last. A Read or a Grep
  of the transcript itself never counts, and the round does not grant it. The evidence
  proves the model was handed every word of the digest, not that it weighed each one.
- A digest holds whole days. Days it cannot hold stay open for the next round. Only a first
  day that alone holds more than a digest carries is cut: its oldest messages are left out,
  the digest's first line says how many and how many characters, the round says it on its
  output, in `last-run.json` and in its reason, and that day still closes once the digest is
  read: no later round reads those messages.
- The model may write only inside the vault, and never into the kit's own files there
  ([security.md](security.md)). The leftovers check sees the files git tracks or would
  track: a file the model wrote into a path the vault's `.gitignore` ignores is not
  reported.

## The same vault on a second machine

A vault you have already set up (it has `brain-kit.config.json` and `.brain-kit/manifest.json`,
both committed) opens on another machine with a plain `git clone`. What the clone does not
have is that machine's own state: `machine.json`, the marks and the logs live in a state
directory outside the vault and are never versioned. Until the machine has its own,
`brain-kit doctor` fails `machine-valid` and `state-dir-resolves`, and
`brain-kit machine show` says there is no `machine.json`.

1. Clone the vault where you want it, and run the rest from inside it.
2. `brain-kit machine register --new`. It writes `machine.json` the way `init` does (the vault's
   identity and path, the `claude` it finds on PATH, where the state lives; the state
   directory at mode 0700, the file at 0600) and nothing else: no watermark, so the first
   round reads only yesterday, and no file of the vault is touched. It prints what it found
   and the defaults that apply until you set them with `brain-kit machine set` (the model,
   the network check, the notify command, the transcripts directory).
3. `git config core.hooksPath .githooks`: git does not version its own configuration, so a
   clone has no push gate until you point it at the vault's, and `doctor` fails `hooks-path`
   for it.
4. `brain-kit doctor`. A vault that an earlier `init` made lists its project by the
   name it had on the first machine, and `include-projects` fails here until that entry is
   `"{vault}"`: see "Before the first round".
5. `brain-kit schedule install`, only on the machine that runs the rounds (below).

Set no mark (`brain-kit watermark set`) and ask no question (`brain-kit questions add`) before
step 2: both write into the state directory without a `machine.json`, and `--new` then
refuses what it finds there. Set them after it.

`--new` is your statement that this machine has never had state for this vault, which is
the one thing `machine register` cannot tell by itself. So it refuses, writing nothing, when
the vault is not a configured one; when the state directory already holds a `machine.json`
(whatever is in it) or anything else that is not the trace of a round that stopped for lack
of one (`last-run.json`, `incidents.jsonl` and the logs); and when it finds, beside the state directory, the
state of a vault of the same folder name that is no longer where its record says, which is
this vault before it moved. That last one is the case for `--from`, not `--new`: a vault
that moved on the same machine keeps its marks with
`brain-kit machine register --from <its previous path>`, and `--new` would start a second,
empty state next to them. The two flags cannot be combined: `--from` says the vault moved,
`--new` says it never had state here. A state directory pinned with `BRAIN_KIT_STATE_DIR` is
not searched for that sign, because the pin is your statement.

The folder name is the only sign `--new` has, so a vault that was **moved and renamed** on
this machine looks like any other: `--new` goes ahead and starts a second, empty state beside
the old one. It does say so. When it succeeds it lists every state on the machine whose vault
is no longer where its record says, with the old path, and the undo: delete the
`machine.json` it just wrote, then run `brain-kit machine register --from <that path>`. A
refused round that left its trace (`last-run.json`, `incidents.jsonl` and the logs) does not get in the way of
that `--from`: `register` sets the trace aside and removes it once the state is registered.

**One machine runs the rounds.** State is per machine and not in the vault, so each machine
has its own watermark, and the vault lock sits in each clone's `.git`, where it cannot keep
two machines apart. Two machines with `schedule install` would each read yesterday and each
open a pull request for it (the same calendar entries in both, when the calendar is on).
Install the schedule on one machine; on the other, use the vault by hand. The transcripts a
round reads are the Claude Code sessions on its own machine, so sessions held on the other
one are not read by it: capture them with the `curate-session` skill at the end of a
session there.

If the rounds are moving from one machine to the other, the new machine knows nothing of the
old one's marks. Read them on the old machine with `brain-kit watermark show`, stop its
schedule with `brain-kit schedule uninstall`, and set each on the new one with
`brain-kit watermark set <source> <YYYY-MM-DD>`, after `brain-kit machine register --new`
and before its first round; otherwise the days in between are never read. If you set a mark
first, `--new` refuses the `watermark.json` it finds: move that file to another folder, run
`--new`, and move it back.

## Moving from a legacy lock

A vault that already runs scripts of its own often has a scheduled job that holds an
exclusive `flock` on one file for its whole run (`exec 9>>/path/to/file; flock -n 9`), and
a Stop hook that stands down while it does. While that job and the kit's rounds are both
installed, point the kit at the same file:

```bash
brain-kit machine set paths.legacy_lock /absolute/path/to/the/legacy.lock
brain-kit doctor --only legacy-lock
```

Read the legacy job's script first. `flock` locks a file, not a name: a job that deletes
or replaces its lock file (an `rm` of it, a trap that removes it on exit, a new file each
run) defeats any flock, the kit's included. The bridge works only against a job that
keeps one file in place.

From then on every command that takes the vault lock (a round, `propose`, `sync`,
`verify`, and the writing subcommands of `watermark` and `questions`) also holds an
exclusive flock on that file for as long as it holds the vault lock, taken without
waiting. While the legacy job holds it, the command is postponed exactly as for a held
vault lock: exit 75, naming the file. While the command holds it, the legacy job's own
`flock -n` fails, as it does against a run of its own. The kernel lets go of it when the command
ends, however it ends. The kit creates the file when it is not there, as `flock` does,
and never writes or deletes it. The `propose` a round's model runs joins the round and
does not take the lock a second time. The kit's Stop hook stands down while another
process holds it.

The text the plugin puts at the start of a session says nothing about the legacy lock,
held, free or unusable. That text reaches every session that loads the plugin, including
the legacy job's own round when the job starts Claude Code without isolating the person's
settings; that round is a child of the lock's holder, and a sentence saying another
process holds the lock reads to it as a competing writer
([incidents.md](incidents.md), 28/09/2026). The lock is enforced by mechanism instead:
every writer refuses while it is held, and the Stop hook stands down. It is reported where
a person reads it: `brain-kit doctor --only legacy-lock` (the `legacy-lock` check), `brain-kit preflight` and
so the morning briefing's facts, and the Stop hook's release line.

The bridge needs Linux and util-linux `flock` on the `PATH` the command runs with. One
that cannot be used (not Linux, no `flock`, the file's directory missing) refuses every
writer with exit 1 until you fix it or turn it off, and `brain-kit doctor` says which.
`machine set` and `machine register` never take the legacy lock, so turning it off always
works; do it once the legacy job is uninstalled:

```bash
brain-kit machine set paths.legacy_lock null
```

What the bridge does not cover, by design:

- **An unreadable machine.json.** The setting lives in the vault's `machine.json`. One
  that cannot be read or parsed might have the bridge on, so it refuses every writer with
  exit 1. Neither `machine set` nor `machine register` can rewrite a file they cannot
  read: repair it by hand where it breaks, which `brain-kit doctor --only machine-valid`
  shows. Deleting `machine.json` turns the bridge off, since a vault with no
  `machine.json` takes no legacy lock (and `machine register` does not recreate one
  without `--from`).
- **A round killed with SIGKILL.** The legacy lock, like the vault lock, is held by the
  round's own process. A round killed with SIGKILL frees both at once, while the model it
  started may still be running and writing; SIGTERM and SIGINT end the model first.
- **Another working tree.** The bridge follows the state directory, the vault lock the
  repository. A linked worktree, or a copy of the vault with a state directory of its
  own, reads its own `machine.json`: it has no bridge unless one is set there, and its
  writers run beside the legacy job, in a different working tree.
- **The probe's side effect.** The Stop hook (at every session end), `brain-kit
  preflight` and so the morning briefing's facts, and `doctor` ask whether another
  process holds the file with a shared lock, taken without waiting and dropped at once.
  A legacy job that starts in that very instant finds the file locked and skips that
  run, and a kit writer that starts then is postponed with exit 75.

## Auto-merge, the kit worktree and the meeting routine

Three settings, all off until the vault turns them on. Together they let the kit land what
it records without a person merging each pull request, keep its rounds out of your working
tree, and capture each Claude Meetings meeting about 15 minutes after it ends. What lands
this way is agent work: nothing replaces your reading it, which moves to the briefing's
`landed` block ([briefing.md](briefing.md#the-blocks)), and `git revert -m 1 <merge>` undoes
one run.

### Auto-merge

`git.auto_merge: true` (absent or `false` means off) and `git.auto_merge_paths`, a list of
folders (`memory/`) and `.md` files (`index.md`) a pull request may touch and still land.
The configuration is refused when the list names `scripts/`, a root-level `AGENTS.md`,
`CLAUDE.md` or `GEMINI.md`, one of the kit's protected paths (`.githooks`, `.git`, `.github`,
`.claude`, `.brain-kit`, `brain-kit.config.json`, `.gitignore`, `.gitattributes`,
`.gitmodules`, `.mcp.json`), or anything that is neither a folder nor a `.md` file.

With it on, every `propose` that publishes a branch (in a round or by hand) adds the branch
and its commit to a queue in the git common directory (`brain-kit-to-land.json`), shared by
every worktree. `brain-kit land` takes the vault lock and goes through the queue; the
daily round does the same at its start and its end (steps 4c and 15b), and so does each
run of the meeting routine. When something landed, `land` then fast-forwards your checkout
to the new tip under the same conditions as a worktree round (step 5), or leaves it as it
is, and says which in one line. A pull request merges, with a merge commit and on the server,
only when all of this holds, and anything else stays queued with its reason:

- it is open, its base is the default branch, and its head is the commit `propose` queued;
- every file it changes is inside `git.auto_merge_paths`, is a regular `.md` file and is not
  an instruction file (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, at any depth);
- it is `MERGEABLE` and its checks are all finished with none failed, at least one of them
  `SUCCESS` (`NEUTRAL` and `SKIPPED` ones are accepted beside it; a rollup of only skipped
  checks waits as `checks_missing`); with `git.ci: "none"` the
  checks are not asked about. A check still running is waited for up to 90 seconds in all,
  then left for the next run.

The merge commit's body says the kit landed it once its landing checks passed and that
nobody reviewed it first, so GitHub's history tells the kit's merges from yours.

The rules are read from the configuration at the default branch's tip, fetched at that
moment, never from your checkout: turning `git.auto_merge` off in a merged pull request
stops landing at the next run on every machine. Each merge is appended to
`brain-kit-landed.jsonl`, also in the git common directory, which the briefing reads.

**Fail closed.** A round whose queue is not empty after its starting landing does not start
the model: exit 75, `landing_pending`. The meeting routine stops the same way. So a capture
waiting to land is never captured twice, and a red default branch stops curation with one
notification. Both routines notify the queue by one rule: a pull request kept for a reason
a person must act on (red checks, a conflict, a path outside the list, a moved head) is
notified at once; a wait (checks still running or missing, a mergeable state GitHub has not
computed, the deadline, a fetch or a `gh pr view` that failed) only once the same branch has
been seen waiting for the same reason for two hours, counted from the first run that saw it,
never from when it was queued: a pull request queued at 21:45 that meets a failed fetch at
07:00 is notified at 09:00, if the fetch still fails then. Each condition (a branch and its
reason) is notified once, whichever routine meets it first: what was said, and when each wait
was first seen, is recorded in `brain-kit-notified.json` in the git common directory, pruned of
branches no longer queued. Only pull requests the kit queued ever land (a `propose` by hand queues too, and the next
run lands it); one opened any other way waits for you, and so does a pull request whose
head moved after `propose`.

What the gate assumes: the local repository is not hostile. Whoever can write the local
`.git` (replace refs, grafts or tracking refs) can push to the default branch directly,
because the repository has no branch protection and the hooks are local, so the gate does
not defend against that.

### The kit worktree for the daily round

`curate.worktree: true` (default `false`) makes the daily round work in a checkout of its
own, a worktree in a `brain-kit-worktrees` folder beside the kit's state directories, reset to the default branch's fetched tip at every
round, with leftovers of the last one discarded: nobody works in it. Step 5 becomes
`worktree` (see above). A dirty working tree no longer postpones rounds, and a round
never reads, restores or commits your edit. Your own checkout, which the briefing reads, is
not synced any more: it is fast-forwarded after each landing only when it is clean and on
the default branch (step 5 says exactly when). A checkout with work in progress stays behind
until you run `brain-kit sync` or pull. The setting is read from the vault's local
checkout before the sync, so turning it off on the default branch takes effect once your
own checkout has that change (pull it, or merge the pull request and run `brain-kit sync`).

### The meeting routine

Claude Meetings cannot be read from the CLI: its sign-in lacks the `user:projects:read`
permission, and the connector answers `is_error` ([incident of 02/12/2026](incidents.md#02122026-the-clis-sign-in-cannot-read-claude-meetings-so-the-meeting-routine-is-an-application-task)).
Only a session of the Claude desktop application reads them, so the routine is a scheduled
task of the application, the way the briefing is ([briefing.md](briefing.md#the-desktop-task)),
which runs only while the application is open and the machine awake; a run missed while it
was closed happens at the next launch. The `intraday` object of the configuration:

| Key | Meaning |
|---|---|
| `enabled` | the routine is on; needs a `start_day`, and with `git.auto_merge: true` the log (`taxonomy.log`) inside `git.auto_merge_paths`, or its captures could never land (the configuration is invalid otherwise). With `git.auto_merge` off at the default branch's tip, each run stops as `auto_merge_off`: that is the brake. Absent means off |
| `schedule` | five-field cron, local time; the pack's default is `*/15 7-21 * * *`. **Write it in the vault's configuration**: `schedule install --job intraday` refuses without it, there is no runtime default |
| `signature` | the first line of the task's prompt; the curator drops sessions that start with it from the transcripts source. **Write it in the configuration too**, same refusal |
| `start_day` | `YYYY-MM-DD` of the day the routine was turned on; Claude Meetings counts from it, no backfill |
| `scope` | `all`, `mine` or `shared_with_me` (which meetings are listed) |
| `read_transcript` | `ambiguity` (open a transcript only to settle who said or decided something) or `never` |
| `max_meetings` | meetings opened per run, default 6; the rest waits for the next run |
| `prompt` | overlay of the routine's instructions, default `.brain-kit/prompts/intraday.md` |

To register it: `brain-kit schedule install --job intraday` prints the values of the
application's `create_scheduled_task` (and exits 3, as `--job briefing` does); create the
task there. `schedule status --job intraday` reads it back, `uninstall --job intraday`
tells you to delete the task inside the application, and `brain-kit doctor --only intraday` judges the task and the last
run. Nothing is installed by the command itself.

Each run starts `brain-kit prompt intraday --vault "<vault>"` in the application session,
which takes the kit lock (never waits), writes a lease (30 minutes) that keeps the daily
round and other routine runs out while the session works, lands the queue, prepares the
worktree `intraday` and prints the instructions; any stop prints one line the session
obeys by ending without changing anything. The session lists the meetings that ended in
the window (from the earlier of yesterday and the last good run, at most seven days back,
never before `start_day`), writes a capture for each one not yet in the log, marked with
`claude-meetings:<project_uuid>@<last_meeting_at>` and, when there is one, the calendar
event's `evento:<id>` (a meeting whose `evento:<id>` the daily round already wrote, from its
meeting note, gets only what that capture lacks), and proposes once. It always ends with
`brain-kit land --vault "<vault>" --intraday --outcome <o>`, which lands the queue, removes
the lease and then writes `last-run-intraday.json` in the state directory (never `last-run.json`,
the watermark or `incidents.jsonl`) and sends its notices. When it cannot take the kit lock,
it still removes the lease and writes the record, with the reason `lock_held` (the holder
lands the queue) or `lock_unusable`. The outcomes:

| Outcome | Meaning |
|---|---|
| `captured` | meetings were recorded; moves `lastGoodAt`, where the next window starts |
| `nothing_new` | nothing to record; moves `lastGoodAt` |
| `partial` | an ended meeting was left for a later run (the `max_meetings` cap, no summary yet, a truncated listing): recorded, does not move `lastGoodAt`, no notification of its own |
| `connector_missing` | the session had no Claude Meetings tools; notified once per condition |
| `failed` | the session could not finish; keeps `lastGoodAt` |

A stop prints one line and ends the session. `disabled`, `lock_held` (a kit run holds the
lock) and `lease_fresh` (another session is at work) record nothing and notify nothing; the
next run tries again. `offline` (the rules could not be fetched) is recorded and never
notified. The others (`config_invalid`, `lock_unusable`, `auto_merge_off`, `landing_pending`,
`worktree_failed`, `internal_error`) need a person: they are recorded as `stopped` and
notified once per condition. A run recorded as `offline`, or a close that found the lock held
(`lock_held`), in between never makes one be said again, so the `auto_merge_off` brake is
notified once.

**The routine's alarm.** A run that ends `failed` or `connector_missing`, or stops for any
reason but `offline`, `lock_held` and `auto_merge_off`, is a bad run. The first bad run after
a good one starts a bad stretch (`badSince` in the record), and the next `captured`,
`nothing_new` or `partial` run ends it (`partial` captured meetings too). A run whose reason is
`offline`, `lock_held` or `auto_merge_off` neither starts nor ends one: the first two are
waits, and the third is your brake, which has its own single notice. When a bad run comes six
hours or more after its stretch began, you are notified once for that stretch: the routine
has been failing since then. The six hours count from the first failure, never from the last
good run, because the night between the last run (about 21:45 at the default schedule) and
the first (about 07:00) is longer than that: after a good evening, the first run of the
morning says nothing, offline or failed. A stretch that began before the night does count
the night: a routine that failed at 21:00 and 21:45 and fails again at 07:15 is notified
then. The briefing's `landed` block says when the routine has been failing for more
than a day, and, apart from that, when its last record is more than a day old, so it has not
run ([briefing.md](briefing.md#the-blocks)). The routine costs one session per
run, about 60 a day at the default schedule, on the same weekly usage limit as the round
([When the usage limit is spent](#when-the-usage-limit-is-spent)); a run with nothing new
ends after one listing and one search.

## Exit codes, and what to do for each

| Exit | Meaning | What to do |
|---|---|---|
| 0 | Done, nothing to do, or up to date | Nothing. Review the pull request if one was opened. |
| 1 | The round failed | Read `reason` in `last-run.json`. It names the setting or the command that fixes it: a diverged branch to reconcile, a watermark to reopen, a CLI to reinstall, a file the round left behind. When the reason ends by saying the cause is not one brain-kit knows, the text before that sentence is what the program said: it is the lead to follow, and `unknownCause` in `last-run.json` is `true`. |
| 2 | Not a vault, or a bad setting | Fix `machine.json` or `brain-kit.config.json` as the message says, then `brain-kit doctor`. |
| 3 | Proposed, but the pull request is not open | The commit and branch are pushed; from the vault, run the `gh pr create --head <branch> --fill` the reason names (check `gh auth status`). The mark advanced. |
| 4 | A required source was not read | Only a source in `curate.sources.required` sets it; a best-effort one never does. The reason says which. A file that cannot be read (`source_unreadable`): fix its permissions, or add a pattern for it to `sources.transcripts.exclude_path_patterns`; `brain-kit watermark assume-covered` skips its days once you have looked. A project directory that cannot be listed, or a link to one the round cannot follow (into a directory it cannot enter, to a volume that is not mounted, a loop) (`source_unreadable` too, the reason names it): its sessions could be on any day, so skipping days does not clear it and every round stops there until you fix its permissions or take it out of `sources.transcripts.include_projects` (with `"all"`, a pattern covering the whole directory leaves it out). A first day over the cap (`cap_exceeded`): raise `curate.caps.transcripts` or exclude some projects. Otherwise `last-run.json` says how many files of how many were read, or that the model's last line did not report the source. The day stays open and the next round reads it. |
| 69 | No network, or the model unavailable | Usually passes on its own at the next window, whether the network never came (`no_network`) or came without the remote's host name (`sync_offline`: sync's last line is in the reason), except `auth_expired`: your Claude Code login expired, and every window stops the same way until you log in again ([When the login expires](#when-the-login-expires)). |
| 75 | Postponed | Another writer holds the vault lock or the legacy lock, or the tree is dirty (the files are listed), or a record pull request is still waiting to land (`landing_pending`), or a meeting routine session still holds its lease (`lease_held`). Propose them (`brain-kit propose "<summary>" --only <paths>`), or, if they are yours to keep, commit them on another branch or stash them (`git stash -u`: plain `git stash` leaves a new file where it is); the next window retries. A tree that stays dirty stops every round, so do not let it sit. Or the model's usage limit is spent (`usage_limited`; [When the usage limit is spent](#when-the-usage-limit-is-spent)): nothing to do, the first window after the reset resumes. |

## Reading last-run.json and the logs

Both live in the state directory, outside the vault: `BRAIN_KIT_STATE_DIR` when set,
otherwise `~/.local/state/brain-kit/<vault name>-<hash>/` (or under `$XDG_STATE_HOME`).
`brain-kit machine show` prints `machine.json`, whose `state_dir` names it.

`last-run.json` is the last round, rewritten at its end (never by `--dry` or `--check`):

| Field | What it holds |
|---|---|
| `at`, `durationMs` | when the round started (ISO, UTC) and how long it took |
| `exit`, `reasonCode`, `reason` | the exit code, a stable code for it, and the sentence printed |
| `window` | the days read (`days`), the instants the window spans, `remaining` days left for the next round, and `sources`, each source's own days |
| `deferredDays` | the open days left for the next round because they would pass the transcripts cap |
| `network` | whether the network answered, after how long, and the `did_not_wait` note |
| `sources` | per source: for the transcripts, files kept by the plan, files read, whether its mark advanced, and `noTimestamp`, the files left out for holding no conversation; for a connector source, its `state`, the tool prefix its tools were seen under (`observedPrefix`), `read` against `expected` (calendars listed, or the search made), `listed` (how many events or files the pages that read it listed, null when not known), whether its mark advanced, what the model `reported` for it (`invalid` when the last line gave a value that is not a state, never the value itself), the `rules` that blocked it when a user rule did, for the meeting notes `documents` (how many opened, how many failed), and `waitingFor` (the calendar and its state) when they were not offered because the calendar was not read |
| `mode`, `relaunched` | the last launch's mode (`isolated` or `connectors`), and whether the round launched a second time |
| `notConfigured` | each listed source that is off, with its problems |
| `userRules` | in a round with a connector source to read: the user allow rules mirrored as denies (`mirrored`), those recorded as widening reads (`widenedReads`), and those that refused connector mode (`blocking`); null otherwise |
| `repairs` | what the round fixed on its own before the model: `index_lock_moved` (with the name it was moved to and its age in minutes) and `cli_reinstalled` (with the version the CLI then printed); empty when it fixed nothing |
| `landing` | the round's two landing passes, `start` (step 4c) and `end` (step 15b), each `{ landed, kept, dropped, problem }`: the numbers of the pull requests merged, the queued branches kept with their reason, the entries dropped because the pull request was merged or closed, and a problem such as `queue_unreadable`; a pass that did not run is `null` |
| `worktree` | the path of the kit worktree the round worked in (`curate.worktree: true`); absent when it worked in the vault |
| `unknownCause` | `true` when the reason is one the kit could not explain (`model_failed`, a `sync_failed` that git itself caused, `internal_error`), absent otherwise |
| `connectorStates` | each connector source's last known state and when a round saw it, carried from round to round (what the notification and the session's status line compare against) |
| `warnings`, `remainingDays` | everything said on the way, and the days still open |
| `costUsd`, `numTurns` | what the model cost and how many turns it took |
| `budgetUsd` | the cost cap the model ran under, in USD; `null` when `curate.budget_usd` is `null` and the round passed no cap; absent when no model was launched |
| `maxTurns`, `timeoutMinutes` | the turn limit and the time limit (in minutes) the model ran under; `null` for none; absent when no model was launched |
| `denials` | the names of the tools the model was denied, never their input |
| `isolation` | whether the init event proved the isolation, and what was wrong if not |
| `proposed` | every pull request the round opened: branch, paths, and whether it opened |
| `leftovers` | files still dirty after the cleanup |

The log is `logs/curate-YYYY-MM-DD.log`, one file per day, one line per event:
`<instant> <event> <json>`. The events are `start`, `network_did_not_wait`,
`lock_wait` (step 3: the round began waiting for a lock a kit command holds, with the command), `index_lock_moved` and `index_lock_kept` (step 4b: the move, or the condition that kept the lock), `lease_wait` (step 3b: the round began waiting for the meeting routine's lease, with when it expires) and `lease_done`, `landing` (step 4c's result), `landing_skipped` (auto-merge is off at the default branch's tip, or its rules could not be read, with the problem) and `landing_failed` (the landing threw, with the error), `worktree` (step 5 with `curate.worktree`: the path, the tip and whether it was just created), `fast_forward` (with `curate.worktree`: the vault's own checkout brought to the tip, or the reason it was left as it is), `land` and `land_skipped` (the same two for step 15b, which `interrupted` skips too), `cli_repair` (the installer's outcome, or the condition that kept it from running), `incident_not_written` and `incidents_not_pruned` (the incident file could not be appended to or pruned, with the error code),
`days_remaining`, `days_deferred`, `source_skipped`, `source_off` (a listed source half
configured), `source_warning`, `source_no_day` (a source with no open day of its own),
`source_blocked` (a connector source a user rule blocked, with the rule), `source_waiting`
(the meeting notes left out because the calendar is not read, with its state), `plan`,
`digests` (how many digests were written, and the counts of each one cut, never their
text), `digests_swept` (the digests of a round killed outright, removed by the next one),
`digests_not_removed` and `digests_not_swept` (a folder that could not be removed, with
the error code), `record_not_removed` (a round record file the cleanup could not remove), `model_start` and `model_end` (one of each per launch, with its number and, on
`model_start`, its mode), `connectors` (each connector's state in a launch's first event),
`relaunch` (the sources the second launch goes without, and why), `model_result` (the
denials and the isolation verdict), `connector_state_changed`, `cleanup`, `watermark` (with
what the model reported, and the reason when the mark did not move), `exit`, `notify_state` (a state-change notification) and
`notify_failed`. The log never holds what a tool returned, the model's final text, anything
read from a transcript, a calendar or a document, or the round's token. What the CLI itself
said when a run failed goes in the `reason`: the last line of its standard error, and an
error result's text, kept to its first 300 characters on one line with the round's token
hidden.
`brain-kit curate --keep-stream` (or `keep_stream: true` in `machine.json`) also keeps the
model's raw output next to the log, and the round's digests beside it
(`logs/curate-<instant>-<hex>.digests/`); both do contain what the model read, so keep
them only while you debug. Logs, kept streams and kept digests older than
`log_retention_days` (in `machine.json`, default 30) are removed at the end of each round.

`brain-kit doctor` reads all of this for you: the last round (with a warning for a round
that exited 0 in seconds without a model turn, which is a dead round reported as a
success), each source's mark and how far behind it is, each connector source's last state
with the round's date, whether the timer is installed and when it fires next, whether
failures reach you or only the log, and the limits the next round runs under (`cost-cap`:
the number, the default when `curate.budget_usd` is left out, or no cap when it is
`null`; `turn-cap`, the same for `curate.max_turns`; `time-cap`, a number of minutes or no
time limit). The default report lists only what needs attention: `--verbose` lists every
line, and `--only <id>` lists the checks it names, ok or not.
`brain-kit doctor --only connectors --probe` asks the CLI for each connector's state now,
without a round.

## Incidents: what the rounds leave behind

`last-run.json` is overwritten by the next round, and a notification is gone once it is
dismissed. Between 03/10/2026 and 06/10/2026 seven rounds of the original vault were
postponed on a dirty tree, each one notified, and three working days went uncurated before
anyone acted: the failure was detected every time, and nothing kept it in front of anyone.
`incidents.jsonl` in the state directory keeps what the next round would overwrite, one JSON object per line:

```json
{"at":"2026-10-07T09:30:04.000Z","exit":69,"reasonCode":"sync_offline","known":true,"reason":"...","repairs":[],"closes":false}
```

`known` is `false` when the reason ends by saying the cause is not one the kit knows
(`unknownCause` in `last-run.json`). A line is appended, before the round lets go of the
lock, for:

- every round that exits non-zero, except `lock_held` (a sibling is running, and it repeats
  at every window without saying anything new). A round refused for an invalid `machine.json`
  (`machine_invalid`) holds no lock and appends its line all the same;
- every round that repaired something, whatever its exit;
- a closing line (`"closes": true`) for every round that ran the model and ended
  `proposed` or `nothing_proposed`. No other exit 0 closes anything: `up_to_date`,
  `disabled`, `nothing_to_curate` and `nothing_available` never reach the model, so they
  prove nothing about the causes before them.

An incident is open until a round closes: the open incidents are the non-zero lines newer
than the newest closing one. `--dry` and `--check` write no line. The file is only appended
to while a round runs; the one rewrite, which drops the lines older than `log_retention_days`
(the logs' retention, default 30) and any line that is not a JSON object, is made by a round
that holds the vault lock. A line that cannot be written is logged and never changes the
round's exit.

The morning briefing's `sources` block and `brain-kit preflight` read it back, in the
vault's language, and add a line for each of these and for nothing else: every open
incident, grouped by reason code (how many times, from when to when, a known or an unknown
cause, and the newest reason cut to one line, with each absolute path shown as its last
segment); a line when `incidents.jsonl` has lines that could not be read, because they may
hide an open incident; every repair of the last 24 hours; a network check that answered
without waiting on its first try (`did_not_wait`, with the milliseconds); and each source a
round reads whose mark is more than one day behind yesterday (one day behind is a normal
morning). When
none of it applies, there is no line.

## A round that hangs

With no time limit (`curate.timeout_minutes` null or left out, the default), a model that
hangs keeps its round running, and the round keeps the vault lock (and the legacy lock,
when one is set), until you stop it. What the next windows do depends on the scheduler:

- **systemd and launchd:** a timer does not start a `Type=oneshot` service that is still
  running, and launchd does not start a job that is still running, so the later windows
  do not run at all and nothing notifies until the hung round is stopped. This is what
  systemd.timer(5) and launchd document; it has not been measured with the kit's own units.
- **cron:** every window starts a new round, which finds the vault lock held, waits for it
  two and a half minutes (step 3), exits 75 naming the hung round, and notifies you.
- **Task Scheduler:** the task is set to ignore a new start while it is running, so the
  later windows do not run, as with systemd.

A hung round shows as `Vault lock: held by "curate".` in `brain-kit preflight` (and in the
morning briefing), and `brain-kit doctor --only time-cap` says that no time limit is set.
See it and stop it with the name `brain-kit schedule status` prints
(`brain-kit-curate-<vault_id>`):

```bash
systemctl --user status brain-kit-curate-<vault_id>.service
systemctl --user stop brain-kit-curate-<vault_id>.service
launchctl kill SIGTERM gui/$(id -u)/brain-kit-curate-<vault_id>   # on macOS
```

On Windows, close the terminal window the task opened (the round gets Windows's close
event, which Node reports as SIGHUP, and stops as it does for SIGTERM), or end the task with
`schtasks /End /TN brain-kit-curate-<vault_id>`, which ends it without letting the round
clean up: its lock is then reclaimed by the next round, once Windows says its process is gone.

Stopping it sends the round SIGTERM: it ends its model's whole process group, lets go of
its locks, exits 1 (`interrupted`) and notifies. To keep a cap instead, set
`curate.timeout_minutes` (60 is the kill every round had before phase 5a).

## When the login expires

A round runs Claude Code under your own login. When that login has expired and cannot be
refreshed, the CLI still starts: it answers with a single line such as `Failed to
authenticate: OAuth session expired and could not be refreshed` and ends with an error
result, at no cost and in one turn (incident of 30/09/2026). The round reads a run as an
expired login when its result is an error and the result's text holds `Failed to
authenticate`, `OAuth session expired`, `could not be refreshed`, `Invalid API key` or
`authentication_error` (in any case), or the result carries an `api_error_status` of 401.
A model that only mentions one of these in a run that did not end in an error is never
read as one.

What the round does: it exits 69 with `reasonCode` `auth_expired`. Its `reason`, in the
vault's language, quotes the first 300 characters of the CLI's text, says to log in again,
and says the day is not lost. No watermark moves. `last-run.json` and the log record it,
and `machine.notify_command` is called once with the reason. The round does not retry, and
every later window stops the same way until you log in; `brain-kit doctor` reports such a
last round as failed (`last-run`), never as a soft exit the next window passes. A login
failure the CLI printed only on its standard error, with no result, is still
`model_unavailable` (69 as well), and its reason names only the markers found.

What you do: on the machine that runs the rounds, as the user they run as, run `claude` in
a terminal and log in with `/login`. Then run `brain-kit curate` once by hand, or wait for
the next window: it covers every day still open.

## When the usage limit is spent

The model has a usage limit, and when it is spent the CLI still starts: it prints that the
limit was hit and the hour it resets as its only message, and ends with an error result, at
no cost and in one turn (incident of 30/09/2026). The round reads a run as a spent limit
when the CLI's error text, or the end of its standard error, holds `hit your ... limit`
(`hit your weekly limit`, for one) or `usage limit` in any case. An expired login is read
first, and a text that only resembles these (a run that "hit a snag") stays a model failure.

What the round does: it exits 75 with `reasonCode` `usage_limited`, postponed on purpose.
Its `reason`, in the vault's language, carries what the CLI said from `resets` to the end of
that line (cut to 300 characters), says nothing was curated and that no watermark moved, and
`machine.notify_command` is called once. It is a known cause: the reason does not say the
cause is unknown, and `incidents.jsonl` records it as known.

What you do: nothing. The limit lifts on its own at the hour the reason names, and the first
window after it covers every day still open.

## When rounds seem to do nothing

Compare the sizes of the recent logs first. A healthy round writes a dozen lines or more,
with a `model_end` and a `watermark` line. A run of logs that are all the same small size
means every round dies at the same early step, and the `exit` line of any of them names
it. In the original vault four days of rounds died on a dirty tree while the scheduler
reported success, and every log file was 95 bytes long (incident of 13/09/2026).

Then, in order:

1. `brain-kit doctor`: it runs every check in one pass, and failures stack; fixing the top
   one often reveals the next.
2. `brain-kit schedule status`: installed, current and enabled, and when it fires next.
   On Linux, if rounds only run while you are logged in, enable lingering.
3. `brain-kit watermark show`: a mark days behind yesterday means rounds are not closing
   days; `last-run.json` says why, and `incidents.jsonl` keeps what the rounds before it said
   (`brain-kit preflight` prints the open ones). A calendar or meeting-notes mark that stays behind while
   the transcripts move is a connector that is not there: `brain-kit doctor --only
   connectors --probe` says which state, and [connectors.md](connectors.md) what to do.
4. `brain-kit curate --check`, then one `brain-kit curate` by hand, reading its output to
   the last line.
