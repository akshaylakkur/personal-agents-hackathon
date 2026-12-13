#!/bin/bash
# The live demo, signed in to LinkedIn. Never submits or sends an application.
#   bash scripts/demo.sh [iterations=2]
# The start screen runs this with the uploaded profile (DEMO_PROFILE_DIR); by hand it uses the PhD test persona.
cd "$(dirname "$0")/.." || exit 1
DB=.data/db.json; BACKUP=.data/db.real-backup.json; LOCK=.data/demo.lock
if [ -f "$LOCK" ]; then
  if kill -0 "$(cat "$LOCK")" 2>/dev/null; then echo "A run is already going."; exit 1; fi
  cp "$BACKUP" "$DB" # the last run died before putting the real state back
fi
echo $$ > "$LOCK"
cp "$DB" "$BACKUP"
trap 'cp "$DB" .data/db.phd-test.json; cp "$BACKUP" "$DB"; rm -f "$LOCK"; echo "real state restored"' EXIT
trap 'exit 1' TERM INT
export LIVE_SUBMIT=0 SEARCH_BUDGET_MS="${SEARCH_BUDGET_MS:-52000}" OUTREACH=0 DEMO_FRESH=1 PROFILE_DIR="${DEMO_PROFILE_DIR:-PersonalInfo/test-phd}"
# Together AI's research internship, on a plain Greenhouse form. Set DEMO_POSTING= to apply to whatever the search finds.
export DEMO_POSTING="${DEMO_POSTING-4468014291}"
npx tsx --env-file=.env scripts/demo.ts "${1:-2}"
