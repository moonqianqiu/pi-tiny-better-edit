/**
 * The manual. Never in the system prompt; only returned when the model asks
 * with `help: true`.
 */
export function renderHelp(): string {
	return `# pi-tiny-better-edit

## read

    read({ path, offset?, limit?, anchors?, help? })

Returns \`<path> · <n> lines\` then one row per line:

    a1b│function total(items) {

- The first 3 characters are the anchor. They are file-scoped and session-scoped.
- No line numbers: an anchor is the address, so nothing rots when lines shift.
- \`offset\`: a JSON number is a 1-based line, and so is a string holding only a number (\`"2"\`, \`"2.0"\`) unless that 3-character string is a live anchor of this file or an anchor of another file; prefer a plain number, and leave strings for anchors. Any other string is a 3-character anchor. A full row is accepted; a leading \`+ \` from a diff is ignored; the text before \`│\` must be exactly 3 characters.
- Default cap: 2000 lines or 50KB, whichever comes first, with a continuation hint.
- A single line over 50KB is shown as a placeholder that keeps its anchor, so it can still be replaced.
- Empty files return one row with an empty body; edit that anchor to write content.
- \`anchors: false\` returns plain lines with no tags, about a third fewer tokens. Those rows cannot be edited: read the lines you want again without the flag, then edit those.
- Images come back as attachments. Binary files (NUL byte), directories, and UTF-16/32 are refused.
- \`help: true\` returns this text.

## edit

    edit({ path, edits: [{ from, to?, text?, at? }], undo?, help? })

- \`from\`/\`to\` are inclusive anchors. \`to\` defaults to \`from\` (one line).
- A range is one object: if a line *between* \`from\` and \`to\` was inserted, deleted or rewritten since you read it, the whole edit is refused (\`E_STALE\`) with that window. Both endpoints still matching is not enough.
- A range must also be served end to end: reading 1–100 and then 201–300 does not make 101–200 editable. A range over that gap is refused with the window to read first. An \`at\` insertion only needs the two ends: nothing of the range is rewritten.
- \`text\` is file content, lines joined by \`\\n\`: send what follows \`│\`, never the anchor with it. Empty (or omitted) \`text\` deletes the range; an omitted one is called out in the result so you can \`undo\` it.
- \`at: "before" | "after"\` inserts next to the range instead of replacing it; the new lines copy the anchor line's ending.
- Every edit is resolved against the state you read. All of them apply, or none.
- Overlapping ranges are refused before anything is written.
- A cross-process lock covers read through write; a second writer waits up to 3s, then \`E_IO\`.
- Success returns a diff: \`-\` rows are dead anchors, \`+\` and context rows are live.

    edited src/cart.ts (-1 +1)
    - k9b│  let sum = 0;
    + w4k│  let sum = items.reduce((a, b) => a + b.price, 0);
      d2x│}

## Anchors

    anchor = 3 lowercase base32 chars = H(file, salt, occurrence index, line content)

- Lowercase \`0-9 a-z\` minus \`i l o u\`; case is ignored on input.
- Identical lines get different anchors, so every \`}\` is addressable.
- An unchanged line keeps its anchor when unrelated lines move; the edit rebases silently. If a duplicate group changes size, the whole group retires rather than letting an old tag slide onto another copy; if its size stays but a member was replaced, the group must still match row-for-row or it retires.
- A changed line fails closed: the error carries the current row and a fresh anchor.
- Anchors are scoped to one session and one file: the same line in two files gets different anchors, so one file's anchor is refused on another (\`E_FOREIGN\`). A restart means reading again.

## Outcomes

| what happened | what you get |
| --- | --- |
| applied | diff with fresh anchors, no re-read needed |
| line moved, content unchanged | applied, no message |
| line changed on disk, inside the edited range, or in a part of the range you were never served | \`E_STALE\` + current rows |
| anchor never served | \`E_UNKNOWN\` |
| anchor belongs to another file | \`E_FOREIGN\` |
| identical lines now ambiguous | \`E_AMBIG\` + candidates |
| ranges overlap | \`E_OVERLAP\`, nothing written |
| content identical | \`E_NOOP\`; three in a row become \`E_LOOP\` (a fresh read starts the count again) |
| write failed | \`E_IO\` + \`publication: UNKNOWN\`: read before retrying |
| neither UTF-8 nor GBK, or UTF-16/32 | \`E_ENCODING\`, nothing written |
| character GBK cannot hold | \`E_ENCODING\` naming it, nothing written |

\`UNKNOWN\` means the write may or may not have landed.

## Bytes

- Line endings are per line and copied from the file: CRLF stays CRLF, LF stays LF, mixed stays mixed.
  A 1:1 replacement gives every line back its own ending; an inserted line copies the ending of the line it sits beside.
  Inserting after the last line preserves whether it was terminated; deleting the last line removes that line and its terminator.
- BOM is stripped for display and preserved on write; only the single leading UTF-8 BOM is framing, a second \`U+FEFF\` right after it is first-line content.
- GBK files that survive a byte-for-byte round trip are read as Chinese and written back as GBK; the read header says \`· GBK, no emoji\`.
  A GBK file that does not round-trip, or a UTF-8 BOM over a GBK body, is shown with \`not UTF-8\` / \`BOM · not UTF-8\` and edit refuses with the reason.
  A character GBK has no bytes for (emoji, most scripts beyond Chinese/ASCII) is refused,
  never re-encoded: the file's encoding is a fact about the file, not a parameter.
- Bytes that are neither UTF-8 nor GBK can be read but not edited.
- \`text\` must be valid text: a lone UTF-16 surrogate (half of a pair) has no bytes in any encoding, so it is refused rather than written as U+FFFD.
- \`text\` is forgiving: a stray trailing CR is dropped, and one trailing newline is ignored.

## Indentation

A 1:1 replacement whose leading whitespace differs from the line it replaces gets a note after the diff:

    ! indentation changed on line 12: "    " → ""

The bytes written are exactly the ones sent; nothing is corrected. Ranges that change the line count are reshapes, and are not compared.

## undo

    edit({ path, undo: true })

Reverts this session's most recent edit of that file. Refused if the file changed since.
`;
}
