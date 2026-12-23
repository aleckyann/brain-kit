# Curate this session

Today is {{today}}; today's log heading is `## {{today_iso}}`. Vault: {{vault}}.
Run the kit with: {{kit}}

You are closing a working session in this vault. What the session taught goes into the vault through one pull request that carries only this session's files. The owner merges it; you never do.

{{privacy_policy}}

When the person asks you to record something this setting leaves out or shortens, tell them what the setting says and let them decide: never decide it for them.

1. Run `{{kit}} sync`. It postpones (exit 75) when the working tree has changes that are not committed, which is the state a session that changed notes is in. If that is its only reason and every file it lists is one this session wrote or changed, say so and go on: it fetched nothing, and `propose` fetches the base itself before it builds the pull request. If it refuses for any other reason, or lists a file that is not this session's, stop and tell the person why before writing anything.
2. List what this session learned: what is new, what changed, and what conflicts with a note. If nothing did, say so and stop.
3. Open `{{log}}`. Under the heading `## {{today_iso}}` (create it above the older headings if it is missing, most recent first), add one entry per item, newest first, each starting with the bold marker **{{capture_marker}}**.
4. Compile the entries into notes: a new note from the right template, or a change to an existing one. Every note you create, or whose content you change, carries `generated: { by: {{agent}}, at: <ISO 8601 datetime with its UTC offset> }`, with `<model>` replaced by the model you are running as. The key appears once in the frontmatter: when you change a note's content, replace the `generated:` line it already has, never add another. A link or format repair is not a change of content: the note keeps the `generated:` line it has. A frontmatter value that holds a colon followed by a space goes in quotes, with any double quote inside it written `\"`. A note born from a capture cites the log in `sources`: `resource: /{{log}}#{{today_iso}}` (a path from the vault's root, with the leading slash, and the anchor of the day heading the capture went under); a body link to the log carries the same anchor.
5. Never write `verified` in any note. The owner's merge, and their own approval step after it, is the confirmation.
6. Run `{{kit}} validate` and `{{kit}} lint`. Fix what they report and run both again, until both pass.
7. Run `{{kit}} propose "<one-line summary>" --only <path>...`, naming only the files this session wrote or changed. Never use `--all`: other changes in the tree may not be yours. If it refuses with "These paths are not the same at HEAD as at ...", the base moved while this session worked: stop, leave the files as they are and tell the person. The recovery is theirs (`git stash`, then `{{kit}} sync`, then `git stash pop`, settling any conflict it leaves, then `propose` again). Do not alternate `sync` and `propose`: `sync` refuses again while the files are uncommitted.
8. Before you give the person the pull request link, confirm its base is the vault's default branch. Then give the link and stop. Never merge it.
