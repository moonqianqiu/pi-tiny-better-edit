# Changelog

Notable changes, newest first. Versions follow [Semantic Versioning](https://semver.org/); the package is pre-1.0, so the tool schema may still change in a minor.

## 0.6.0 — 2026-12-19

- **A duplicate group rebuilt from tags kept across a plain read could swap two copies' tags.** A plain `read({anchors: false})` past the anchor space keeps `tags` without rows, in window-service order; rebuilding sorted old copies by that order against current copies by line number let an edit land on another identical line. Old rows are now sorted by index before neighbour matching.
- **A second leading U+FEFF was swallowed.** UTF-8 and GBK decoders now use `ignoreBOM: true`; only `decodeBytes` strips the one framing BOM, so a following U+FEFF stays first-line content through read and write.
- **The line-ending note compared indexes instead of surviving lines.** A batch that deleted and appended at once warned about a change that never happened, while closing an unterminated last line never warned. `applyEditsTracked` records terminators of surviving line copies and reports only real changes.
- **Smaller fixes:** `read` treats `limit: null` like an omitted limit and refuses blank `offset`/`limit` as `E_BAD_SHAPE`; paths trim again after stripping `@`; `read` checks abort around image work; a top-level `from` beside a non-empty `edits` array becomes an item and blank anchors are refused; undo write failures report `E_IO` with `publication: UNKNOWN`; `E_LOOP` counts restart on a fresh read; the release workflow matches the changelog heading as a whole version token. Details in [docs/history/audit-2026-12-19.md](docs/history/audit-2026-12-19.md).

## 0.5.4 — 2026-12-14

**The 18 source maps leave the tarball; the build still makes them.** 0.5.3 shipped `dist/` including a self-contained `.map` for every `.js`, which came to 235 kB of the 372 kB `dist/` — 63% of the code payload, 18 of 40 files. Nothing reads them by default: Node consults a map only under `--enable-source-maps`, and pi's `cli.js` sets neither that flag nor `setSourceMapsEnabled`.

- `files` now takes `dist/**/*.js`, so the package is 22 files / 56.5 kB again instead of 40 / 125.8 kB. The maps are still produced locally (`sourceMap` + `inlineSources`), so `node --enable-source-maps` on a checkout still resolves to TypeScript.
- No runtime change: `dist/index.js` and every module it imports are byte-identical, and the five e2e scenarios were run against the packed tarball (22 files, 0 maps) before publishing.
- The trade, stated plainly: a user who runs pi with `--enable-source-maps` on an installed copy now gets frames in `dist/*.js` rather than in `.ts`. `docs/development.md` §Release and `docs/design.md` §7 record why.

## 0.5.3 — 2026-12-14

**The package now ships compiled JavaScript instead of TypeScript sources.** Nothing the model sees changes: same tools, same schema, same receipts, same resident prompt. What changes is what lands in `node_modules`: `dist/` with `index.js` and `src/*.js` (plus a self-contained `.map` each), while the TypeScript `src/` stays in git and leaves the tarball.

- **One source of truth, one artifact.** `src/` is the only source; `npm run build` emits `dist/`, which is gitignored. `prepare` builds on `npm ci`, `npm pack`, `npm publish` and `pi install github:...`, so a stale `dist/` cannot be published by forgetting a step — the failure mode this layout is meant to remove.
- **Tests run what ships.** `pretest` builds, and every test file and measurement script imports `dist/` (`../dist/src/lock.js`, not `../src/lock.ts`). A green suite now says something about the tarball, not just about the sources. `scripts/e2e.mjs` takes `PI_EXT=` so the same five scenarios can be run against an unpacked tarball.
- **Stack traces still point at TypeScript.** `sourceMap` with `inlineSources` keeps the original source inside each map, so a trace from an installed copy resolves without the package shipping `src/`. Cost: the tarball grows from 59 kB to about 126 kB (40 files instead of 22).
- **`jiti` is gone from the dev dependencies.** It was only there to import `.ts` from tests and scripts; pi still bundles its own copy for loading extensions, so nothing else changes. `pi -e ./index.ts` in a checkout still works, but it exercises the source; `pi -e ./dist/index.js` exercises the artifact.
- **Publishing checks the artifact.** `publish.yml` now runs `npm run check` before `npm publish` — it previously relied on the version guard alone, so a red suite could reach the registry if the local `prepublishOnly` was skipped (the CI path never ran it at all).

## 0.5.2 — 2026-12-14

**A lone UTF-16 surrogate in `text` could reach disk as U+FFFD; a malformed value in the flat edit shape was guessed into a delete or a single-line rewrite; a flag sent as `"false"` was read as truthy and reverted the last edit; one refusal recommended a flag the caller already had; and a tag could publish a version `package.json` did not carry.** A release audit over every module (including the unaudited 0.5.0 renderer) and six throwaway harnesses — byte round-trip, single-range apply against an independent model, anchor identity over 4k modified documents, chained edits, duplicate-row identity, and anchor identity across a plain re-read — found one data-substitution bug, six input-shape holes, one lock that never healed, one wrong hint, one publishing gap, and one end-to-end gate that could pass a crashed run. Source fixes carry a regression test confirmed red against 0.5.0 (ten failing cases with today's test set); the workflow and e2e changes are verified by running them, since there is no unit test that could go red.

- **`text` carrying an unpaired UTF-16 surrogate is refused (`E_BAD_SHAPE`).** JSON can still deliver `"\ud800"`, and `Buffer.from(text, "utf-8")` silently writes U+FFFD for it: the receipt printed the character the model sent, the disk held a different one, and the stored snapshot named content the file did not have until the next `resolveAnchor` noticed. The check is on the text itself, before the lock is taken; a complete pair (an emoji) still writes as itself, and the GBK path keeps its own `E_ENCODING` for characters it cannot hold.
- **`read`'s 32,768-line refusal stops repeating "anchors: false" when the flag is already off.** With `anchors: false` and a string offset that is not a line number, the hint used to tell the model to do what it had just done; it now names the only thing left to fix — the offset.
- **`publish` refuses a tag that disagrees with `package.json`.** npm publishes the version `package.json` carries, so a tag such as `v0.6.0` on a `0.5.x` tree used to check the registry for `0.6.0` and then publish `0.5.2`, leaving a release nothing points at. The workflow now compares the tag to `package.json` before `npm ci` (verified both ways with a local bash run).
- **A malformed value is named, never guessed into a write.** The flat `from`/`to`/`text`/`at` form used to copy a field only when its type was right, so `text: null` (JSON's way of saying "nothing here") became *omitted text* — the one shape that deletes a line — `to: 5` collapsed a range into a single-line replacement, and `at: "inside"` became a rewrite. The values now travel as sent and only `assertEditItems` decides what each field may be, the same as the nested form. In the same family, a client that stringifies booleans (`undo: "false"`, `anchors: "false"`) used to hit truthiness: `undo: "false"` reverted the previous edit. `src/args.ts` converts only spellings with one reading — `true`/`false`/`1`/`0`, each also as a string; `undo`/`help`/`anchors` use it, and `undo` is then read strictly (see the follow-up below), because it is the one flag that decides a write by itself.
- **A field that arrived is read, not skipped.** Four smaller holes of the same family: `from`/`to` sent as a line number now gets "that is a line number; anchors are the 3-character tags from the rows" instead of the generic "must be a string" (and the flat shape no longer answers "no edits were given" about a call that gave one); an `offset` that is neither a number nor an anchor (a boolean, an array) is refused instead of silently serving page 1; `limit` accepts a decimal string (`"2"`) the way `offset` has since 0.4.1, so `"10"` stops being refused with "limit 10 is not a number of lines"; and `undo` together with `edits` is refused — it used to run the undo and drop the edits without a word.
- **A cancelled call stops.** The built-in `read` rejects the moment the host aborts (`if (signal?.aborted)` on entry, plus a listener); this plugin's `read` never touched the signal, so Ctrl-C still read, decoded and stored a snapshot for a page nobody wanted, and a cancelled `edit` still waited out the mutation queue and the file lock before noticing. `read` now checks after each await and passes the signal through, `edit` checks on entry as well, and an abort is re-thrown instead of being wrapped as an unexpected error.
- **Release notes end with the compare link, not an npm install line.** `release.yml` now finds the tag just below this one in version order and prints `Full Changelog: https://github.com/<repo>/compare/<previous>...<tag>`; no predecessor means no footer rather than a broken link. Re-running it with `overwrite` (documented in `docs/development.md`) rewrites an older release's body.
- **A lock this process left behind is taken back instead of waited on.** `release` retries `unlink` three times and then gives up, which on Windows can leave a lock file behind when an indexer or scanner still has it open. That lock records this process's own PID, so the liveness probe called it alive forever: every later edit of that file failed after three seconds as "another process is editing", until the process exited. A lock that names our PID while we are not holding it is now taken back at once, and acquisition is serialised per path inside one process (`takeLocalTurn`), because two callers can otherwise each take the same leftover and each takeover briefly frees the name for the other — a probe with a slowed lock file put two callers inside at once. A takeover also reads back the bytes it moved and puts them back unless they are the ones it verified. Windows reports a create racing a delete as `EPERM`/`EBUSY` rather than `EEXIST`; that is now treated as contention instead of failing the edit as `lock: UNAVAILABLE`. Confirmed red on 0.5.0 (`lock: TIMEOUT`).
- **The end-to-end gate fails a run that does not exit cleanly.** The four scenarios compared the final file bytes and nothing else, so pi could write the file, then crash, hang or be killed, and the gate would print `ok`. `scripts/e2e.mjs` now folds the exit code into the same verdict (`the run timed out` / `pi exited N`), and a fifth scenario drives `undo` through real pi — `read → edit → edit({path, undo: true})` — asserting the original bytes come back and the receipt says `undone a.ts`. Real two-process lock paths (a genuinely dead PID, a live foreign holder, two processes racing for one stale lock) are covered in `test/lock.test.mjs`.
- **Post-review follow-ups: an unreadable flag is refused, and the offset check runs before any row build.** `asFlag` hands unknown spellings back, but nothing named them: `undo: "yes"` (or `2`, `{}`) fell through to "not undo" and *applied the edits* — the same "field arrived, replaced by default" family, with a write as the default. `undo` now accepts only `true`/`false`/`1`/`0` (also as strings) and refuses the rest (`E_BAD_SHAPE`, nothing applied, undo record intact); `help`/`anchors` stay tolerant, where a wrong read writes nothing. `read`'s offset shape check moved ahead of the anchor build: on a file past 32,768 lines, `offset: {}` / `offset: true` used to report `E_TOO_LARGE` (and suggest `anchors: false`) about a field mistake, after paying a full row build, and `NaN`/`Infinity` slipped through to page 1; all are `E_BAD_SHAPE` now, before the build. `text: null`'s refusal gained the next step it was missing ("omit `text` to delete"), and the displaced-lock `unlink` now shares `release`'s short retry, so a takeover leaves a `.stale` file only when the file is really held open.
- **Docs follow.** design §4.5.8 records the surrogate refusal, §3.3 records the input-shape rules (flat pass-through, strict `undo`, offset-before-build), §9 records the take-back and its three residual windows, `help` gains one Encoding line (help is not resident), and `docs/testing.md` carries the new count. Resident prompt stays **595** (read 220 / edit 375; built-in 454); tests grow 167 → **180** (179 pass / 1 skipped: Windows symlink privilege), and e2e from 4 to 5 scenarios.

## 0.5.0 — 2026-12-14

**`edit` no longer opens to an empty body in the TUI.** Pi's built-in edit renderer only reads `details.diff` and `edits[].oldText/newText`; tiny's result keeps the diff in `content` with tags, and its parameters are `from`/`text`/`at`, so expanding the line showed only `edit <path>`. The tool now carries its own `renderCall`/`renderResult`, so Pi stops falling back to the built-in pair.

- **Native shape, no folding policy.** The title is `edit <path>`, home-shortened and linked the way the built-in edit does when the terminal supports it; the body is the receipt text line by line (`-` removed, `+` added, context and `tag│` dim). Collapsed and expanded draw the same full receipt, which is what the built-in edit does; density is left to plugins such as `pi-compact-tools`, which can still replace the collapsed line. `renderShell` is not set, so the host keeps its default shell, background and padding.
- **Cheap paths stay cheap.** A successful edit drops the redundant `edited <path> (-N +M)` summary line only when the body really has diff lines; undo, help and errors keep their text, coloured by `error`/`toolOutput`. `isPartial` draws nothing, and the renderer is stateless — grouped rendering calls it without host state.
- **No protocol change.** `content`, anchors, apply/lock/snapshot/undo are untouched; resident prompt stays **595** (read 220 / edit 375; built-in 454). Tests grow 158 → **167** (166 pass / 1 skipped), including nine renderer cases. `@earendil-works/pi-tui >=1.8.0` joins the peer set because the renderer uses its `Text`; `@earendil-works/pi-coding-agent` was already at `>=1.8.0`, which has all three hooks.
- **Latest Pi checked.** The dev dependency and e2e now run on `@earendil-works/pi-coding-agent@1.10.0`; the peer floor stays `>=1.8.0` because the renderer hooks and `ToolRenderContext` fields used here are unchanged.

## 0.4.3 — 2026-12-13

**Two regressions left by the quoted-line fallback: a retired all-digit tag could be read as a line, and a big file's plain-read escape hatch stayed closed for string offsets.** A post-release re-audit of 0.4.1 / 0.4.2 found both; each fix carries a regression test that was confirmed red against the 0.4.2 source.

- **A retired all-digit anchor is no longer read as a line.** A line that once got an all-digit tag (about 3% of them), then changed, leaves that tag in the snapshot's dead set. 0.4.1 fell through to the number fallback there, so `read({offset: "059"})` silently served line 59 — a window the model never asked for. The string branch now checks this file's dead set before the fallback; a retired tag keeps `E_UNKNOWN`, as it did in 0.4.0.
- **A quoted line number can use `anchors: false` past the anchor space again.** `needsRows` treated any string as a possible anchor, so `offset: "20000"` on a file over 32,768 lines forced the row build, hit `E_TOO_LARGE`, and `plainNumeric` refused the string — closing the exact escape hatch the error recommends, for exactly the clients that serialise numbers as strings. A quoted number no longer forces the build, and counts as plain-numeric for the bypass.
- **Docs say "live" where the code means it.** Help and both READMEs now say a quoted number is a line unless it is this file's live anchor or another file's anchor (this-file dead tags are not accepted as lines). design §4.2, risks and decisions record the dead-before-number order and the quoted-number/bypass rule; `docs/history/audit-2026-12-13.md` gains §F; bench notes that the A/B totals were measured at 557 resident tokens, before the 595 prompt. Tests grow 156 → **158** (157 pass / 1 skipped); resident prompt is unchanged at **595**; `edit`'s `from` still has no numeric fallback.

## 0.4.2 — 2026-12-13

**The `offset` line now asks for the unambiguous form.** 0.4.1 accepted a quoted number, but "number or quoted digits" read as two equal options — and a quoted number is the only form that can collide with an all-digit anchor. The description and the schema field now say `number = line (prefer it; quoted numbers also work); other string = HASH`, so strings stay reserved for anchors while the fallback remains invisible tolerance. Help and both READMEs say the same in full. Resident prompt grows 586 → **595** (read 220, edit 375; built-in 454); behaviour, tests (156) and error messages are unchanged.

## 0.4.1 — 2026-12-13

**A quoted line number is a line now, and the prompt stops leaving three traps unlabelled.** Reported from a field test: every `offset` sent as a string — `"2"`, `"2.0"`, with or without `limit` — came back `E_UNKNOWN: 2 is not an anchor`, so paginating a file by line was impossible for a client that serialises numbers as strings.

- **A string holding only a number reads a line.** `offset` is `number | string` because a string can be an anchor; pi coerces a single-typed field (`limit: "3"` arrives as `3`) but not a union, so `"2"` stayed a string and took the anchor branch. `read` now looks the string up as an anchor first (so a tag that happens to be all digits, like `"059"`, still names its row), then checks whether it is another file's anchor (`E_FOREIGN` still wins over "line 59"), and only then reads a whole number as a 1-based line. `"12x"`, `"2 3"` and other non-numeric strings keep the anchor error.
- **The prompt now labels the three most likely misuses.** The `offset` line says `number or quoted digits = line`; the `text` field says content only, no `HASH│` prefix (the tool already refused a copied row, but only after the round was spent); `edit`'s description mentions `undo: true`, which was previously visible only in the schema and help. Resident prompt grows 557 → **586** (read 211, edit 375; built-in 454); the three lines are bounded costs, and each replaces a ~200–300 token failed round.
- Tests grow 155 → **156** (155 pass / 1 skipped): a quoted line number reads a line while a real anchor still wins, and a quoted all-digit tag from another file is `E_FOREIGN`, not line 123. Docs synced: design §4.2/§6.1–6.2, help, both READMEs, `docs/testing.md`, `docs/risks.md`, `docs/decisions.md`; the measurement is [docs/history/audit-2026-12-13.md](docs/history/audit-2026-12-13.md) §E.

## 0.4.0 — 2026-12-13

**A range is checked as a whole now, and three byte-layer rules match what the docs already promised.** A release sweep over every module (`src/`, `test/`, `docs/`, workflows) plus three throwaway harnesses — anchor identity over 30k random documents and changes, byte round-tripping over 50k random strings, and an exhaustive `applyEdits` matrix over lengths 1–4 × four terminators — found six reachable defects. Each behavioural fix below was written as a regression first and confirmed red against the previous source. This is a minor rather than a patch because two answers widen: a range now also needs every line of its span served (a paginated gap is refused instead of replaced), and a tag is bound to the file that issued it, so the same text in two files is two anchors.

- **A range edit could rewrite lines the model never read.** Only `from` and `to` were resolved; a line inserted, removed or changed *between* them after the read was replaced silently (`A\nB\nC` read, disk becomes `A\nB\nZ\nC`, `from=A to=C text=X` wrote `X\n`). `resolveRange` now compares the served span with the current one line by line and refuses with `E_STALE`, naming the first divergence and printing the window to re-read from. A block that only moved (interior unchanged) still applies.
- **A 1:1 replacement normalized mixed line endings.** `replaceRange` used the first replaced line's terminator for the whole span, so `one\r\ntwo\nthree\r\nfour` came back with `two` on CRLF. Each slot now keeps its own termination — what design §4.5.3 and "mixed stays mixed" already said.
- **`at: "after"` copied the wrong line's terminator.** The insertion point `end + 1` made `baseEol` read the *next* line, so `a\r\nb\nc\n` inserted after `a` produced an LF line. Insertions now copy the anchor line (the line before the point for `after`), falling back to the file's style only when that line has no terminator.
- **An emptied file kept its old tags authorized.** `SnapshotStore.put` read `rows.length === 0` as both "a plain read past the anchor space" and "the file has no lines", so an edit that emptied a file left the deleted lines' tags live. `put` now takes `keepPreviousTags`, set only by the plain-read bypass; every other empty rebuild retires them.
- **A `-` row could print a tag the model never held, or one live for another line.** When the file changed outside the target, the diff rebuilt `before` without reserving the session's tags, so a colliding newcomer could take one the model holds. The rebuild now goes through `rowsFor` (reservations included) and from the placeholder-carrying array the diff actually prints, so an empty file's `-` row shows the tag it was served.
- **Two diagnostics named the wrong problem.** An anchored read past the 32,768-line cap said "use another tool" when `anchors: false` is the way in; `edits` sent as an unparseable string fell through to "no `edits` were given". Both now say what happened and what to do. The `undo` comment claimed the pre-edit anchor survives an undo; it does not (the tag is already dead), so the comment now says the line needs a short re-read — behaviour unchanged, still fail-closed.
- **A range over lines that were never served was applied silently.** Paged reads leave a gap: reading 1–100 and then 201–300 puts 101–200 in the snapshot but never in the model's context, and `from=1 to=300` compared only content — which had not changed — and replaced 200 unseen lines. `resolveRange` now also requires every line of the span to still carry the tag it was served with (`servedAt`), and refuses `E_STALE` with the gap window when one does not. Content equality proves "nothing changed"; the tag check proves "the model saw it". Ranges over a single fully served window, and a block that only moved, still apply.
- **Tags were unique per file only when the files did not share text.** Two files holding the same line issued the same 3 characters, so a tag remembered from `a.ts` could edit that line in `b.ts` and `E_FOREIGN` could not tell — it only fired when the other file had never issued that tag. The anchor identity now includes the file (the snapshot key) as a scope: tags stay 3 characters and still hash only their own line text, but each file issues its own, so a foreign tag is refused (`E_FOREIGN`, naming the file) instead of landing on a same-text line. The identity is unchanged outside a session (empty scope), so the pinned unit-test tags still hold; the two collision tests now search their colliding pair under the file's real scope, since the pair they used to pin only collides without one.
- Tests grow 144 → **155** (154 pass / 1 skipped: Windows symlink privilege). New: a range whose interior changed writes nothing, a range that only moved still applies, a range over lines that were never served writes nothing, an insertion beside such a range still applies (only its ends need serving), a 1:1 replacement keeps each slot's terminator, an insertion copies the anchor line's terminator, an edit that empties a file retires its tags, a `-` row built after an unread change shows the tag the model holds, a tag served for one file is refused on another with the same text, a tag belongs to one file (same line, two scopes, two tags), and `edits` sent as non-JSON text names that mistake. The 32,768-line read assertion now also requires `anchors: false` in the hint.
- Docs follow the code: design §4.2 gains the interior rule and the end-to-end service rule, §3.2 spells out the file scope in the hash, §4.5.3 spells out per-slot vs. count-changing replacements and the `after` anchor line, §11 records how far the per-file scope closes cross-file reuse; `help`, both READMEs, and `docs/testing.md` are updated. The audit record for this round is [docs/history/audit-2026-12-13.md](docs/history/audit-2026-12-13.md).

## 0.3.10 — 2026-12-13

**npm metadata only, no code change.** `keywords` grows 5 → 9 to line up with the GitHub topics: adds `pi` and `pi-coding-agent` (the terms people actually search), `hash-anchor` alongside `hashline`, and `typescript`. Registry metadata is fixed at publish time, so this release exists only to carry the wider keyword set to npm; `0.3.9` and `0.3.10` behave identically.

## 0.3.9 — 2026-12-11

**Anchor identity is a physical line, not `(k, content)`.** A duplicate group that shrank, or a copy inserted at the old index, could leave the old tag pointing at another physical line with the same text; the edit then landed on a line the model never saw. Tags are now pinned only when the content and the recorded neighbours still match, and retired tags stay dead.

- `AnchorRow` records `dupes` (how many identical lines the serving snapshot held). `FileSnapshot` gains a `dead: Map<string, AnchorRow>`.
- `buildAnchorRows` starts by reserving every old tag as dead. A unique line still follows its content unless it gains duplicates and moves; a duplicate group keeps tags only after a perfect row-for-row matching through the recorded neighbours. A changed-size group retires whole, and a changed-membership group with no perfect match retires whole; neither shifts by `k`.
- `resolveAnchor` checks `dead` before `atIndex` or the unique-content shortcut. A duplicate group that changed size refuses with `E_STALE`; a group whose membership no longer matches row-for-row refuses with `E_AMBIG`. Neither can silently edit the survivor.
- `SnapshotStore.put` keeps a live tag only for a row that still exists; unmatched tags move to `dead`, and `put`/`rowsFor` pass dead tags back as reserved so a new line cannot claim them. `rows.length === 0` (a plain read past the anchor space) keeps the previous tags, but a later rebuild does not let an incomplete duplicate group use one as a unique line.
- Regression tests cover the three original reproductions: a changed duplicate, a duplicate inserted at the old index, and a tag that must not be reissued to a different physical duplicate.

**Truth pass on the byte layer and the tools.**

- `undo` now digests the exact bytes written, not the decoded text. A GBK file converted to UTF-8 outside the tool has the same characters but different bytes, and undo now refuses instead of writing the old GBK bytes back and silently undoing the conversion.
- The end-of-line note compares surviving `Line[]` terminators per line, not whole-file CRLF/CR counts. Deleting or inserting a line no longer reports that a surviving line ending changed.
- `assertWritableText` splits CR/CRLF and strips a leading `[+-]\s+` before looking for a copied `tag│`, so uppercase tags, `+ tag│`, `- tag│` and CR-separated rows are refused. Malformed `edits` items (`null`, a string, non-string `from`/`text`, invalid `at`) return `E_BAD_SHAPE` instead of a TypeError or `E_IO`.
- A UTF-8 BOM over a GBK body is detected as `mixed-bom`: read shows `BOM · not UTF-8`, and edit refuses with `E_ENCODING` instead of failing inside `encodeGbk(U+FEFF)`.
- `read` converts unexpected failures into the tool's normal `E_IO` answer, validates `path`, and keeps a plain read working when the tag pool is full: a changed line that cannot be re-anchored no longer makes the file unreadable or revokes the old tags.
- `read`/`edit` errors use the display path, not the absolute path; empty-file pagination says `0 lines total`; the 100MB and binary next-steps are shell-neutral (`sed`/`head` or PowerShell `Get-Content`).
- `lock.release` retries `unlink` briefly and never turns a successful write into a failed edit; a failed lock write removes only a lock whose token still matches (or whose contents are still unreadable), not a replacement another process just took.
- `help` no longer mentions a slash command that does not exist; the prompt restores the built-in read/edit behavior notes and the `UTF-16/32` description.
- `scripts/prefix-cost.mjs` now simulates all five characters of the 5-char anchor shape; the corrected `edit-pro` row is 901 tokens (+310, 4.19/line).
- Tests grow to 140: the duplicate-line regressions (changed size, same-size membership change, front/inside a run, unique line that gains duplicates, dead tag not reissued, an incomplete duplicate group after a plain read), plus two real-tool cases, encoding-only undo, mixed BOM+GBK, per-line EOL note, malformed edits, copied-row variants, a plain read with a full tag pool, full-space undo preflight, and a full-space duplicate-group deletion.

**Seven behaviours that were reachable in code, not just in theory.** A plain read of a 33,000-line file still built anchors and died on the 32,768-line cap; `undo` skipped the 100MB guard; `offset: "059"` could mean line 59 or anchor `059`; `edit` rejected a row pasted whole from `read`; a file turned binary after the read could still be edited; a collision could print a dead anchor the model never held; and a deleted file surfaced as `E_IO` instead of `E_NOT_FOUND`.

- **Plain reads past the anchor space.** `read({anchors:false})` no longer calls `rowsFor` unless it starts at an anchor; a 33,000-line file serves its first page, while an anchored read of the same file still reports `E_TOO_LARGE`. The snapshot's row budget now counts lines too, so the bypass cannot smuggle 400k+ lines into memory.
- **`undo` shares the read limit.** It stats, checks 100MB, then reads; a file grown past the cap is refused before it is loaded.
- **`offset` types are the contract.** A JSON number is a 1-based line; a string is always a 3-character anchor (a full row works, only the part before `│` counts). `"059"` is an anchor, never line 59. Description, schema, help and `E_UNKNOWN`'s `next` all say it.
- **`edit` accepts a whole row as `from`/`to`.** `resolveAnchor` takes the 3 characters before `│`, so the row the model just copied works without editing it by hand; a diff's leading `+ ` is ignored too.
- **`edit` refuses a file that became binary.** A NUL check after decoding stops a stale anchor from writing into a file `read` would now reject.
- **`-` rows in a diff use the anchor the model holds.** When the snapshot still matches the pre-edit text, `renderDiff` receives its rows instead of rebuilding a colliding line under a different tag.
- **A deleted target is `E_NOT_FOUND`.** Both `edit` and `undo` turn ENOENT into the same answer `read` gives, instead of `E_IO: ENOENT ... Fix the cause and retry`.
- Resident prompt is now **557** (read 204, edit 353; built-in 454): the `offset` contract plus the read/edit behavior notes and the batch-edit guideline added in this cycle. The detailed split is in [docs/design.md](docs/design.md) §6.1 and [docs/bench.md](docs/bench.md).

**Three remaining edges.** Undo records had no total cap, so a session that touched many large files could retain unbounded bytes; a stale lock was stolen by age alone, even when its owner was alive; and the atomic write's metadata contract was implicit.

- **Undo is bounded.** `UndoStore` keeps at most 64 files / 64MB of `beforeBytes`, evicting the oldest record first and always retaining the edit that just succeeded (a single oversized file is allowed as a soft overage). An evicted file returns the same "no edit to undo" answer as a file that was never edited.
- **A live lock is never stolen.** Stale takeover now requires both `age > staleMs` and a dead owner PID (`process.kill(pid, 0)`; `EPERM` counts as alive, `ESRCH` as gone). This closes the practical window where a slow but live holder's release could race a new holder. Release still checks the token; the residual read-token→unlink TOCTOU and PID-reuse limits are recorded in [docs/risks.md](docs/risks.md).
- **Metadata is a contract, not a promise.** The atomic write documents that it preserves only `mode & 0o777`; owner/group, setuid/setgid/sticky, ACL and xattr are not guaranteed, and Windows ACLs are inherited from the temp file. No write path was weakened to chase metadata: atomicity stays the priority. See [docs/design.md](docs/design.md) §4.4 and §11.
- New tests cover the undo count/byte caps and LRU refresh, a live stale holder that must not be stolen, and a release that must not delete a lock whose token changed.

**Two more, found while auditing that batch — both at the anchor-space limit.**

- **A full anchor space could be filled once and never rebuilt.** Pinning prefilled all 32,768 tags, so re-deriving a salted line's tag by probing hit "all 32768 anchors are taken" on the second read of the same file. A rebuild now looks the pinned `(k, content)` up in a `(k, content) → tag` map instead of searching for it; a 30k-line build measures no slower, and the rebuild path roughly 2–3× faster.
- **A plain read past the anchor space stored the previous generation's rows.** Those rows pinned tags for lines that were gone (space a full pool cannot spare) and left the diff indexing an array shorter than the file. Such a read now stores no rows, and `renderDiff` only uses `beforeRows` when it covers the whole file; an edit whose pre-edit state cannot be anchored is refused with `E_TOO_LARGE` before anything is written.
- Two small ones on the read path: an anchor that belongs to another file is `E_FOREIGN` instead of advising a re-read that cannot produce it, and a one-line file's header says `1 line` instead of `1 lines`.
- **A deleted file behind a path alias still says `E_NOT_FOUND`.** `realPath`'s fallback kept the alias path, so on Windows CI's short temp path the snapshot key no longer matched and `edit` answered `E_UNKNOWN`. The fallback now resolves the parent and keeps the basename; test `a deleted file behind a path alias is still E_NOT_FOUND` covers the junction case locally and the short-name case in CI.
- **A deleted tag stays dead.** A served row's tag remained in `snapshot.tags` after the line was deleted, but rebuilds only reserved the previous `rows`; new content that hashed to the dead tag could receive it and let a model silently edit a line it never saw. `SnapshotStore.rowsFor` now reserves every tag still authorized in `snapshot.tags` as well as the previous rows. At the full space this means deleting a served line does not free its tag for this session; only a rebuilt snapshot does.
- **Two wording corrections:** `help` now says the text before `│` must be exactly 3 characters (the code does not truncate), and the full-space `E_TOO_LARGE` next distinguishes a unique-line deletion from additions, replacements and duplicate-group changes that need a free tag.

**Post-audit edge fixes.** The audit's three blocking findings are covered: an incomplete duplicate group can no longer claim a unique old tag after a plain read, undo now rebuilds before writing so a full-space failure leaves the file untouched, and the full-space duplicate-deletion limit is stated in `design.md`/`risks.md` instead of being described as "deletion still works". The lock's failed-write cleanup now checks the token before unlinking.

**Final-audit fixes (2026-12-11, second pass).** Two more real bugs, both reproduced end to end before the fix and red-tested after it.

- **A pinned tag could still slide onto another physical line.** The rebuild matched old rows to current rows by physical identity (content + recorded neighbours), but then looked the pin up by the *new* `(k, content)` while it was stored under the *old* `k`. When a duplicate group's order changed — two identical lines swapping blocks, or a unique line gaining a copy above it while staying at its slot — the match succeeded, the `k` shifted, and the tag landed on the other copy: a silent wrong-line edit, the exact failure class 0.3.9 exists to refuse. Pins are now keyed by the physical index they were matched to, and a pinned tag stays unclaimable in the taken table so `claimTag` cannot hand it to a line whose new `(k, content)` equals the old row's. Regressions: a reordered group keeps each tag on its own line (unit + end-to-end), and a pinned line does not hand its tag to a copy above it.
- **A GBK file containing the single-byte euro was refused as "neither UTF-8 nor GBK".** CP936 maps € to the lone byte `0x80`, which the encoder's two-byte walk never produces, so a legitimate price list failed the round trip and edit refused it with a message blaming U+3000. `encodeGbk` now emits `0x80` for €; the round-trip proof still guards every other character. Regression: a `价格:€100` fixture from codepage 936 reads as GBK and an edit writes the euro back as the single byte.
- Tests grow 140 → **144** (143 pass / 1 skipped: Windows symlink privilege).

## 0.3.8 — 2026-12-11

**The plain read needed a sentence, not a better description.** 0.3.7 shipped `read({anchors: false})` with its reason in the parameter description — and two real models ignored it: 0 of 10 read-only prompts passed the flag. One `READ_GUIDELINES` line ("read: pass anchors: false when you will not edit what you read.") changed that to 12 of 22, and in 10 edit runs it cost one plain read, which `E_UNKNOWN`'s `next` repaired with a second, anchored read. The line adds 15 resident tokens (521 against 506, 67 over the built-in pair).

- **The measurement ships with it.** `npm run probe:flags` runs three prompts (explain, find, edit) against one file, records what each read call carried, and reports whether the edit landed. Counts and caveats in [bench.md](docs/bench.md); the two models were `sensenova-6.8-flash-lite` and `deepseek-flash`.
- **Design and records say why the 15 tokens are not optional**: [design.md](docs/design.md) §6.1 attributes them and states that the parameter alone was taken zero times; [decisions.md](docs/decisions.md) records the choice and the reversal triggers (misfire above 1/4 of edit tasks, or adoption below 1/4 of read-only ones); [risks.md](docs/risks.md) watches both.
- `docs/development.md` lists the new script; READMEs state what the 32 tokens buy.

## 0.3.7 — 2026-12-11

**A read can now decline its anchors.** `read({anchors: false})` returns plain lines — the built-in's shape — for the reads where nothing will be edited: understanding a project, checking what a file does, skimming before a decision. The rows it prints carry no tag and are not served, so they cannot be edited; when an edit does follow, the model re-reads the window it wants (a few lines, roughly 40 tokens) and edits that. The flag costs 17 tokens of resident prompt (506 against 489), and it removes the per-row tax that used to be unconditional: 2,336 → 1,774 on the 173-line fixture, ten tokens over the built-in.

- **Authorization follows what can be named.** A plain read still updates the snapshot — it is the model's picture of the file, and a later `E_STALE` window must agree with it — but `served` is empty, so nothing printed that way is editable by construction. The tests pin both halves: a tag invented after a plain read is `E_UNKNOWN`, and anchors printed before one stay valid.
- **`E_UNKNOWN` gained a `next`.** "Read the file again (anchors are on by default) and use a tag from its rows." The plain read created a new way to reach this error, and the fix is one line, not a new error code.
- **A plain read of an empty file prints the header only.** The single placeholder row exists to carry an anchor, and a plain read mints none, so it would be a blank line with no purpose. The continuation hint is suppressed with it.
- **Docs stop claiming the tax is unavoidable.** [bench.md](docs/bench.md) prices the escape hatch next to the prefix shapes; [design.md](docs/design.md) §4.1 says what a plain read authorizes and §6 what the flag costs; both READMEs gain "When this is the wrong tool" — one small edit, reading with almost no edits, a file you will never touch. `docs/decisions.md` records the choice and what would reverse it (a sampling where plain reads are followed by failed edits, or a quarter with no use at all); `docs/risks.md` watches for it.
- **`npm run audit` prints the plain read** next to the anchored one, so the pair cannot drift apart in the docs.

## 0.3.6 — 2026-12-10

**A re-read could hand an anchor you were holding to a different line.** `read` built its rows with `buildAnchorRows` directly — the one place in the plugin that did not pin the previous generation; the store's `rowsFor` does, since 0.3.4. Two lines that hash to the same 3-character tag are enough (a birthday collision in a 32,768-tag space): with one of them alone in the file it owns the tag, and re-reading after the other was inserted above it gave that tag to the newcomer. The anchor kept working and edited the wrong line. The regression pins a real pair — `line 18` and `line 141` both hash to `qez` — asserts they still collide, then fails on the old code at "the line the model holds keeps its tag".

- **A bare CR ends a line now.** `\r\n`, `\n` and a `\r` with no LF after it are one rule: each ends a line, and the terminator is written back as it was found. It used to stay inside the line and reach the model, so copying that row back split it in two. Same reading as the built-in `edit`'s `normalizeToLF`, and stricter than the built-in `read`, which hands the CR over. Files that really do hold lone CRs — progress output redirected to a file, `50%\r100%\n` — now show more rows than before, which is what every editor shows too.
- **`at` means nothing on an empty file.** `at: "after"` there wrote a leading blank line (`"\nfirst"`), and `at: "before"` printed a row the file does not have, whose anchor could only fail afterwards. Both sides of the placeholder row now mean "this is the first line": identical bytes and identical receipt to sending no `at`, and two edits that both claim that row get `E_OVERLAP` instead of one silently winning.
- **`edit` shares `read`'s 100MB cap.** It reads the whole file, decodes and rewrites it, so it could do no better — and it can only edit what a read handed anchors for. One guard in `bytes.ts`, tested on a file truncated to 100MB + 1 byte.
- **The endings note counts both carriage forms.** It used to count only CRLF, so an edit that moved a line to a bare CR changed the bytes in silence; it now says `became CR` too.
- `resolveAnchor` returns the line index and nothing else — `row` and `shifted` had no reader outside the tests, and the rebase is silent by design. `adopt` delegates to `put` rather than merging tags by hand; `read`'s two `limit` refusals are one.
- **`docs/development.md` now says how to settle a behaviour question**: the built-in tool first (`dist/core/tools/`), then the other anchor plugins ([plugins.md](docs/plugins.md)), then decide and record what would reverse it. Guessing produced a third behaviour nobody else had — the bare-CR rule above.

## 0.3.5 — 2026-12-10

**A batch sent bottom-up edited a line nobody named.** `applyEdits` checked overlap in coordinate order but applied in submission order, reversed — the same thing only when the model happened to submit ascending. A batch written from the bottom of the file up drifted on every earlier edit that changed the line count, and landed on a neighbour. It now applies the sorted placements. The test meant to cover this used two 1:1 replacements, so it could never fail; the new one submits bottom-up with a line-count change, and fails against the old code.

- **Long lines stay hidden.** `read` replaces anything over 50KB with a placeholder, but the diff and a rejection printed them in full: editing one 60KB line produced a 61,500-character receipt. One `clipLine` now serves all three, so the recovery path cannot cost more than the read it replaces.
- **Lock release checks the token.** The lock file carries a random token, and release only unlinks a lock it still owns; stealing a stale lock renames it first, so two processes that both judge a lock dead cannot both take it.
- **Symlinks are followed before writing.** A rename over a link replaced the link and left the target untouched; paths are now `realpath`'d, which also gives a link and its target one lock key and one snapshot.
- **`E_LOOP` counts one edit, not one file.** A different no-op no longer inherits the previous one's tally and reports "sent 4 times" on its second attempt.
- **`limit` follows `slice`, and an empty page is refused.** `-1` leaves one line off the end, as the built-in does; a limit that computes to zero rows — `limit: -5` on a 3-line file, or `offset: 5` with `limit: -1` — is `E_BAD_SHAPE` instead of `lines 5-4 of 5` and a hint to continue where you already are.
- **`text` with a NUL byte is refused.** It used to write successfully, after which `read` called the file binary and the model was locked out of what it had just edited.
- **The diff cap is 200 rows.** It said 200 and printed 201.
- **Undo restores bytes, not authorization.** It no longer marks every row of the file as served; anchors served before the edit stay valid, rows the model never saw do not become editable because they went through a restore.
- **`empty or omitted text deletes`** now appears in the tool description, where the model actually reads it, not only in `help`. That is the 2-token reason the resident prompt is **489** against 454 rather than 487; README, `bench.md` and `design.md` moved with it.
- `scripts/pi-command.mjs` holds the one copy of "find the pi CLI"; `e2e.mjs` and `ab.mjs` both had their own, and `ab.mjs`'s copy pointed at a checkout that no longer exists.

## 0.3.4 — 2026-12-10

**Two ways the tool could have hurt you, both gone.** A file over 32,768 lines made `read` hang forever: anchors are 3 base32 characters, so the space is finite, and the salt search that looks for a free one had no exit — a synchronous loop, so `abort` never got a turn. It now refuses at the door with `E_TOO_LARGE`, and says the limit is about lines rather than bytes. The second was quieter: when a group of identical lines changed shape on disk, a rebuild could hand an old anchor to different content, and the edit landed on a line the model never saw. A rebuild now pins each old tag to the line it named, so a tag can only be reused for the same line; anything else salts to a fresh one.

- Images are fitted to the model instead of arriving at whatever size they were: `convertToPng` for formats no provider takes inline, `resizeImage` against `ctx.model.inputLimits.images.resize`, and a dimension note when the picture was scaled. A 3000×1200 PNG now reaches the model as a 2000×800 JPEG with `multiply coordinates by 1.50` beside it. All three are package-root exports — the earlier note claiming they were internal was wrong, and the audit table has been corrected rather than left to drift.
- One anchor build per content instead of two or three: `read` builds once and hands the rows to the snapshot, `edit` renders its diff from the same rows it stores, and a refusal reuses the rows it just adopted. 30,000 lines: read 109 ms, edit 402 ms.
- The benchmark input is frozen (`scripts/fixtures/bench.ts`) so the numbers can no longer move when the source does; all tables re-baselined against it.
- Snapshots stopped carrying `digest` / `size` / `dev` / `ino`, which nothing read: the bytes an edit writes are always the bytes it just re-read, so identity could only add a failure path.
- The audit table now says what the code does. Six rows had recorded intent as fact — no `outputSchema`, no image resizing, no `truncateHead`, no bash hint, a "1.35M lines" limit that was really 32,768, and an `access()` pre-check that did not exist.
- Tests: 64 → 80. The new ones pin the two fixes, the image path (small, oversized, transcoded, and a model that cannot see images), and the diff's exact shape — markers, which rows carry an anchor, where truncation stops at 200 rows, and that the counts describe the whole change rather than the part that fit.

## 0.3.3 — 2026-12-10

**No ceiling on the pi version.** `>=1.8.0 <2.0.0` was meant as care, but pi went 1.8.0 → 1.9.0 → (soon) 2.0 in days, and a ceiling turns "might be broken" into "cannot be installed" — for users who update pi quickly, that is the worse failure. The range is now `>=1.8.0`. Compatibility is checked where it can be observed, not asserted at install time.

- The dev dependency follows upstream: `^1.9.0`. All 64 tests and all three e2e scenarios pass on 1.9.0.
- `ci.yml` gained an e2e job, Ubuntu only, that runs the real pi twice: the locked version (what the last release was built against) and `@latest` (what users are running). A failure in the second run means the plugin needs a change, and it should be found here rather than in a session.

## 0.3.2 — 2026-12-10

The package is unchanged. This release exists so the new publish path runs once in public, instead of first running during a release that matters.

- When `npm publish` fails, the workflow now asks the registry whether the version exists — six checks over 30 seconds — rather than reading npm's error text. A re-tag that races an earlier run is no longer a red X on top of a release that did happen.
- Also the reason the workflow changed at all: v0.3.0's first attempt reported success in 18 seconds and published nothing.

## 0.3.1 — 2026-12-10

**Undo now restores bytes, not text.** The record kept the decoded text and re-encoded it on the way back, which is the same thing for UTF-8 and not the same thing at all once a file can be read as GBK: a file judged UTF-8 by mistake would be written back as UTF-8 again, so undo removed the edit and kept the corruption. It now stores the bytes it read and puts them back verbatim — one fewer place where the encoding has to be guessed a second time.

Also makes one refusal tell the truth. A GBK file holding `A3 A0` — the second byte pair for U+3000, which no current encoder emits — decodes but does not round-trip, and used to be reported as "neither UTF-8 nor GBK". That reads as "this tool cannot handle GBK". It now says the file decodes as GBK but would not encode back to the same bytes, and names the likely cause.

## 0.3.0 — 2026-12-10

**GBK.** Until now a GBK file was readable only as replacement characters and refused for edit, which in practice means "this file does not work here". On Windows that is not an edge case.

- Detection is a proof, not a guess: decode as GBK strictly, re-encode, and accept only if the bytes come back identical. Anything that merely decodes is refused as before, because a wrong guess would be written back as corruption.
- The encoder is derived from Node's own ICU decoder instead of a shipped table (~24k entries, built once on the first write, ~30 ms), so it agrees with the decoder that accepted the file by construction. No runtime dependency was added.
- An edit writes the file back in the encoding it had. A character GBK cannot hold — an emoji — is refused with that character named, and nothing is written: the file's encoding is a fact about the file, not a parameter.
- `read` says `· GBK, no emoji` in its header, which is the whole warning budget: 6 tokens, only for GBK files, and it saves a ~2,000-token turn the first time it is right. The resident prompt is unchanged at 487.
- Known corners: one or two GBK characters inside an otherwise ASCII file can be valid UTF-8 by accident and are read that way; U+3000 has two byte pairs, and a file using the second one fails the round trip and stays refused.

Also fixes `npm run audit`, which had pinned a line number in `src/read.ts` that later became blank — the built-in tool rejected the empty `oldText` and the script died. It now picks a unique line from the fixture.

## 0.2.1 — 2026-12-10

Documentation only: the benchmark claim was too generous, and the README said so less clearly than it should.

- Re-ran the five-task suite on a stronger model (`deepseek-flash`): 42,331 → 32,292 (−24%), but the built-in no longer *fails* the stale cell — it passes 5/5 by spending 5.6 calls instead of 3.0. The advantage there is cost, not correctness.
- Outside that cell the two pairs are 23,878 against 22,758 (−4.7%), so 89% of the saving comes from recovery. README now reads "same price on ordinary edits, cheaper when something has already gone wrong" instead of implying a uniform discount.
- `docs/bench.md` carries both tables and the caveats; `docs/design.md` keeps only the inference, so the numbers have one home.

## 0.2.0 — 2026-12-10

`edit({ help: true })` now works, plus a cleanup pass with no behaviour change.

- **Fixed:** `help` was accepted by `read` but missing from `edit`'s JSON schema, so a model could not ask for the manual through `edit` even though the handler and the docs said it could. The property costs 12 prompt tokens; the resident total is now **487** against the built-in 454.
- Dead code removed: `byTag` (exported and imported, never called), `isToolError` (never used). `normalizeInputPath`, `hash32` and `ANCHOR_SPACE` are no longer exported — nobody outside their modules used them.
- "An empty file still has one addressable row" moved to `bytes.withVirtualEmptyLine`, and `edit` (both the edit path and `undo`) now uses it instead of repeating the ternary. One definition of "empty", instead of three.
- `edit`'s lock callback was indented one level too shallow; realigned. `eolNote` became `eolShiftNote()`, `attempts` reuses the lookup it already had, and `DiffRender.truncated` is now reported in `details` instead of being computed and dropped.
- `snapshot.ts` uses `joinLines` instead of two hand-rolled concatenation loops.
- Tests: the `workspace`/`rowsOf`/`plain` helpers that three files each defined now live in `test/helpers.mjs`.

## 0.1.3 — 2026-12-09

Documentation split, a Chinese README, and the first release published by CI.

- `README.md` now answers only "should I install this". The measurement method and both token tables moved to `docs/bench.md`; scripts, CI and publishing moved to `docs/development.md`.
- `README.zh-CN.md`: full Chinese version.
- `package.json` description corrected from 467 to 475 tokens — the number has been 475 since the indentation rule entered the prompt.
- `package-lock.json`: all 123 entries resolved against `registry.npmmirror.com`, so `npm ci` failed on CI with `EALLOWREMOTE`. Hosts rewritten to `registry.npmjs.org`; integrity hashes unchanged.
- Published by `publish.yml` through npm trusted publishing (OIDC) with a SLSA provenance attestation, replacing the manual token.

## 0.1.2 — 2026-12-09

- **Indentation drift is reported.** A 1:1 replacement whose leading whitespace differs from the line it replaces appends `! indentation changed on line N: "    " → ""` to the success reply. The bytes written are still exactly the ones sent; reshapes (a range whose line count changed) are not compared; at most 3 notes print. No prompt cost.
- `E_ENCODING` now carries a `next` hint for UTF-16/32 files and for invalid UTF-8.

## 0.1.1 — 2026-12-09

- **Cross-process lock** over the whole read → resolve → write window. `withFileMutationQueue` only serialises one pi process; two agents could read the same version and silently drop one write. A busy lock waits up to 3 s, then fails with `E_IO` and `lock: TIMEOUT` having written nothing; a lock older than 15 s is treated as abandoned.
- **Real-byte test suite**: mixed CRLF/LF terminators, BOM, a 2500-line file with a continuation hint, a 60 KB line as a placeholder that stays editable, PNG as an attachment, NUL bytes refused, GBK readable but not editable.
- Windows and Ubuntu CI, and the A/B harness behind the numbers in `docs/bench.md`.

## 0.1.0 — 2026-12-09

First public release.

- `read` and `edit` replaced by a 3-character anchor protocol (base32, lowercase, `i l o u` removed), 475 tokens of resident prompt against 454 for the built-in pair.
- Fail-closed recovery: `E_STALE`, `E_UNKNOWN`, `E_FOREIGN`, `E_AMBIG`, `E_OVERLAP`, `E_BAD_SHAPE`, `E_ENCODING`, `E_NOOP`/`E_LOOP`, `E_IO` with `publication: UNKNOWN`. Every rejection carries the rows and fresh anchors needed to retry, so recovery costs a round trip instead of a re-read.
- Per-line terminators copied from the file (CRLF stays CRLF, LF stays LF, mixed stays mixed), BOM preserved, atomic writes through a temp file, `fsync` and `rename`.
- `help: true` returns the full manual on demand, so long explanations cost nothing until asked for.
