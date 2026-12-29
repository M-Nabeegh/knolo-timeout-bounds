#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { access, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { queryPinnedImage } from './pinned-query.mjs';
import { buildPortablePack } from './build-pack.mjs';
import { analyzeCase, analyzeFixture, checkExpected, readFixture, formatSummary } from './latency-tool.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const portableDir = path.join(ROOT, 'dist', 'portable');
const imagePath = path.join(portableDir, 'latency-censoring.v5');
const policyPath = path.join(portableDir, 'policy.json');
const outDir = path.join(ROOT, 'out');

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function verifyExistingPack(pin) {
  const bytes = await readFile(imagePath);
  const core = await import('@knolo/core');
  const verification = core.verifyKnowledgeImageV5(bytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const image = core.mountKnowledgeImageV5(bytes);
  if (!verification.valid || sha256 !== pin.sha256 || image.stateRoot !== pin.stateRoot) {
    throw new Error('existing portable image does not match pack-pin.json; pass --rebuild to replace it');
  }
  const bundlePath = path.join(outDir, 'receipt-bundle.json');
  if (!await exists(bundlePath)) throw new Error('existing demo manifest has no receipt bundle; pass --rebuild to replace evidence');
  const bundle = JSON.parse(await readFile(bundlePath, 'utf8'));
  const receiptReport = core.verifyKnoloReceiptBundleV1(bundle, bytes);
  if (!receiptReport?.ok) throw new Error('existing receipt bundle failed local verification; pass --rebuild to replace evidence');
}

const forceRebuild = process.argv.includes('--rebuild');
const packFiles = [imagePath, path.join(portableDir, 'policy.json'), path.join(portableDir, 'pack-pin.json')];
const packReady = (await Promise.all(packFiles.map((file) => exists(file)))).every(Boolean);
if (packReady && !forceRebuild && await exists(path.join(outDir, 'demo-manifest.json'))) {
  const existingPin = JSON.parse(await readFile(path.join(portableDir, 'pack-pin.json'), 'utf8'));
  await verifyExistingPack(existingPin);
  console.log(JSON.stringify({ ok: true, reused: true, image: 'dist/portable/latency-censoring.v5', stateRoot: existingPin.stateRoot, sha256: existingPin.sha256 }, null, 2));
  process.exit(0);
}
const anyPackFile = (await Promise.all(packFiles.map((file) => exists(file)))).some(Boolean);
if (!packReady && anyPackFile && !forceRebuild) {
  throw new Error('portable pack is incomplete; pass --rebuild to replace it');
}
if (!forceRebuild && await exists(outDir) && (await readdir(outDir)).length) {
  throw new Error('Refusing to replace nonempty out/. Move it aside before replaying the demo.');
}

async function prepareEvidence(pin, staged) {
  async function writeJson(file, value) {
    await writeFile(path.join(staged, file), `${JSON.stringify(value, null, 2)}\n`);
  }

  const fixture = await readFixture('data/cases.json');
  const decisionResults = analyzeFixture(fixture).map(checkExpected);
  const negativeFixture = await readFixture('data/negative-control.json');
  const negativeResult = checkExpected(analyzeCase(negativeFixture));
  if (decisionResults.some((result) => !result.pass) || !negativeResult.pass) {
    throw new Error(JSON.stringify({ decisionResults, negativeResult }));
  }
  await writeJson('decision-results.json', {
    schema: 'latency-censoring-results-1',
    fixture: 'data/cases.json',
    results: decisionResults,
    summary: formatSummary(decisionResults),
  });
  await writeJson('negative-control.json', {
    schema: 'latency-censoring-negative-control-result-1',
    fixture: 'data/negative-control.json',
    result: negativeResult,
  });

  const { retrieval, bundle, verified, citation } = await queryPinnedImage({
    pin,
    query: 'positive fixture selected',
    citedTerms: ['B is selected by the censor-aware bound', 'q95(A) >= 400ms', 'q95(B) = 250ms'],
  });
  await writeJson('mcp-retrieval.json', retrieval);
  await writeJson('cited-claim.json', {
    schema: 'latency-censoring-cited-claim-1',
    claim: 'For the positive synthetic fixture, A wins on completion-only q95, but the censor-aware bound selects B because A has q95 >= 400ms while B q95 = 250ms.',
    evidence: {
      imageId: retrieval.get.imageId,
      objectId: retrieval.get.objectId,
      stateRoot: retrieval.get.stateRoot,
      receiptId: retrieval.receiptId,
      content: retrieval.get.content,
    },
    integrity: 'The evidence object, image bytes, stateRoot, and receipt are locally verified; this does not establish a real-world performance claim.',
  });
  await writeFile(path.join(staged, 'receipt-bundle.json'), bundle);
  await writeJson('receipt-verify.json', verified);
  await writeJson('verified-answer.json', citation);
  const imageBytes = await readFile(imagePath);
  const core = await import('@knolo/core');
  const verification = core.verifyKnowledgeImageV5(imageBytes);
  if (!verification.valid || createHash('sha256').update(imageBytes).digest('hex') !== pin.sha256) {
    throw new Error('portable image failed its recorded SHA-256 or V5 verification');
  }
  const image = core.mountKnowledgeImageV5(imageBytes);
  await writeJson('pack-verify.json', {
    schema: 'portable-pack-verification-1',
    valid: verification.valid,
    image: 'dist/portable/latency-censoring.v5',
    bytes: imageBytes.length,
    sha256: createHash('sha256').update(imageBytes).digest('hex'),
    stateRoot: image.stateRoot,
    commitDigest: image.commitDigest,
    receiptId: retrieval.receiptId,
  });
  await writeJson('demo-manifest.json', {
    schema: 'latency-censoring-demo-manifest-1',
    builder: '@knolo/box@0.1.2',
    mcp: '@knolo/mcp@0.2.4 over stdio',
    image: 'dist/portable/latency-censoring.v5',
    packPin: 'dist/portable/pack-pin.json',
    retrieval: 'out/mcp-retrieval.json',
    citedClaim: 'out/cited-claim.json',
    receiptBundle: 'out/receipt-bundle.json',
    receiptVerify: 'out/receipt-verify.json',
    citedAnswer: 'out/verified-answer.json',
    receiptId: retrieval.receiptId,
    proofBoundary: 'All pins and receipts are integrity checks; they do not establish statistical truth.',
    disclosure: 'AI assistance was used; no human review is claimed.',
  });

  return retrieval;
}

// The builder writes directly to dist/portable. Keep its old files alongside
// the staged evidence until every check and replacement has succeeded.
const temp = await mkdtemp(path.join(ROOT, '.demo-'));
const staged = path.join(temp, 'new');
const replacements = [];
async function backup(file) {
  const prior = path.join(temp, String(replacements.length));
  const stat = await lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (stat) {
    if (!stat.isFile()) throw new Error('Refusing to replace a non-file: ' + file);
    await rename(file, prior);
  }
  replacements.push({ file, prior: stat ? prior : null });
}

let pin, retrieval;
try {
  await mkdir(staged);
  if (packReady && !forceRebuild) {
    pin = JSON.parse(await readFile(path.join(portableDir, 'pack-pin.json'), 'utf8'));
  } else {
    for (const file of packFiles) await backup(file);
    pin = await buildPortablePack();
  }
  retrieval = await prepareEvidence(pin, staged);
  await mkdir(outDir, { recursive: true });
  for (const name of await readdir(staged)) {
    const file = path.join(outDir, name);
    await backup(file);
    await rename(path.join(staged, name), file);
  }
} catch (error) {
  // Leave the backup directory available for recovery if rollback itself fails.
  for (const { file, prior } of replacements.reverse()) {
    if (prior) await rename(prior, file);
    else await rm(file, { force: true });
  }
  await rm(temp, { recursive: true, force: true });
  throw error;
}
await rm(temp, { recursive: true, force: true });

console.log(JSON.stringify({
  ok: true,
  image: 'dist/portable/latency-censoring.v5',
  stateRoot: pin.stateRoot,
  sha256: pin.sha256,
  receiptId: retrieval.receiptId,
  outputs: [
    'out/decision-results.json', 'out/negative-control.json',
    'out/mcp-retrieval.json', 'out/cited-claim.json', 'out/receipt-bundle.json',
    'out/receipt-verify.json', 'out/verified-answer.json',
    'out/pack-verify.json', 'out/demo-manifest.json',
  ],
}, null, 2));
