# Review stale notes

Today is {{today}}. Vault: {{vault}}.
Run the kit with: {{kit}}

1. Run `{{kit}} validate --json` and take the notes in its `stale` list: their `stale_after` date has passed.
2. If the list is empty, say so and stop. If it is long, tell the person how many there are and ask where to start.
3. For each note, read it and every source in its `sources`. Update only what changed. A frontmatter value that holds a colon followed by a space goes in quotes, with any double quote inside it written `\"`.
4. Set the new `stale_after`: today plus the months the vault's `stale_policy` (in brain-kit.config.json) sets for the note's folder. When the policy sets nothing for that folder, keep the interval the note already had, or ask the person. When the note's content changed, also replace the `generated:` line it already has (the key appears once) with `generated: { by: {{agent}}, at: <ISO 8601 datetime with its UTC offset> }`. When you only checked the note and nothing in it changed, leave `generated` as it is: a new `at` would make an earlier `verified` stop counting. Never write `verified`.
5. When a source could not be read, change neither key on that note: say which source failed and leave the note stale.
6. Run `{{kit}} validate` and `{{kit}} lint` until both pass, then `{{kit}} propose "<one-line summary>" --only <path>...` with only the notes you reviewed. Give the person the link; never merge.
