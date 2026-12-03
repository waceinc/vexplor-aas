/**
 * Outside validators in CI — the official aas-test-engines and the basyx-python-sdk loader judge what this tool writes.
 *
 *     node scripts/external-validators.mjs [--python out/venv/bin/python]
 *     (install: python3 -m venv out/venv && out/venv/bin/pip install -r scripts/external-validators.requirements.txt)
 *
 * For every test AASX: read it, apply the AASd-120 fix (the one fix KOSMO files need before a V3.0 standard check),
 * write it as V3.0 the way "Download AASX" does, then
 *   1. aas-test-engines must report no error          (scripts/aas-test-engines.py)
 *   2. basyx must load every submodel and every element our model holds (scripts/basyx-check.py --expect-elements)
 *
 * Important: a validator that never fails proves nothing. Each run first feeds both validators a file written
 *    **without** the AASd-120 fix and requires them to fail it — aas-test-engines with an error, basyx with the silent
 *    loss of list children (measured 2026-08-24: 164 elements held, 99 read). If either stops failing that file,
 *    this check fails: the validator or our call to it broke.
 * aas-test-engines 1.0.3 judges V3.0 only, so V3.1 / V3.2 output stays with the JSON-schema tests in vitest.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { readAasx, writeAasxWithReport } from '../packages/aasx/dist/index.js';
import { lintAndFix } from '../packages/linter/dist/index.js';

const args = process.argv.slice(2);
const at = args.indexOf('--python');
const python = at >= 0 ? args[at + 1] : 'out/venv/bin/python';
const FIXTURES = 'tests/fixtures';
// The file both validators must fail — it has SubmodelElementList children with an idShort (AASd-120)
const NEGATIVE = '01-roll-forming-machine.aasx';

/** Elements under submodels, counted the way basyx-check.py counts them (lists and collections recursed) */
function countElements(elements) {
  let total = 0;
  for (const element of elements ?? []) {
    total += 1;
    if ((element.modelType === 'SubmodelElementList' || element.modelType === 'SubmodelElementCollection') && Array.isArray(element.value)) {
      total += countElements(element.value);
    }
  }
  return total;
}

function writeV30(pkg, environment, path) {
  const result = writeAasxWithReport({ ...pkg, environment }, { version: '3.0' });
  if (!result.report.lossless) throw new Error(`${basename(path)}: writing V3.0 lost fields — ${JSON.stringify(result.report.entries).slice(0, 200)}`);
  writeFileSync(path, result.data);
}

/** Runs a validator script; returns its exit code and output instead of throwing */
function run(script, ...rest) {
  try {
    return { code: 0, out: execFileSync(python, ['-I', `scripts/${script}`, ...rest], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (error) {
    if (error.code === 'ENOENT') {
      console.error(`[FAIL] ${python} not found — install the validators: python3 -m venv out/venv && out/venv/bin/pip install -r scripts/external-validators.requirements.txt`);
      process.exit(1);
    }
    return { code: error.status ?? 1, out: `${error.stdout ?? ''}${error.stderr ?? ''}` };
  }
}

const dir = mkdtempSync(join(tmpdir(), 'aas-validators-'));
let failures = 0;
const fail = (message, out) => {
  failures += 1;
  console.error(`[FAIL] ${message}`);
  if (out) console.error(out.split('\n').filter((line) => !line.includes('[warning]')).slice(0, 12).join('\n'));
};

try {
  const files = readdirSync(FIXTURES).filter((name) => name.endsWith('.aasx')).sort();
  if (files.length === 0) throw new Error(`no .aasx in ${FIXTURES} — nothing would be checked`);

  // ── Negative control: unfixed file must fail both ──────────────────────────
  {
    const pkg = readAasx(new Uint8Array(readFileSync(join(FIXTURES, NEGATIVE))));
    const held = (pkg.environment.submodels ?? []).reduce((sum, sm) => sum + countElements(sm.submodelElements), 0);
    const path = join(dir, `unfixed-${NEGATIVE}`);
    writeV30(pkg, pkg.environment, path);
    const engines = run('aas-test-engines.py', path);
    if (engines.code === 0) fail(`aas-test-engines passed ${NEGATIVE} without the AASd-120 fix — it should report AASd-120`, engines.out);
    const basyx = run('basyx-check.py', path, '--expect-elements', String(held));
    if (basyx.code === 0) fail(`basyx-check did not notice the silent loss in unfixed ${NEGATIVE} (${held} elements held)`, basyx.out);
    if (engines.code !== 0 && basyx.code !== 0) console.log(`[OK] negative control — both validators fail unfixed ${NEGATIVE}`);
  }

  // ── Every fixture, fixed and written as V3.0, must pass both ───────────────
  for (const name of files) {
    const pkg = readAasx(new Uint8Array(readFileSync(join(FIXTURES, name))));
    const fixed = lintAndFix(pkg.environment, { includeWarnings: true, only: ['AASd-120'] }).environment;
    const held = (fixed.submodels ?? []).reduce((sum, sm) => sum + countElements(sm.submodelElements), 0);
    const submodels = (fixed.submodels ?? []).length;
    const path = join(dir, name);
    writeV30(pkg, fixed, path);
    const engines = run('aas-test-engines.py', path);
    if (engines.code !== 0) fail(`aas-test-engines rejects ${name} (V3.0)`, engines.out);
    const basyx = run('basyx-check.py', path, '--expect-submodels', String(submodels), '--expect-elements', String(held));
    if (basyx.code !== 0) fail(`basyx does not load all of ${name} (${submodels} submodels, ${held} elements held)`, basyx.out);
    if (engines.code === 0 && basyx.code === 0) console.log(`[OK] ${name} — aas-test-engines no error · basyx ${submodels} submodels, ${held} elements`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`[FAIL] outside validators: ${failures} problem(s)`);
  process.exit(1);
}
console.log('[PASS] outside validators');
