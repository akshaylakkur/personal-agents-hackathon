#!/bin/bash
# The stage demo, as the PhD test persona, signed in to LinkedIn. Never submits or sends anything.
#   bash scripts/demo.sh [iterations=2]
cd "$(dirname "$0")/.." || exit 1
unset LIVE_SUBMIT
cp .data/db.json .data/db.real-backup.json
trap 'cp .data/db.json .data/db.phd-test.json; cp .data/db.real-backup.json .data/db.json; echo "real state restored"' EXIT
export PROFILE_DIR=PersonalInfo/test-phd OUTREACH=0 DEMO_FRESH=1
npx tsx --env-file=.env scripts/demo.ts "${1:-2}"
