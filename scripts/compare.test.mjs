import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { queryPinnedImage } from './pinned-query.mjs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const sample = JSON.parse(await readFile(path.join(root, 'data/compare.json')));
const pack = 'dist/portable/latency-censoring.v5';
const pin = JSON.parse(await readFile(path.join(root, 'dist/portable/pack-pin.json')));
const cli = 'node_modules/@knolo/cli/bin/knolo.mjs';

function run(args, input = '', env = process.env) {
  return spawnSync(process.execPath, args, { cwd: root, input, env, encoding: 'utf8', timeout: 30000 });
}

function compare(input, args = [], env) {
  return run(['scripts/compare.mjs', ...args], JSON.stringify(input), env);
}

test('fresh MCP rule receipt can be replayed with only the image', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'test-compare-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'rule.json');
  const input = structuredClone(sample);
  input.arms.A.timeoutMs = input.arms.A.observedMs[3] = 917432151;
  const result = compare(input, ['--receipt', file], { ...process.env, TMPDIR: dir });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await readdir(dir), ['rule.json']);
  const output = JSON.parse(result.stdout);
  assert.equal(output.completionOnly.winner, 'A');
  assert.equal(output.verdict, 'B');
  assert.equal(output.bounds.A.lowerMs, 917432151);
  assert.equal(output.bounds.A.upperMs, null);
  assert.equal(output.bounds.B.upperMs, 165);
  assert.equal(output.bounds.A.rank, 4);
  assert.doesNotMatch(result.stdout, /observedMs|expected/);

  const raw = await readFile(file, 'utf8');
  assert.doesNotMatch(raw, /917432151|observedMs|completed":/);
  const bundle = JSON.parse(raw);
  assert.equal(bundle.redacted.caller, true);
  assert.equal(bundle.receipt.query, 'rule sorted separation deadline');
  assert.equal(bundle.receipt.receiptId, output.ruleEvidence.receiptId);
  assert.ok(bundle.receipt.returned.some(hit => hit.objectId === output.ruleEvidence.objectId));
  for (const action of ['verify', 'cite']) {
    const check = run([cli, 'receipt', action, file, '--pack', pack]);
    assert.equal(check.status, 0, check.stderr);
    const report = JSON.parse(check.stdout);
    if (action === 'verify') {
      assert.equal(report.ok, true);
      assert.equal(report.stateRoot, pin.stateRoot);
      assert.equal(report.byteSha256, pin.sha256);
      assert.equal(report.receiptId, output.ruleEvidence.receiptId);
    } else assert.deepEqual(report, output.ruleEvidence.citation);
  }

  const collision = compare(sample, ['--receipt', file]);
  assert.notEqual(collision.status, 0);
  assert.equal(collision.stdout, '');
  assert.equal(await readFile(file, 'utf8'), raw);
});

test('touching a censored lower bound does not establish a tie or a winner', () => {
  const input = structuredClone(sample);
  delete input.quantile;
  input.arms.B = { timeoutMs: 500, observedMs: [400], completed: [true] };
  const result = compare(input);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.quantile, 0.95);
  assert.equal(output.verdict, 'ambiguous');
  assert.equal(output.bounds.B.upperMs, output.bounds.A.lowerMs);
});

test('invalid data and metadata cannot leak through parse or validation errors', () => {
  for (const input of [
    '{"private-probe":',
    JSON.stringify({ ...sample, expected: 'private-probe' }),
    JSON.stringify({ ...sample, arms: { ...sample.arms, 'private-probe': sample.arms.A } }),
    JSON.stringify({ ...sample, quantile: null }),
    JSON.stringify(sample).replace('"arms":', '"arms":{},"arms":'),
    JSON.stringify(sample).replace('"timeoutMs":', '"timeoutMs":5,"timeoutMs":'),
    JSON.stringify({ ...sample, arms: { ...sample.arms, B: { ...sample.arms.B, timeoutMs: 165 } } }),
    JSON.stringify({ ...sample, arms: { ...sample.arms, A: { ...sample.arms.A, completed: [true] } } }),
  ]) {
    const result = run(['scripts/compare.mjs'], input);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /private-probe|observedMs":|at file:/);
  }
});

test('an incorrect pin or unsupported rule cannot produce a citation', async () => {
  const query = 'rule sorted separation deadline';
  await assert.rejects(queryPinnedImage({
    pin: { ...pin, sha256: '0'.repeat(64) }, query, citedTerms: ['strict bound separation'],
  }));
  await assert.rejects(queryPinnedImage({
    pin, query, citedTerms: ['select the fastest completed request'],
  }), /does not support cited claim/);
});

test('exactly enough completions identify both quantiles at a tie', () => {
  const arm = { timeoutMs: 200, observedMs: [100, 200, 35, 75], completed: [true, false, true, true] };
  const result = compare({ quantile: 0.75, arms: { A: arm, B: arm } });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.bounds.A.rank, 3);
  assert.equal(output.bounds.A.lowerMs, 100);
  assert.equal(output.bounds.A.upperMs, 100);
  assert.equal(output.verdict, 'tie');
});

test('ambiguous output distinguishes a possible tie from a possible reversal', async () => {
  const sample = JSON.parse(await readFile(path.join(root, 'data/ambiguous.json')));
  const result = compare(sample);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.verdict, 'ambiguous');
  assert.deepEqual(output.possibleOutcomes, [
    { winner: 'B', quantileMs: { A: 401, B: 400 } },
    { winner: 'tie', quantileMs: { A: 400, B: 400 } },
  ]);
  sample.arms.B.completed[3] = false;
  sample.arms.B.observedMs[3] = 500;
  const both = compare(sample);
  assert.equal(both.status, 0, both.stderr);
  assert.deepEqual(JSON.parse(both.stdout).possibleOutcomes, [
    { winner: 'A', quantileMs: { A: 400, B: 500 } },
    { winner: 'B', quantileMs: { A: 501, B: 500 } },
    { winner: 'tie', quantileMs: { A: 500, B: 500 } },
  ]);
});

test('rounding cannot silently move the rank or turn a fraction into an integer', () => {
  const text = JSON.stringify(sample);
  for (const input of [
    text.replace('0.95', '0.75000000000000001'),
    text.replace('0.95', '1.00000000000000001'),
    text.replace('90', '90.000000000000001'),
    text.replace('90', '1e-400'),
    text.replace('400', '399.99999999999999999'),
  ]) {
    const result = run(['scripts/compare.mjs'], input);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^Invalid comparison/);
  }
  const valid = run(['scripts/compare.mjs'], text.replace('0.95', '750.000e-3').replace('90', '9e1'));
  assert.equal(valid.status, 0, valid.stderr);
  const result = JSON.parse(valid.stdout);
  assert.equal(result.verdict, 'A');
  assert.equal(result.bounds.A.rank, 3);
  assert.ok(!('possibleOutcomes' in result));
});
