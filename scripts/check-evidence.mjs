#!/usr/bin/env node
// Check a submitted or freshly replayed query against the original image and fixtures.
// The receipt covers the query. The local checks below also cover the companion files.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mountKnowledgeImageV5, verifyKnowledgeImageV5 } from '@knolo/core';
import { analyzeCase, analyzeFixture, checkExpected, formatSummary } from './latency-tool.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = join(root, 'node_modules/@knolo/cli/bin/knolo.mjs');
const imagePath = 'dist/portable/latency-censoring.v5';
const bundlePath = 'out/receipt-bundle.json';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const byteSha256 = 'fe168b351a65024b6c467b2758c14f3cce1c28333d206adb6dbe08d2f96b5d95';
const stateRoot = 'sha256-f85364ee573cef1c81621999843d73e7faa5eb30181f18b99aed9050aec329d5';

function checkDecisions(json) {
  const cases = json('data/cases.json');
  const control = json('data/negative-control.json');
  // The raw samples live outside the image. Even an edit that preserves every
  // statistic must be detected. Hash parsed JSON to tolerate whitespace changes.
  assert.equal(sha256(JSON.stringify(cases)), '9158461fb3b14e46895dcec57e25c64b9b3507b766733e0cfca197e496c2a25f', 'data/cases.json changed');
  assert.equal(sha256(JSON.stringify(control)), '5a5fc29d91d743aecaac3a9085d25fc50a1a1b0a84f224d366fffa6d8ab0b1d7', 'data/negative-control.json changed');
  const results = analyzeFixture(cases).map(checkExpected);
  const result = checkExpected(analyzeCase(control));
  assert.ok(results.every(row => row.pass) && result.pass, 'fixture expectation failed');
  assert.deepEqual(json('out/decision-results.json'), {
    schema: 'latency-censoring-results-1', fixture: 'data/cases.json', results, summary: formatSummary(results),
  }, 'decision-results.json differs from recomputation');
  assert.deepEqual(json('out/negative-control.json'), {
    schema: 'latency-censoring-negative-control-result-1', fixture: 'data/negative-control.json', result,
  }, 'negative-control.json differs from recomputation');

  // Check the published numbers as well as the evaluator's verdict labels.
  const flip = results.find(row => row.id === 'positive_tail_flip');
  const { A, B } = flip.bounds;
  assert.deepEqual([flip.quantile, flip.naive.A, flip.naive.B, flip.robust.verdict], [0.95, 210, 250, 'B']);
  assert.deepEqual([A.n, A.completed, A.rank, A.lowerMs, A.upperMs], [20, 18, 19, 400, null]);
  assert.deepEqual([B.n, B.completed, B.rank, B.lowerMs, B.upperMs], [20, 20, 19, 250, 250]);
  const tie = results.find(row => row.id === 'tie_with_one_timeout');
  for (const arm of Object.values(tie.bounds)) {
    assert.deepEqual([arm.n, arm.completed, arm.rank, arm.lowerMs, arm.upperMs], [20, 19, 19, 280, 280]);
  }
  return flip;
}

// The image contains seven chunks. Reconstruct each from the source and
// line range embedded in the pinned image, including the separate case index.
function checkSources(objects, bytes) {
  assert.equal(objects.length, 7, 'unexpected image chunk count');
  for (const path of ['knowledge/latency-censoring-guide.md', 'knowledge/cases.txt']) {
    const lines = bytes(path).toString('utf8').split(/\r?\n/);
    const covered = new Set();
    for (const object of objects.filter(item => item.meta.path === path)) {
      const { locator } = object.meta;
      const [, start, end] = /^lines (\d+)-(\d+)$/.exec(locator);
      for (let n = Number(start); n <= Number(end); n++) {
        assert.ok(n > 0 && n <= lines.length && !covered.has(n), 'invalid source range');
        covered.add(n);
      }
      const passage = lines.slice(Number(start) - 1, Number(end)).join('\n').trim();
      const expected = `source: ${path}\nlocator: ${locator}\n\n${passage}`;
      assert.equal(Buffer.from(object.bytes).toString('utf8'), expected, `${path} differs at ${locator}`);
    }
    assert.equal(covered.size, lines.length, path + ' line count');
  }
}

export function checkEvidence(dir = root) {
  const bytes = file => readFileSync(join(dir, file));
  const json = file => JSON.parse(bytes(file).toString('utf8'));
  const flip = checkDecisions(json);
  const image = bytes(imagePath);
  assert.equal(sha256(image), byteSha256, 'image differs from submitted SHA-256');
  assert.ok(verifyKnowledgeImageV5(image).valid, 'invalid V5 image');
  const mounted = mountKnowledgeImageV5(image);
  assert.equal(mounted.stateRoot, stateRoot, 'unexpected image stateRoot');
  checkSources(mounted.objects, bytes);
  const packPin = 'dist/portable/pack-pin.json';
  const pin = json(packPin);
  const pack = json('out/pack-verify.json');
  const digest = [byteSha256, stateRoot, mounted.commitDigest, image.length, true];
  assert.deepEqual([pin.sha256, pin.stateRoot, pin.commitDigest, pin.bytes, pin.verified], digest, 'pack-pin.json');
  assert.equal('dist/portable/' + pin.image, imagePath);
  assert.deepEqual([pack.sha256, pack.stateRoot, pack.commitDigest, pack.bytes, pack.valid], digest, 'pack-verify.json');
  assert.equal(pack.image, imagePath);

  const { receipt, policy } = json(bundlePath);
  const { receiptId, imageId, query, queryResult, returned } = receipt;
  assert.deepEqual(policy, json('dist/portable/policy.json'), 'policy differs from receipt');
  const files = {
    image: imagePath, packPin, receiptBundle: bundlePath, receiptId,
    retrieval: 'out/mcp-retrieval.json', citedClaim: 'out/cited-claim.json',
    receiptVerify: 'out/receipt-verify.json', citedAnswer: 'out/verified-answer.json',
  };
  const manifest = json('out/demo-manifest.json');
  for (const [key, value] of Object.entries(files)) assert.equal(manifest[key], value, 'demo-manifest.json ' + key);
  assert.equal(pack.receiptId, receiptId, 'pack receiptId');
  assert.equal(query, 'positive fixture selected');
  assert.equal(imageId, 'latency-censoring');
  assert.equal(returned.length, 1, 'expected one returned excerpt');
  const [{ objectId, start, end }] = returned;
  const kind = 'chunk';
  assert.deepEqual(queryResult.hits, [{ objectId, kind }], 'receipt hit');
  assert.deepEqual(receipt.authorization.allowedHits, queryResult.hits, 'authorized hit');

  const object = mounted.objects.find(item => item.id === objectId && item.kind === kind);
  assert.ok(object, 'receipt object missing from image');
  assert.deepEqual([start, end], [0, object.bytes.length], 'expected the complete decision rule');
  const content = Buffer.from(object.bytes.subarray(start, end)).toString('utf8');
  assert.equal(object.meta.path, 'knowledge/latency-censoring-guide.md');
  assert.equal(object.meta.locator, 'lines 36-47');
  const a = flip.bounds.A.lowerMs;
  const b = flip.bounds.B.lowerMs;
  assert.ok(content.includes(`B is selected by the censor-aware bound`) &&
    content.includes(`q95(A) >= ${a}ms`) && content.includes(`q95(B) = ${b}ms`), 'missing decision evidence');

  const mcp = json(files.retrieval);
  const { planRoot, resultRoot } = queryResult;
  const link = { imageId, receiptId, stateRoot, planRoot, resultRoot, match: receipt.match };
  assert.deepEqual([mcp.receiptId, mcp.query], [receiptId, query], 'MCP query');
  assert.deepEqual(mcp.status.mounts, [{ imageId, stateRoot, source: 'local', status: 'ready' }], 'MCP mount');
  assert.deepEqual(mcp.search.receipts, [link], 'MCP receipt');
  assert.deepEqual(mcp.search.hits, [{ ...link, objectId, kind, start, end, excerpt: content }], 'MCP search');
  assert.deepEqual(mcp.get, { imageId, objectId, kind, content, start, end, stateRoot }, 'MCP get');
  assert.deepEqual(mcp.verify.results, [{
    imageId, byteSha256, stateRoot, commitDigest: mounted.commitDigest, valid: true,
  }], 'MCP verification');
  const cited = json(files.citedClaim);
  assert.deepEqual(cited.evidence, { imageId, objectId, stateRoot, receiptId, content }, 'cited excerpt');
  assert.equal(cited.claim, `For the positive synthetic fixture, A wins on completion-only q95, but the censor-aware bound selects B because A has q95 >= ${a}ms while B q95 = ${b}ms.`, 'cited claim');

  // Run both official CLI commands on disk. A fresh query may have a new ID,
  // timestamp and bundle digest. Its outputs must all describe that same run.
  const run = action => JSON.parse(execFileSync(process.execPath, [
    cli, 'receipt', action, bundlePath, '--pack', imagePath,
  ], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  const verified = run('verify');
  assert.deepEqual(verified, json(files.receiptVerify), 'receipt verify output');
  assert.deepEqual([verified.ok, verified.receiptId, verified.byteSha256, verified.stateRoot,
    verified.redactedCaller, verified.decision, verified.integrity, verified.principal],
    [true, receiptId, byteSha256, stateRoot, true, 'allow', 'record-and-replay', 'box:reader']);
  const answer = run('cite');
  assert.deepEqual(answer, json(files.citedAnswer), 'receipt cite output');
  assert.deepEqual(answer.pack, { byteSha256, stateRoot });
  assert.equal(answer.bundleSha256, 'sha256-' + sha256(bytes(bundlePath)));
  return { ok: true, receiptId, objectId, query, naiveMs: [flip.naive.A, flip.naive.B],
    lowerBoundAMs: a, exactBMs: b, winner: flip.robust.verdict };
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  console.log(JSON.stringify(checkEvidence(), null, 2));
}
