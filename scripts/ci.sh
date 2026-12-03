#!/usr/bin/env bash
# Runs the same steps in the same order as CI — use the same command to check locally.
#   bash scripts/ci.sh
# Important: never run tsc -b and vitest at the same time (they lock the same files and block each other). Hence sequential.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "▶ 1/11 Build (tsc -b)"
npx tsc -b

echo "▶ 2/11 Type check — web app, and the test code of every package"
npm run --silent typecheck --workspace @aas/web
# Important: vitest does not type-check. A test that reads a property that does not exist compares
# undefined with undefined and always passes (two such tests were found on 2026-10-14).
npx tsc -p tsconfig.tests.json

echo "▶ 3/11 UI build (vite) — does the shipped bundle actually build?"
# Important: a type check alone cannot see bundle-stage failures (asset paths, dynamic import, CSS processing)
npm run --silent build --workspace @aas/web > /dev/null

echo "▶ 4/11 Tests (vitest)"
npx vitest run

echo "▶ 5/11 IDTA Part 2 spec cross-check"
node scripts/part2-coverage.mjs

# ── The four checks below turn "things people had to remember" into automated checks ──────────────

echo "▶ 6/11 Do the rule documents match the code?"
node scripts/make-rule-list.mjs --check

echo "▶ 7/11 Dependency licenses — no copyleft at runtime?"
node scripts/make-third-party-notices.mjs --check

echo "▶ 8/11 No real company or product names in test files?"
# Important: do not skip when Python is missing — skipping makes us believe "it was checked"
if command -v python3 >/dev/null 2>&1 && python3 -c "" >/dev/null 2>&1; then
  python3 scripts/scan-fixture-names.py tests/fixtures >/dev/null
elif command -v python >/dev/null 2>&1; then
  python scripts/scan-fixture-names.py tests/fixtures >/dev/null
else
  echo "[FAIL] python not found — cannot check the test files." >&2
  exit 1
fi

echo "▶ 9/11 Do UI and server text go through the translator and exist in the English dictionary?"
# Important: if new Korean text is added to the UI without a dictionary entry, that spot alone stays Korean in the English UI
node scripts/i18n-scan.mjs --check
# Important: server-generated text (findings, reports, bundles, errors) follows the same contract — so no spot stays Korean in the English UI
node scripts/i18n-server-scan.mjs --check

echo "▶ 10/11 Does UI spacing use only tokens and the standard scale?"
# Important: hard-coded spacing numbers make padding differ per cell (measured 2026-10-14: 6 · 13 · 14px, 1px in the settings window)
node scripts/spacing-scan.mjs --check

echo "▶ 11/11 Outside validators — do aas-test-engines and basyx accept what we write?"
# Important: our linter is not the judge of the standard. The official aas-test-engines and the basyx loader are, and
#    they ran by hand only — so a regression in the writer could ship unnoticed. The step also proves both still fail
#    a known-bad file (a validator that never fails proves nothing). Do not skip when Python is missing.
VALIDATOR_PY="${AAS_VALIDATOR_PYTHON:-out/venv/bin/python}"
if [ ! -x "$VALIDATOR_PY" ]; then
  if [ -n "${AAS_VALIDATOR_PYTHON:-}" ]; then
    echo "[FAIL] AAS_VALIDATOR_PYTHON=$AAS_VALIDATOR_PYTHON is not an executable." >&2
    exit 1
  fi
  echo "   creating out/venv with the pinned validators (scripts/external-validators.requirements.txt)"
  python3 -m venv out/venv
  out/venv/bin/pip install --quiet --disable-pip-version-check -r scripts/external-validators.requirements.txt
fi
node scripts/external-validators.mjs --python "$VALIDATOR_PY"

echo "[PASS] CI passed"
