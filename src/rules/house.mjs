// The house ruler: a single vault's OWN style, as opposed to the Open
// Knowledge Format itself (src/rules/spec.mjs, this module's sibling and
// the shape it mirrors: rules as data objects that one runner iterates,
// never a chain of conditionals). Every setting a rule below reads comes
// from context.config; none is hard-coded.
//
// Every default is the permissive one, with ONE exception, named here
// rather than left to be discovered: validate.link_targets defaults to
// "report", so a vault that configures nothing still has its links
// checked. That exception used to be worse than an exception. The rule
// read no configuration at all, could not be turned off, and was
// therefore the one rule in this file whose findings were printed under
// a heading saying the vault had departed from rules it declared, when
// the vault had declared nothing and could not have. The setting exists
// now; the default is argued for at the rule itself, where the format's
// own MUST-language tolerance of broken links is quoted in full.
//
// Apart from that one, a vault that configures nothing gets the
// specification (spec.mjs) and very little else from this file.
//
// Why house findings carry no `level` and no `section`: `must` and
// `should` are the format's own two conformance tiers, read from its
// section 11 (see spec.mjs's own header). A vault's own preference
// belongs to neither tier, and stamping one on it would be a house rule
// wearing a specification badge, which is the exact confusion this
// module exists to prevent. `ruler`, `id` and `check` are the whole
// identity of a finding here: no level to sort by, no section to cite.
// A consumer combining both rulers' output sees three groups in order:
// specification `must`, specification `should`, and house, never four,
// and never a house finding mistaken for either specification tier.
//
// The ruler contract (identical for the spec ruler and the validate
// command that will call both): this module never calls walkVault.
// `check(files, context)` receives `files` (the sorted, root-relative,
// forward-slash markdown subset of one walk) and `context` (`{ root,
// config, all, readFile }`, where `all` is the full walk as a Set and
// `readFile` already stripped a leading byte-order mark and normalised
// line endings for every reader alike). `link-target-exists` below is
// the only rule that reads `context.all`, and resolving a link is the
// only reason this ruler needs the full, unfiltered walk at all.
//
// The reader's two absences, binding here exactly as they bind in
// spec.mjs: null means a key is ABSENT (a required-field rule reports a
// missing field); undefined means the key is PRESENT but written in a
// shape src/frontmatter.mjs's regular-expression readers cannot see, and
// must never be reported as missing, since the field is plainly on a
// human's screen. Every rule below that classifies a field's presence
// distinguishes the two explicitly, naming PARSER_LIMITS for the second
// case rather than folding it into "missing".
//
// Fix round 1 (review of commit d0bc6b4), the shape of every correction
// worth stating up front rather than only where its diff lands:
//
// 1. Fenced, indented and inline code are no longer stripped by a copy
//    of this rule kept in this file. That copy was reviewed and found
//    to disagree with the specification ruler's own fence handling in
//    exactly the way that matters most: it trimmed a line before
//    testing it for a fence marker, so a fence-shaped line at ANY
//    indentation opened a fence, including one sitting inside a
//    four-space indented block that was only there to document how to
//    write a fence. That phantom fence never closed and blanked every
//    remaining line of the file, including a genuinely broken link far
//    below it, which then went unreported. spec.mjs had already been
//    fixed for this exact shape of bug twice, and neither fix ever
//    reached this file, because there was no shared code for a fix to
//    reach: two independent implementations of one rule are two chances
//    to disagree about what a fence is, and disagreeing about that is
//    the same class of defect as two walks disagreeing about what a
//    vault contains (src/vault.mjs's own header). Both rulers now
//    import stripCode from src/markdown.mjs, once, including its new
//    handling of a fence quoted inside a blockquote: `> ` `` ``` ``
//    is still code, and a link that only exists as an example inside
//    one is no longer reported as broken.
// 2. `frontmatterKeyLine` is no longer a copy kept in this file either.
//    The copy here built a RegExp from a config-supplied field name
//    (frontmatter.required, .forbidden, or an extensions key) without
//    escaping it, which threw a SyntaxError for a forbidden field named
//    with a parenthesis and would have taken the whole ruler down; a
//    comment 190 lines below in this same file already named exactly
//    this hazard for `placeholderRegex` and called itself the one place
//    it could happen, which was not true while this second, unguarded
//    site existed. The copy here had also dropped the quoted-key
//    alternative the sibling's own copy recognised, so a quoted key
//    reported a real line there and null here, as if absent. Both bugs
//    are gone by construction now that src/frontmatter.mjs exports one
//    frontmatterKeyLine, built on the same escaped, quote-aware lookup
//    every reader in that file already shares.
// 3. `check`. A finding now carries a `check` field naming the specific
//    assertion inside its rule, stable and unique within that rule (see
//    the field's own explanation on runHouseRules below). `applyTimestampDeviation`
//    used to select by `id` alone, and generated-actor (the spec ruler's
//    rule this function reads) carries an actor-presence check and a
//    timestamp-form check under that one id, so declaring "we have not
//    migrated our timestamps" quietly also downgraded a missing-actor
//    finding that has nothing to do with a timestamp. It now selects by
//    the (id, check) pair.
// 4. `classifyField` answered "present and non-empty" wrong for an
//    explicitly empty INLINE collection: "tags: []" and "description: {}"
//    read back from readScalar as the literal strings "[]" and "{}",
//    both non-blank, so the collection-aware branches below (which read
//    the real, structured answer) were never reached for that shape. A
//    vault requiring a field was told nothing was wrong when a note
//    supplied it empty. Fixed by asking a collection reader whenever the
//    scalar looks like one, inline or block alike, rather than trusting
//    a non-blank string on sight.
// 5. The link scanner used to find a target's closing parenthesis at the
//    first ")" character, so a target containing one of its own
//    ("real(1).md") was reported under a truncated, garbled name rather
//    than either resolved or declined. It used to find a link's own
//    text at the first "]" character too, so bracketed link text
//    ("[text [br]](url)") was never recognised as a link at all. Both
//    are now found by BALANCED matching (the same technique
//    src/frontmatter.mjs's own findMatchingClose uses for an inline
//    mapping or list), which also changes what a link nested inside
//    another link's text resolves to: see scanLinksInLine's own comment
//    for the trade-off this makes on purpose, and the module's declared
//    trade-offs below for what is still declined rather than handled.
//
// Fix round 2 (review of commit fc951b4), five more corrections:
//
// 1. Fenced-code handling grew a real MODEL instead of a fourth patched
//    case: see src/markdown.mjs's own header for "a fence belongs to
//    the container that opened it", the sentence that replaces three
//    rounds of case-by-case fixes here and there.
// 2. `applyTimestampDeviation` selected by the (id, check) pair, and
//    one round later `verified-events` still drew a single check name,
//    `event-timestamp-form`, around both "at is missing" and "at is
//    malformed", which put the original id-only defect back one level
//    down under a declared deviation. Split into `event-timestamp-present`
//    (presence, never eligible) and `event-timestamp-form` (form,
//    eligible), and the underlying invariant, "a downgrade may never
//    reach a finding about something being ABSENT", is now also
//    asserted directly in the tests, end to end through the real
//    specification ruler, without ever reading a check's name, so a
//    future check name cannot reintroduce this by being drawn too
//    coarsely again.
// 3. `classifyField`'s round-1 fix guessed a value was an inline
//    collection from the SHAPE of readScalar's own, already-unquoted
//    answer, which could not tell a real "[a, b]" from a quoted string
//    that merely reads back looking like one once its quotes are gone.
//    It now asks readList/readMapping first, unconditionally, which
//    look at the value's own raw, still-quoted head and correctly
//    decline a quoted string instead of guessing it is unreadable.
// 4. `link-style` judged `isAbsolute` against the decoded, query-
//    stripped path but quoted only the raw target in its message, so a
//    percent-encoded leading slash could be reported as "starts with a
//    slash" while the quoted evidence did not show one. Both are named
//    now whenever they differ.
// 5. Two link shapes this module's own header once left in the
//    unresolved middle (neither handled nor declared) are resolved:
//    see the declared trade-offs below for a backslash-escaped bracket
//    in link text and a raw space in a bare destination, both handled
//    now, and for the reference-style-link test that used to argue a
//    declined feature has no contrasting positive, which was wrong: the
//    contrast is one ordinary link to the same nonexistent target in
//    the same fixture, exactly the pairing this file already applies
//    everywhere else.
//
// Two behaviours a naive port of the original validator got wrong, and
// this module is built to get right on purpose:
//
// 1. The placeholder exemption (validate.placeholder_pattern) applies
//    ONLY to files under taxonomy.templates_dir, and only inside
//    extension-fields' own kind check (the one place a "dated field"
//    lives in this table). The original validator excused any value
//    containing "<" everywhere in the tree; spec.mjs's own header
//    explains why that defect is not ported there. It is not ported
//    here either in its old shape: a note outside templates_dir with a
//    placeholder-looking value is a normal finding, full stop.
//
// 2. Code, fenced and inline, is blanked out of the body before this
//    module reads a single link or wikilink out of it (src/markdown.mjs,
//    see fix round 1 item 1 above).
//
// Declared trade-offs of the link scanner, honest rather than silent
// about what it does not do:
//
// - A query string ("real.md?v=1") is stripped, and a percent-escaped
//   path ("real%20file.md") is decoded, before a target is checked for
//   existence: both are HANDLED, since both used to produce a confident
//   WRONG finding on a link that was not actually broken. A malformed
//   percent-escape is declined gracefully (the raw text is kept) rather
//   than thrown.
// - A target containing balanced parentheses, and link text containing
//   balanced brackets, are HANDLED (fix round 1 item 5 above).
// - A backslash-escaped bracket inside link text ("[a \] b](url)") is
//   HANDLED (fix round 2): findBalancedClose skips the character right
//   after any backslash, so an escaped "]" or "(" is never mistaken for
//   real structure. Before this, an escaped bracket made the whole
//   link invisible rather than merely mis-read.
// - A bare (non-"<...>"-wrapped) destination containing a raw,
//   unescaped space ("[x](my file.md)") is HANDLED by recognising it is
//   not a valid link destination at all in this markup, and producing
//   no finding for it, right or wrong (fix round 2): CommonMark
//   requires such a destination to be angle-bracket-wrapped or to
//   escape the space, and this reader recognises neither convention as
//   ever legitimising a raw space in a bare destination.
// - A link nested inside another link's text (an image inside a link,
//   "[![alt](img.png)](outer.md)") is read as ONE link, the OUTER one,
//   once balanced matching is in place: the inner image's own brackets
//   nest correctly inside the outer pair, so the outer target is now
//   found, where it used to be invisible. The inner image's own target
//   is, in exchange, no longer independently checked: it is now part of
//   the outer link's TEXT, not a link of its own. This is a DECLINED
//   case, not a silent gap: only the outer target is ever checked for a
//   genuinely nested pair.
// - A reference-style link ("[text][ref]" plus a separate "[ref]: target"
//   definition elsewhere in the file) is DECLINED outright: resolving it
//   needs a second pass over the whole file to collect every definition
//   before a single usage can be read, which is a materially bigger
//   feature than balancing two kinds of bracket on one line, and this
//   ruler produces no finding, wrong or otherwise, for one.
//
// timestamp-deviation is the one entry in HOUSE_RULES that is not shaped
// like the other eight, and it is worth saying why up front rather than
// leaving it as a silent inconsistency: every other rule here scans
// `files` for something inside THIS ruler's own remit. Downgrading a
// specification `should`-level timestamp finding to a warning is, by
// definition, an operation on the SPEC ruler's own output, which this
// rule's `check(files, context)` never receives (only the caller that
// holds both rulers' results, src/commands/validate.mjs, is in a
// position to combine them). So this rule's check always returns no
// findings of its own; it exists in the catalog so the setting it names
// is listed with the other eight, not hidden as a special case validate.mjs
// reads on its own. The actual transformation is applyTimestampDeviation,
// exported below, next to the one place that already knows what
// "forbid" and "allow" mean for this setting.
//
// Task 8: same contract as spec.mjs's own header describes. No rule
// below builds user-facing text; every `findings.push` names a
// `messageKey` (present in both lang/en/messages.json and
// lang/pt-BR/messages.json) and `params`, and src/commands/validate.mjs
// is the only place that renders them, through the vault's own
// config.lang.
import { posix } from 'node:path';
import { isValidIsoDate } from '../dates.mjs';
import { danglingItems, frontmatterKeyLine, readEntries, readList, readMapping, readScalar, splitFrontmatter } from '../frontmatter.mjs';
import { stripCode } from '../markdown.mjs';
// Two helpers, no walk. src/vault.mjs owns what a vault path IS: whether
// one lies under a directory, and whether one names something that exists.
// This module still never enumerates the tree (see the ruler contract
// above, and the test that reads this file's own import lines and refuses
// any import naming walkVault): it asks about paths it was already handed.
import { classifyTargetPath, isUnderPath } from '../vault.mjs';

const RESERVED_FILENAMES = Object.freeze(['index.md', 'log.md']);

function isReserved(file) {
  return RESERVED_FILENAMES.includes(posix.basename(file));
}

function isBlank(value) {
  return value === undefined || value === null || String(value).trim() === '';
}

// Classifies a value already known to be a collection (an array from
// readList, or a plain object from readMapping/readEntries) as 'blank'
// when it has nothing in it, or 'present' otherwise. `undefined` means
// the shape-aware reader declined too (PARSER_LIMITS): this happens for
// an inline collection whose scalar text merely LOOKS like one
// ("tags: [a, b" with no closing bracket) but is not actually readable
// as one, and reporting that as blank would be exactly the confident
// wrong answer classifyField exists to avoid.
function classifyCollection(value) {
  if (value === undefined) return { state: 'unreadable' };
  const size = Array.isArray(value) ? value.length : Object.keys(value).length;
  return { state: size === 0 ? 'blank' : 'present' };
}

// Classifies a named field's presence across every shape the format's
// frontmatter can take, not only a plain scalar: a required or forbidden
// field named by a vault's own config might be `description` (a scalar)
// or `generated` (a mapping) alike, and this rule table has no way to
// know in advance which shape a given field name will use.
//
// readScalar alone already answers "present or absent" correctly for
// every shape: findKeyLine (inside every reader in src/frontmatter.mjs)
// matches the same key text at the same column-0 anchor regardless of
// what follows it, so readScalar returns null only when the key never
// appears at all, and returns a string OR undefined (never null) for a
// key that is there in ANY shape, scalar or not.
//
// Fix round 1: an inline collection reads back from readScalar as a
// perfectly ordinary, non-blank STRING ("tags: []" reads as the string
// "[]"), so trusting readScalar's own non-blankness answered "present
// and non-empty" for a field a vault owner had actually left empty.
//
// Fix round 2: the first attempt at that fix guessed from the shape of
// readScalar's own, already-UNQUOTED answer ("does the string start
// with '['"), which cannot tell a real flow collection apart from an
// ordinary QUOTED string that merely looks like one once its quotes are
// gone: "tags: \"[a, b]\"" reads back from readScalar as the string
// "[a, b]" too, indistinguishable at that point from a real list, so it
// was reported against PARSER_LIMITS as unreadable even though
// readScalar had read it perfectly well. The fix is to ask the
// collection-aware readers FIRST, unconditionally, rather than guess
// from readScalar's text at all: readList and readMapping look at the
// value's own RAW head, quotes and all, and return a real array or
// object only for genuine "[...]"/"{...}" syntax, undefined for
// anything else, including a quoted string that starts with one of
// those characters only after its quotes are stripped. An ordinary
// scalar (quoted or not) therefore always leaves both of them
// undefined and falls through to the plain-string branch unchanged.
function classifyField(frontmatter, key) {
  const scalar = readScalar(frontmatter, key);
  if (scalar === null) return { state: 'absent' };

  const mapping = readMapping(frontmatter, key);
  if (mapping !== null && mapping !== undefined) return classifyCollection(mapping);
  const list = readList(frontmatter, key);
  if (list !== null && list !== undefined) return classifyCollection(list);

  if (typeof scalar === 'string') return { state: scalar.trim() === '' ? 'blank' : 'present' };

  // scalar === undefined and neither flow-collection reader recognised
  // the shape either: try readEntries for the one remaining collection
  // shape (a block list of mappings, "sources" being the real
  // example), then give up honestly. None of the three readers can
  // return null here (the key is already known to exist via readScalar
  // above), so a null is treated the same as undefined, defensively,
  // rather than trusted never to happen.
  const entries = readEntries(frontmatter, key);
  if (entries !== null && entries !== undefined) return classifyCollection(entries);
  return { state: 'unreadable' };
}

// --- required-fields (frontmatter.required) -------------------------------------

const requiredFields = {
  id: 'required-fields',
  check(files, context) {
    const required = context.config?.frontmatter?.required ?? [];
    if (required.length === 0) return [];
    const findings = [];
    for (const file of files) {
      if (isReserved(file)) continue;
      const { frontmatter } = splitFrontmatter(context.readFile(file));
      for (const key of required) {
        const { state } = classifyField(frontmatter, key);
        if (state === 'absent') {
          findings.push({ file, line: null, check: 'field-present', absence: true, messageKey: 'house.required_fields.missing', params: { key } });
        } else if (state === 'blank') {
          findings.push({
            file,
            line: frontmatterKeyLine(frontmatter, key),
            check: 'field-non-empty',
            absence: true,
            messageKey: 'house.required_fields.empty',
            params: { key },
          });
        } else if (state === 'unreadable') {
          findings.push({
            file,
            line: frontmatterKeyLine(frontmatter, key),
            check: 'shape-readable',
            unreadable: true,
            messageKey: 'common.shape_unreadable',
            params: { field: key },
          });
        }
      }
    }
    return findings;
  },
};

// --- forbidden-fields (frontmatter.forbidden) ------------------------------------

const forbiddenFields = {
  id: 'forbidden-fields',
  check(files, context) {
    const forbidden = context.config?.frontmatter?.forbidden ?? [];
    if (forbidden.length === 0) return [];
    const findings = [];
    for (const file of files) {
      if (isReserved(file)) continue;
      const { frontmatter } = splitFrontmatter(context.readFile(file));
      for (const key of forbidden) {
        const { state } = classifyField(frontmatter, key);
        if (state === 'absent') continue;
        // Present is present, whatever shape it is in: an unreadable
        // shape still means the key is there (see classifyField above),
        // and this rule's whole question is presence, not readability,
        // so it is not reported against PARSER_LIMITS the way a rule
        // that needs the VALUE would.
        findings.push({
          file,
          line: frontmatterKeyLine(frontmatter, key),
          check: 'field-forbidden',
          messageKey: 'house.forbidden_fields.present',
          params: { key },
        });
      }
    }
    return findings;
  },
};

// --- type-enum (frontmatter.type_enum) -------------------------------------------
//
// When the list is non-null, `type` must be one of its values. An absent
// or blank type is left alone here on purpose: those are type-required's
// own findings (spec.mjs), and reporting them a second time under a
// different ruler would make one real problem look like two.

const typeEnum = {
  id: 'type-enum',
  check(files, context) {
    const allowed = context.config?.frontmatter?.type_enum ?? null;
    if (allowed === null) return [];
    const findings = [];
    for (const file of files) {
      if (isReserved(file)) continue;
      const { frontmatter } = splitFrontmatter(context.readFile(file));
      const value = readScalar(frontmatter, 'type');
      if (value === null) continue; // absence is type-required's finding, not this one's
      const line = frontmatterKeyLine(frontmatter, 'type');
      if (value === undefined) {
        findings.push({ file, line, check: 'shape-readable', unreadable: true, messageKey: 'common.shape_unreadable', params: { field: 'type' } });
        continue;
      }
      if (isBlank(value)) continue; // an empty type is type-required's finding, not this one's
      if (!allowed.includes(value)) {
        findings.push({ file, line, check: 'type-allowed', messageKey: 'house.type_enum.invalid', params: { value, allowed } });
      }
    }
    return findings;
  },
};

// --- extension-fields (frontmatter.extensions) -----------------------------------

// A date-typed extension field is checked against src/dates.mjs's one
// calendar. This file used to carry its own regular expression, its own
// inline leap-year expression and its own days-in-month array, an exact
// but untested twin of the specification ruler's: breaking that one failed
// a named test, breaking this one failed nothing and accepted 1900-02-29.
// See src/dates.mjs's own header.

function isValidBooleanValue(value) {
  return value === 'true' || value === 'false';
}

function isValidNumberValue(value) {
  return /^-?\d+(\.\d+)?$/.test(value);
}

// The allowed values for an enum-typed extension field, given the note's
// own `type`. values_by_type takes priority (the per-type form the brief
// requires): a type with no entry there has no configured list at all,
// which is treated as "nothing to check against" rather than "reject
// everything", matching the permissive-default philosophy every other
// rule here follows. Falls back to the flat `values` list when
// values_by_type is not declared for this field at all.
function allowedEnumValues(spec, noteType) {
  if (spec.values_by_type) return spec.values_by_type[noteType] ?? null;
  return spec.values ?? null;
}

// True when every one-line value passes this extension field's own type
// check: a string, or an enum with no list of values for the note's type.
// Under such a field, "author: Ana" then "  - and Bruno" is one legal plain
// value, "Ana - and Bruno", folded onto a line that happens to start with
// "- ", and nothing in the note says it is a misplaced list item instead.
// Any other type refuses the folded value ("true - person" is no boolean),
// so there the line under it can only be an item written in the wrong place.
function takesAnyText(spec, frontmatter) {
  if (spec.type === 'string') return true;
  if (spec.type !== 'enum') return false;
  const noteType = readScalar(frontmatter, 'type');
  return allowedEnumValues(spec, typeof noteType === 'string' ? noteType : null) === null;
}

// A malformed validate.placeholder_pattern (a vault owner's own typo in
// a regular expression) must never crash this rule: RegExp construction
// from config text is guarded here. (Fix round 1: this used to be the
// only site in this file making that claim about itself; it was not,
// since frontmatterKeyLine also built a RegExp from config text,
// unguarded and unescaped. That copy is gone now, sharing the escaped,
// shared export from src/frontmatter.mjs instead, so this really is the
// only remaining site that can throw on config content rather than file
// content.) Returning null (no exemption ever matches) is the same
// answer as "no pattern configured at all".
function placeholderRegex(config) {
  const pattern = config?.validate?.placeholder_pattern;
  if (!pattern) return null;
  try {
    return new RegExp(pattern);
  } catch {
    return null;
  }
}

const extensionFields = {
  id: 'extension-fields',
  check(files, context) {
    const extensions = context.config?.frontmatter?.extensions ?? {};
    const fieldNames = Object.keys(extensions);
    if (fieldNames.length === 0) return [];
    const templatesDir = context.config?.taxonomy?.templates_dir;
    const placeholder = placeholderRegex(context.config);
    const findings = [];
    for (const file of files) {
      if (isReserved(file)) continue;
      const { frontmatter } = splitFrontmatter(context.readFile(file));
      for (const fieldName of fieldNames) {
        const spec = extensions[fieldName];
        const value = readScalar(frontmatter, fieldName);
        if (value === null) continue; // this rule only applies when the field is present
        const line = frontmatterKeyLine(frontmatter, fieldName);
        if (value === undefined) {
          // One unreadable shape is named, because the person (or the
          // curator) who wrote it can fix it in one move: list items
          // indented under this field's line, which already holds its
          // value, below a list they were meant for. Written twice in five
          // days by a curator adding a `sources` entry after a boolean
          // field (26/09 and 30/09/2026), and each time reported only as
          // the generic finding below, which nobody could act on. It keeps
          // that finding's class: the same rule, `unreadable`, never an
          // absence, and the same place in the house group, so it blocks
          // exactly where the generic one does. Every other unreadable
          // shape still gets the generic finding (see danglingItems in
          // src/frontmatter.mjs for what counts as dangling and why).
          // Under a field that takes any text, a group of scalar items is
          // also a legal folded value, so only its type can tell them
          // apart: those keep the generic finding.
          const dangling = danglingItems(frontmatter, fieldName, { scalarItems: !takesAnyText(spec, frontmatter) });
          if (dangling !== null) {
            findings.push({
              file,
              line: dangling.line,
              check: 'frontmatter-dangling-items',
              unreadable: true,
              messageKey: 'house.extension_fields.dangling_items',
              params: { field: fieldName, line: dangling.line, list: dangling.list },
            });
            continue;
          }
          findings.push({
            file,
            line,
            check: 'shape-readable',
            unreadable: true,
            messageKey: 'common.shape_unreadable',
            params: { field: fieldName },
          });
          continue;
        }

        // The placeholder exemption: only under templates_dir, and only
        // once the value is confirmed present and readable, since an
        // unreadable shape is reported above regardless of where the
        // file lives.
        if (placeholder && isUnderPath(file, templatesDir) && placeholder.test(value)) continue;

        if (spec.type === 'boolean' && !isValidBooleanValue(value)) {
          findings.push({ file, line, check: 'value-kind', messageKey: 'house.extension_fields.boolean', params: { field: fieldName, value } });
        } else if (spec.type === 'number' && !isValidNumberValue(value)) {
          findings.push({ file, line, check: 'value-kind', messageKey: 'house.extension_fields.number', params: { field: fieldName, value } });
        } else if (spec.type === 'date' && !isValidIsoDate(value)) {
          findings.push({ file, line, check: 'value-kind', messageKey: 'house.extension_fields.date', params: { field: fieldName, value } });
        } else if (spec.type === 'enum') {
          const noteType = readScalar(frontmatter, 'type');
          const allowed = allowedEnumValues(spec, typeof noteType === 'string' ? noteType : null);
          if (allowed !== null && !allowed.includes(value)) {
            findings.push({
              file,
              line,
              check: 'enum-value',
              messageKey: 'house.extension_fields.enum',
              params: { field: fieldName, value, allowed },
            });
          }
        }
        // spec.type === 'string' has no further shape to check: any
        // readable scalar already satisfies it.
      }
    }
    return findings;
  },
};

// The line, in the WHOLE file, that body-relative line index `bodyLineIndex`
// (0-based) falls on. `body` is always an exact suffix of `fullText` (both
// come from the same splitFrontmatter call, and body is never rebuilt),
// so counting the newlines in the untouched prefix is enough to place any
// later line without re-deriving how long the frontmatter block was.
//
// Exported for src/rules/lint.mjs (this ruler's sibling, phase 1b): the
// column-heading check needs the exact same body-relative-to-whole-file
// line arithmetic to point at a table's header row, and a second copy of
// four lines of pointer math is still a second copy that can drift from
// this one, however small the surface.
export function bodyPrefixLineCount(fullText, body) {
  const prefixLength = fullText.length - body.length;
  return fullText.slice(0, prefixLength).split('\n').length;
}

// --- link scanning: markdown links, balanced brackets and parentheses -------------
//
// Fix round 1: the previous version found a link's own text at the
// first "]" and its target at the first ")", both by regular expression
// character class, so bracketed link text and a target containing its
// own parenthesis were either invisible or reported under a garbled
// name. Both are now found by BALANCED matching, tracking nesting depth
// the same way src/frontmatter.mjs's own findMatchingClose does for an
// inline mapping or list value: an inner matched pair of the same
// character does not close the outer scan early.
//
// One consequence worth stating rather than leaving implicit: for a
// link nested inside another link's text, such as an image inside a
// link ("[![alt](img.png)](outer.md)"), balanced matching for the TEXT
// span walks straight past the inner image's own "[alt]" (it nests
// correctly inside the outer pair) and lands on the OUTER "]", so the
// outer target ("outer.md") is now found correctly, where the previous,
// unbalanced version found only the inner one ("img.png") and never saw
// the outer link at all. The inner image is, in exchange, never
// independently scanned: it is now simply part of the outer link's
// text. This module's own header names this as a declared trade-off,
// not a silent gap: only the outer link of a nested pair is ever
// checked.
//
// Declining, not guessing: a "[" with no balanced closing "]" on the
// same line, or one not immediately followed by "(...)" with a balanced
// close of its own, is not a link at all here, and the scan simply
// continues from the very next character, so one malformed bracket does
// not blind the rest of the line to a later, well-formed link.
// Fix round 2: a backslash-escaped bracket in link text ("[a \] b](url)")
// used to be read as a real closing bracket, since depth tracking alone
// does not know a "\]" is a literal character rather than structure.
// That made the whole link invisible: the scanner found a false close
// with no "(" right after it, judged the "[" not a link opener at all,
// and moved on one character at a time, never finding the real link
// this text describes. Skipping the character right after ANY
// backslash, of either open or close, is CommonMark's own general
// escaping rule for ASCII punctuation, not a bracket-specific patch, so
// it applies here to both the text span and the target span alike.
function findBalancedClose(line, openIndex, open, close) {
  let depth = 1;
  for (let i = openIndex + 1; i < line.length; i++) {
    if (line[i] === '\\') {
      i++; // the next character, open/close or not, is escaped: never structural
      continue;
    }
    if (line[i] === open) depth++;
    else if (line[i] === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findLinkAt(line, openIndex) {
  const textEnd = findBalancedClose(line, openIndex, '[', ']');
  if (textEnd === -1) return null;
  if (line[textEnd + 1] !== '(') return null;
  const targetOpen = textEnd + 1;
  const targetEnd = findBalancedClose(line, targetOpen, '(', ')');
  if (targetEnd === -1) return null;
  return { target: line.slice(targetOpen + 1, targetEnd), nextIndex: targetEnd + 1 };
}

function scanLinksInLine(line) {
  const results = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] === '[') {
      const found = findLinkAt(line, i);
      if (found) {
        results.push({ target: found.target, index: i });
        i = found.nextIndex;
        continue;
      }
    }
    i++;
  }
  return results;
}

function scanLinks(strippedBody) {
  const results = [];
  const lines = strippedBody.split('\n');
  for (let i = 0; i < lines.length; i++) {
    for (const { target } of scanLinksInLine(lines[i])) {
      results.push({ target, lineIndex: i });
    }
  }
  return results;
}

const WIKILINK_PATTERN = /\[\[([^\]]*)\]\]/g;

function scanWikilinks(strippedBody) {
  const results = [];
  const lines = strippedBody.split('\n');
  for (let i = 0; i < lines.length; i++) {
    WIKILINK_PATTERN.lastIndex = 0;
    let match;
    while ((match = WIKILINK_PATTERN.exec(lines[i])) !== null) {
      results.push({ target: match[1], lineIndex: i });
    }
  }
  return results;
}

// Strips a trailing quoted title ("target \"title\"") and a surrounding
// "<...>" wrapper, both legal markdown around a link target, so neither
// is mistaken for part of the path itself.
// A raw, unescaped space in a BARE (not "<...>"-wrapped) link
// destination is not legal markup at all in this format: CommonMark
// requires such a destination to be wrapped in angle brackets, or the
// space itself backslash-escaped, and this reader recognises neither
// convention beyond the one check below. Fix round 2: a target like
// "my file.md" used to be read as a literal, real destination and
// reported broken (or not), a confident claim either way about
// something this markup does not parse as a link in the first place.
// A space immediately preceded by a backslash is escaped, not raw.
function hasRawSpace(text) {
  return /(?<!\\) /.test(text);
}

// Returns the link's destination, or null when the raw text is not a
// valid link destination at all (see hasRawSpace above), in which case
// the caller must treat the whole thing as not being a link, producing
// no finding, right or wrong, rather than a confident claim about text
// this markup does not parse as a link.
function parseLinkTarget(raw) {
  let target = raw.trim();
  const titled = /^(\S+)\s+(?:"[^"]*"|'[^']*')$/.exec(target);
  if (titled) target = titled[1];
  const angleWrapped = target.length >= 2 && target.startsWith('<') && target.endsWith('>');
  if (angleWrapped) target = target.slice(1, -1);
  if (!angleWrapped && hasRawSpace(target)) return null;
  return target;
}

const SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

function isExternalLink(target) {
  return SCHEME_PATTERN.test(target) || target.startsWith('//');
}

function splitFragment(target) {
  const index = target.indexOf('#');
  return index === -1 ? [target, ''] : [target.slice(0, index), target.slice(index + 1)];
}

// Strips a trailing query string ("?v=1"): a target this vault serves
// through something that reads one (a generated page, a cache-busting
// parameter) still names the same file, and the file existing is what
// this rule checks, not the query. Fix round 1: this used to be
// unhandled, so a link precisely this shape was reported broken though
// the file it named was fine.
function stripQueryString(pathPart) {
  const index = pathPart.indexOf('?');
  return index === -1 ? pathPart : pathPart.slice(0, index);
}

// Percent-decodes a path ("real%20file.md" -> "real file.md"), the
// correct way to link a file whose name contains a character the
// markdown link syntax cannot carry unescaped. Fix round 1: this used
// to be unhandled too, so a correctly percent-encoded link to a real
// file was reported broken. A malformed escape sequence is declined,
// not thrown: decodeURIComponent throws on one, and the raw, undecoded
// text is kept instead, which is never worse than the input already
// was.
function decodePathSafely(pathPart) {
  try {
    return decodeURIComponent(pathPart);
  } catch {
    return pathPart;
  }
}

// Turns a link's path part into ONE canonical vault path: the form
// posix.normalize produces, with any trailing slash removed, so that
// "subdir/" and "subdir" are one path and not two. The vault root is
// spelled "." (what normalize returns for it), and a path that climbs out
// of the vault keeps its leading "..".
//
// This used to hand posix.normalize's raw answer straight to the
// existence check and straight into the finding's own "resolved to"
// evidence, which is where two of the four false reports came from. For
// "subdir/more.md" linking to "../", normalize returned "./"; the vault
// root was then looked up under the literal name "./", found missing, and
// the message printed "resolved to \"./\"" as its evidence, which is
// neither the link the author wrote nor anything that exists on disk. The
// one field added to make a broken-link message understandable instead of
// insulting was garbage for exactly the shapes a human writes by hand.
//
// Exported for src/rules/lint.mjs: the orphan and index-completeness
// rules both need to turn a link's raw text into the one canonical vault
// path this function already defines, to walk the same graph
// link-target-exists resolves against. Writing a second normaliser would
// risk the two rulers disagreeing about what a link resolves to, which
// is exactly the class of defect this file's own header names for the
// code stripper.
export function resolveLinkPath(file, pathPart) {
  const joined = pathPart.startsWith('/') ? pathPart.slice(1) : posix.join(posix.dirname(file), pathPart);
  let normalized = posix.normalize(joined);
  // A trailing slash is the only thing normalize leaves behind that would
  // make one path look like two. Nothing here strips a leading "./" or
  // rewrites "." into "": posix.join and posix.normalize never produce
  // the first, and "." is the canonical spelling of the root that
  // classifyTargetPath already resolves. A guard for either would be a
  // clause no input can reach, which reads as defended and is not.
  while (normalized.endsWith('/') && normalized.length > 1) normalized = normalized.slice(0, -1);
  // A path that climbs out of the vault ("../../elsewhere.md") is returned
  // as it is, still canonical: it is a real answer to "where does this
  // point", it is genuinely not a vault path, and classifyTargetPath
  // reports it as 'outside' without ever stat'ing anything beyond the
  // root.
  return normalized;
}

// The path a target names, with no fragment or query string and its
// percent-escapes decoded, or null when it names none (a URL, a fragment
// alone).
function internalPathPart(target) {
  if (isExternalLink(target)) return null;
  const pathPart = decodePathSafely(stripQueryString(splitFragment(target)[0]));
  return pathPart === '' ? null : pathPart;
}

// Iterates every internal (non-external, non-fragment-only) link target
// in `file`'s body, already stripped of fenced and inline code, handing
// each to `visit(target, pathPart, fileLine)`. `pathPart` has already
// had its query string stripped and its percent-escapes decoded, so
// neither link-style nor link-target-exists has to repeat that work or
// risk disagreeing about it. Shared by both rules so they can never
// disagree about what counts as an internal link in the first place.
//
// Exported for src/rules/lint.mjs (phase 1b, this ruler's sibling): the
// orphan rule builds its reachability graph by following exactly these
// links, and the index-completeness rule asks the root index the same
// question link-target-exists already answers ("what does this link
// resolve to"). Both need the identical extraction link-style and
// link-target-exists already share, per this module's own header on why
// a second link scanner is not an independent implementation, it is a
// second chance to disagree about what a link is.
export function forEachInternalLink(file, context, visit) {
  const text = context.readFile(file);
  const { body } = splitFrontmatter(text);
  const stripped = stripCode(body);
  const prefixLineCount = bodyPrefixLineCount(text, body);
  for (const { target, lineIndex } of scanLinks(stripped)) {
    const parsed = parseLinkTarget(target);
    if (parsed === null) continue; // not a valid link destination in this markup at all: not a link
    const pathPart = internalPathPart(parsed);
    if (pathPart === null) continue;
    visit(target, pathPart, prefixLineCount + lineIndex);
  }
}

// Iterates every wikilink in `file`'s body, already stripped of fenced
// and inline code, handing each to `visit(target, fileLine)`. Mirrors
// forEachInternalLink's own read/split/strip/line-count sequence exactly
// (this file used to repeat that sequence a second time, inline, inside
// no-wikilinks below; that copy is gone now, in favour of this one
// shared function, which no-wikilinks calls too).
//
// Exported for src/rules/lint.mjs (fix round 1): a note reached only
// through a wikilink was reported unreachable by the orphan rule, and
// validate.wikilinks defaults to "allow", so this was not an edge case
// missed, it was the default path never covered. `target` is the raw
// bracket text, with no target-resolution applied here: no-wikilinks
// (this rule's own other caller) never resolves a target either, it
// only forbids the syntax, so there has never been an established
// resolution rule in this codebase for this function to reuse. lint.mjs
// records the resolution rule it applies to that raw text as its own,
// separate judgment call, since this is the first caller that ever
// needs one.
export function forEachWikilink(file, context, visit) {
  const text = context.readFile(file);
  const { body } = splitFrontmatter(text);
  const stripped = stripCode(body);
  const prefixLineCount = bodyPrefixLineCount(text, body);
  for (const { target, lineIndex } of scanWikilinks(stripped)) {
    visit(target, prefixLineCount + lineIndex);
  }
}

// --- link-style (validate.link_style) --------------------------------------------

const linkStyle = {
  id: 'link-style',
  check(files, context) {
    const style = context.config?.validate?.link_style ?? 'any';
    if (style === 'any') return [];
    const findings = [];
    for (const file of files) {
      // Fix round 2: this rule judges `isAbsolute` against `pathPart`
      // (already query-stripped and percent-decoded), but used to quote
      // only the raw `target` text in its own message, so a link like
      // "%2Fetc/passwd" could be reported as "starts with a slash"
      // while the quoted evidence in the message plainly does not show
      // one. Both are named now, whenever they differ, so the message
      // always shows the evidence for what was actually judged.
      forEachInternalLink(file, context, (target, pathPart, line) => {
        const isAbsolute = pathPart.startsWith('/');
        const seen = pathPart === target ? `"${target}"` : `"${target}" (resolved path "${pathPart}")`;
        if (style === 'file-relative' && isAbsolute) {
          findings.push({
            file,
            line,
            check: 'file-relative',
            messageKey: 'house.link_style.file_relative',
            params: { seen },
          });
        } else if (style === 'bundle-absolute' && !isAbsolute) {
          findings.push({ file, line, check: 'bundle-absolute', messageKey: 'house.link_style.bundle_absolute', params: { seen } });
        }
      });
    }
    return findings;
  },
};

// --- link-target-exists (validate.link_targets) ------------------------------------
//
// The only rule in this ruler that reads context.all instead of files:
// a link may legitimately point at a non-markdown attachment, which is
// exactly why the single walk this ruler is handed asks for every file,
// not only the markdown subset.
//
// Why this rule is configurable, and why it is still on by default.
//
// The Open Knowledge Format tells a CONSUMER to accept a broken link,
// twice and in MUST language. Section 6.1: "Consumers MUST accept broken
// links. A link whose target is not in the bundle is not malformed. It can
// be knowledge that nobody has written yet." Section 11.2 lists broken
// links among the things consumers must not reject a bundle over. This
// rule was hard-coded on, under a heading saying the vault departs from
// rules it declared, in a module whose own header promises that every
// setting comes from the config. All three of those were false at once, which is how a rule the format
// explicitly tolerates came to be the single most likely way this tool
// tells a person something untrue about their own vault.
//
// It is a HOUSE rule now, in name and in fact: validate.link_targets is
// "report" (the default) or "off". It stays on by default because
// brain-kit validate is a PRODUCER-side tool. Section 6.1 binds the
// consumer that READS a bundle it did not write, and its reason is
// generous: a dangling link may be knowledge nobody has written yet, and
// refusing the whole bundle over one is how a reader loses the rest. The
// author of the vault is in the other position entirely: they can look at
// the link and say which of the two it is, and a typo in a path is
// invisible until something says it out loud. This rule found a real
// broken link in the reference vault. An adopter who reads section 11 and
// disagrees now has a setting, and an adopter who wants the findings
// without the red exit code has validate.fail_on (see
// src/commands/validate.mjs).
//
// What "broken" means, narrowly. A target that EXISTS is not broken,
// whatever shape it takes:
//
// - A directory resolves. "[Subdirectory](subdir/)" is the line section 8
//   prints as its own worked example of an index entry, and it was
//   reported broken, because walkVault returns files and no directory can
//   ever be in that set.
// - "./" and "../" resolve, through resolveLinkPath's normalisation
//   above.
// - A target inside a directory the configuration told the walk to skip
//   is PRESENT but UNWALKED, and says so in those words. It used to be
//   reported as "does not resolve to a file in this vault" while the
//   owner was looking at the file on disk: validate.ignore_paths silently
//   doubled as a break-every-link-into-here switch, because one walk fed
//   both the ignore filter and the existence set. It is still worth
//   saying, because a link into skipped territory is a link this tool
//   cannot vouch for, but it is a different sentence. Inside a git
//   repository a file git would not publish is unwalked the same way
//   (src/file-set.mjs), and the same sentence names that reason too: the
//   link works on the owner's disk and breaks for everyone the push
//   reaches.
//
// `superseded_by` (section 5.4) is judged with the body's links: section 6
// resolves both the same way, and a replacement that is not there sends a
// reader nowhere.

const linkTargetExists = {
  id: 'link-target-exists',
  check(files, context) {
    const setting = context.config?.validate?.link_targets ?? 'report';
    if (setting !== 'report') return [];
    const findings = [];
    for (const file of files) {
      const judge = (target, pathPart, line) => {
        const resolved = resolveLinkPath(file, pathPart);
        const state = classifyTargetPath(context.root, resolved, context.all);
        if (state === 'in-walk' || state === 'directory') return;
        if (state === 'unwalked') {
          findings.push({
            file,
            line,
            check: 'target-walked',
            messageKey: 'house.link_target_exists.unwalked',
            params: { target, resolved },
          });
          return;
        }
        findings.push({
          file,
          line,
          check: 'target-exists',
          absence: true,
          messageKey: 'house.link_target_exists.broken',
          params: { target, resolved },
        });
      };
      const { frontmatter } = splitFrontmatter(context.readFile(file));
      const supersededBy = readScalar(frontmatter, 'superseded_by');
      const pathPart = isBlank(supersededBy) ? null : internalPathPart(supersededBy);
      if (pathPart !== null) judge(supersededBy, pathPart, frontmatterKeyLine(frontmatter, 'superseded_by'));
      forEachInternalLink(file, context, judge);
    }
    return findings;
  },
};

// --- no-wikilinks (validate.wikilinks) --------------------------------------------

const noWikilinks = {
  id: 'no-wikilinks',
  check(files, context) {
    const setting = context.config?.validate?.wikilinks ?? 'allow';
    if (setting !== 'forbid') return [];
    const findings = [];
    for (const file of files) {
      forEachWikilink(file, context, (target, line) => {
        findings.push({ file, line, check: 'wikilink-forbidden', messageKey: 'house.no_wikilinks.forbidden', params: { target } });
      });
    }
    return findings;
  },
};

// --- root-okf-version (validate.require_root_okf_version) -------------------------

const rootOkfVersion = {
  id: 'root-okf-version',
  check(files, context) {
    if (!context.config?.validate?.require_root_okf_version) return [];
    if (!files.includes('index.md')) return []; // nothing to check without the root index itself
    const { frontmatter } = splitFrontmatter(context.readFile('index.md'));
    const value = readScalar(frontmatter, 'okf_version');
    const line = frontmatterKeyLine(frontmatter, 'okf_version');
    if (value === null) {
      return [{ file: 'index.md', line: null, check: 'declared', absence: true, messageKey: 'house.root_okf_version.missing', params: {} }];
    }
    if (value === undefined) {
      return [
        {
          file: 'index.md',
          line,
          check: 'shape-readable',
          unreadable: true,
          messageKey: 'common.shape_unreadable',
          params: { field: 'okf_version' },
        },
      ];
    }
    const expected = context.config.okf_version;
    if (value !== expected) {
      return [
        {
          file: 'index.md',
          line,
          check: 'matches-configured',
          messageKey: 'house.root_okf_version.mismatch',
          params: { value, expected },
        },
      ];
    }
    return [];
  },
};

// --- timestamp-deviation (validate.timestamp_deviation) ---------------------------
//
// See this file's own header for why this rule's check always returns no
// findings: downgrading a specification finding is not a thing this
// ruler's per-file loop can do on its own.

const timestampDeviation = {
  id: 'timestamp-deviation',
  check() {
    return [];
  },
};

// Downgrades a specification `should`-level timestamp finding to a
// warning (a `warning: true` field added alongside its own, unchanged
// `level`, never a rewrite of `level` itself: the original tier is a
// fact about the format, not something a house declaration gets to
// erase) when this vault has declared validate.timestamp_deviation as
// "allow". Defaults to "forbid", so an unconfigured vault gets the
// format's own answer, with every finding passed through untouched.
//
// Which findings are eligible is now a FLAG THE SPEC RULER SETS, not a
// list this module keeps. It used to be TIMESTAMP_ELIGIBLE, a frozen
// array of four (id, check) pairs, every one of them owned by
// src/rules/spec.mjs and spelled out here: add a timestamp-valued key to
// the spec ruler and you had to remember to come and edit the house
// ruler, with nothing at all to remind you. That is the fence
// duplication in a different costume, two modules that must agree kept
// apart, and this file has now paid for that shape three times (the
// fence stripper, frontmatterKeyLine, the calendar). A spec finding that
// is a timestamp FORM failure carries `deviationEligible: true` where it
// is built; the knowledge lives where the fact is.
//
// Three guards, and two of them are defence in depth on purpose:
//
// - `ruler === 'spec'` and `deviationEligible`: the selection itself.
// - `level !== 'should'`: a house declaration can widen leniency for a
//   `should`, never silence a conformance failure. No real finding
//   carries both `must` and the eligibility flag today, so this guard
//   cannot fire in production; it is the one thing standing between a
//   future `must`-level timestamp check and a vault that silences it by
//   editing its own config, and the test that covers it hands it a
//   hand-built finding for exactly that reason.
// - `absence`: a downgrade may never reach a finding that reports
//   something is NOT THERE. See the field's own explanation on
//   runHouseRules below.
export function applyTimestampDeviation(findings, config) {
  const setting = config?.validate?.timestamp_deviation ?? 'forbid';
  if (setting !== 'allow') return findings;
  return findings.map((finding) => {
    if (finding.ruler !== 'spec' || !finding.deviationEligible) return finding;
    if (finding.level !== 'should') return finding;
    if (finding.absence) return finding;
    return { ...finding, warning: true };
  });
}

export const HOUSE_RULES = Object.freeze([
  requiredFields,
  forbiddenFields,
  typeEnum,
  extensionFields,
  linkStyle,
  linkTargetExists,
  noWikilinks,
  rootOkfVersion,
  timestampDeviation,
]);

// Runs every rule over `files`, in order, and returns their findings
// flattened into one array, each stamped with `ruler: 'house'`, the id
// that produced it, and, since fix round 1, a `check`: a stable English
// name for the specific assertion inside the rule, unique within it (a
// required-fields finding names 'field-present', 'field-non-empty' or
// 'shape-readable', for instance, not just "required-fields" three
// times over). No `level`, no `section`: see this file's own header for
// why their absence is the point.
//
// Two booleans every finding carries, always present rather than
// sometimes, so a consumer never has to distinguish "false" from "this
// ruler forgot":
//
// - `absence`: this finding reports that something is NOT THERE (a key
//   missing, a value empty, a collection with no entries, a link target
//   that does not exist), as opposed to something present and malformed.
//   It is set at each `findings.push` that makes that claim, which is the
//   whole point of it. The invariant it protects, "a downgrade may never
//   reach a finding about something being ABSENT", was first guarded by
//   matching the finding's own rendered MESSAGE against a phrase, and a
//   single differently-phrased absence walked straight through it; task 8
//   then moved every message into lang/*/messages.json, so that guard had
//   come to depend on the wording of a translation file. A tool must not
//   infer its own semantics from its own prose, and it must certainly not
//   infer them from prose a language pack can change.
// - `unreadable`: this finding says only that a value's shape could not
//   be read (PARSER_LIMITS). It is never a claim about whether the value
//   is right, and in the spec ruler it is what stops a "we could not read
//   it" finding from being printed as a conformance failure (see
//   runSpecRules). Rules are data (HOUSE_RULES is a
// plain array of { id, check }), and this loop is the entire runner,
// mirroring runSpecRules in every way that matters: no rule is
// special-cased, so a future house rule is one array entry away.
export function runHouseRules(files, context) {
  const findings = [];
  for (const rule of HOUSE_RULES) {
    for (const partial of rule.check(files, context)) {
      findings.push({
        ruler: 'house',
        id: rule.id,
        check: partial.check,
        file: partial.file,
        line: partial.line,
        absence: partial.absence === true,
        unreadable: partial.unreadable === true,
        messageKey: partial.messageKey,
        params: partial.params,
      });
    }
  }
  return findings;
}
