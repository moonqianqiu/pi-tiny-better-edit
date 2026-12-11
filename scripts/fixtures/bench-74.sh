#!/usr/bin/env bash
# Roll up the per-file exports of group_4 into one table.
set -euo pipefail

BASE="$HOME/group_4/z"
OUT="$BASE/out"
LOG="$BASE/run.log"

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

retry() {
  local tries=0
  until "$@"; do
    tries=$((tries + 1))
    [ "$tries" -ge 3 ] && die "gave up after $tries tries: $*"
    sleep "$tries"
  done
}

TARGET="${1:-all}"
case "$TARGET" in
  all|exports|table) ;;
  *) die "unknown target: $TARGET" ;;
esac

mkdir -p "$OUT"
: > "$LOG"

for f in "$BASE"/*.txt; do
  [ -e "$f" ] || continue
  name="$(basename "$f" .txt)"
  echo "== $name" >> "$LOG"

  # one json per input file, overwritten on every run
  retry curl -sS "https://example.invalid/api/$name" -o "$OUT/$name.json"

  if ! jq -e '.items | length > 0' "$OUT/$name.json" >/dev/null; then
    echo "no items in $name" >> "$LOG"
    continue
  fi

  jq -r '.items[] | [.id, .name] | @tsv' "$OUT/$name.json" \
    | while IFS=$'\t' read -r id label; do
        printf '%s\t%s\n' "$id" "$label" >> "$OUT/$name.tsv"
      done

  rows="$(wc -l < "$OUT/$name.tsv")"
  echo "$name: $rows rows" >> "$LOG"
done

# second pass: dedupe by id, newest label wins
: > "$OUT/all.tsv"
for tsv in "$OUT"/*.tsv; do
  [ -e "$tsv" ] || continue
  case "$tsv" in
    */all.tsv) continue ;;
  esac
  cat "$tsv" >> "$OUT/all.tsv"
done

awk -F'\t' '!seen[$1]++' "$OUT/all.tsv" > "$OUT/unique.tsv"

total="$(wc -l < "$OUT/unique.tsv")"
echo "unique: $total" >> "$LOG"

# keep the log small: the last 200 lines are the ones anyone reads
if [ "$(wc -l < "$LOG")" -gt 200 ]; then
  tail -n 200 "$LOG" > "$LOG.tmp"
  mv "$LOG.tmp" "$LOG"
fi
printf 'done: %s rows\n' "$total"
