import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkEvidence } from './check-evidence.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('the current receipt, image, citation and recomputation agree', () => {
  const report = checkEvidence();
  assert.deepEqual(report.naiveMs, [210, 250]);
  assert.deepEqual([report.lowerBoundAMs, report.exactBMs, report.winner], [400, 250, 'B']);
});

// Each mutation uses a disposable copy. Require the intended check to fail,
// so a missing dependency or invalid test setup cannot pass a negative test.
function rejectsChange(name, file, edit, expected) {
  test(name, t => {
    const dir = mkdtempSync(join(tmpdir(), 'check-evidence-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const folder of ['dist/portable', 'knowledge', 'data', 'out']) {
      cpSync(join(root, folder), join(dir, folder), { recursive: true });
    }
    const path = join(dir, file);
    const original = readFileSync(path);
    if (file.endsWith('.json')) {
      const value = JSON.parse(original);
      edit(value);
      writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
    } else {
      writeFileSync(path, edit(original));
    }
    assert.throws(() => checkEvidence(dir), expected);
  });
}

rejectsChange('input change preserving the mean and p95', 'data/cases.json', data => {
  data.cases[0].arms.A.observedMs.splice(0, 2, 81, 89);
}, /data\/cases.json changed/);
rejectsChange('negative control inputs changed', 'data/negative-control.json', data => {
  data.arms.B.observedMs[0] += 1;
}, /negative-control.json changed/);
rejectsChange('wrong numeric bound with unchanged verdict', 'out/decision-results.json', data => {
  data.results[0].bounds.A.lowerMs = 399;
}, /decision-results.json differs/);
rejectsChange('stale tie', 'out/decision-results.json', data => {
  data.results.find(row => row.id === 'tie_with_one_timeout').bounds.B.upperMs = 281;
}, /decision-results.json differs/);
rejectsChange('wrong recommendation in negative control', 'out/negative-control.json', data => {
  data.result.robust.recommendation = 'select-A';
}, /negative-control.json differs/);
rejectsChange('changed image bytes', 'dist/portable/latency-censoring.v5', bytes => {
  bytes[135] ^= 1;
  return bytes;
}, /image differs/);
rejectsChange('changed guide passage', 'knowledge/latency-censoring-guide.md',
  bytes => bytes.toString().replace('q95(B) = 250ms', 'q95(B) = 251ms'), /guide.md differs/);
rejectsChange('changed case index', 'knowledge/cases.txt',
  bytes => bytes.toString().replace('210ms', '211ms'), /cases.txt differs/);
rejectsChange('receipt omits the last byte', 'out/receipt-bundle.json', data => {
  data.receipt.returned[0].end -= 1;
}, /complete decision rule/);
rejectsChange('search points to another object', 'out/mcp-retrieval.json', data => {
  data.search.hits[0].objectId = 'wrong-object';
}, /MCP search/);
rejectsChange('changed fetched text', 'out/mcp-retrieval.json', data => {
  data.get.content = data.get.content.replace('250ms', '251ms');
}, /MCP get/);
rejectsChange('excerpt changed while receipt remains valid', 'out/cited-claim.json', data => {
  data.evidence.content = data.evidence.content.replace('400ms', '390ms');
}, /cited excerpt/);
rejectsChange('citation points to another receipt', 'out/cited-claim.json', data => {
  data.evidence.receiptId = 'wrong-receipt';
}, /cited excerpt/);
rejectsChange('claim contradicts the quoted rule', 'out/cited-claim.json', data => {
  data.claim = data.claim.replace('selects B', 'selects A');
}, /cited claim/);
rejectsChange('saved verification differs from the CLI', 'out/receipt-verify.json', data => {
  data.decision = 'deny';
}, /receipt verify output/);
rejectsChange('saved citation differs from the CLI', 'out/verified-answer.json', data => {
  data.bundleSha256 = 'wrong-digest';
}, /receipt cite output/);
