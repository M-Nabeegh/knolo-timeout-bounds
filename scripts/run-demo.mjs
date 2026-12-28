#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { buildPortablePack } from './build-pack.mjs';
import { analyzeCase, analyzeFixture, checkExpected, readFixture, formatSummary } from './latency-tool.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const node = process.execPath;
const mcpBin = path.join(ROOT, 'node_modules', '@knolo', 'mcp', 'bin', 'knolo-mcp.mjs');
const knoloBin = path.join(ROOT, 'node_modules', '@knolo', 'cli', 'bin', 'knolo.mjs');
const portableDir = path.join(ROOT, 'dist', 'portable');
const imagePath = path.join(portableDir, 'latency-censoring.v5');
const policyPath = path.join(portableDir, 'policy.json');
const runtimeDir = path.join(ROOT, '.runtime-mcp');
const outDir = path.join(ROOT, 'out');

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

function writeLine(stream, value) {
  stream.write(`${JSON.stringify(value)}\n`);
}

class JsonRpcClient {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.onData(chunk));
    child.on('exit', (code, signal) => {
      const error = new Error(`MCP exited before response (code=${code}, signal=${signal ?? 'none'})`);
      for (const { reject } of this.pending.values()) reject(error);
      this.pending.clear();
    });
  }

  onData(chunk) {
    this.buffer += chunk;
    while (true) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        for (const { reject } of this.pending.values()) reject(new Error(`MCP emitted invalid JSON: ${error.message}`));
        this.pending.clear();
        return;
      }
      if (message.id === undefined || message.id === null) continue;
      const waiter = this.pending.get(message.id);
      if (!waiter) continue;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(`MCP error ${message.error.code}: ${message.error.message}`));
      else waiter.resolve(message);
    }
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      writeLine(this.child.stdin, { jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params = {}) {
    writeLine(this.child.stdin, { jsonrpc: '2.0', method, params });
  }
}

function structured(response) {
  if (!response?.result?.structuredContent) throw new Error('MCP response did not include structuredContent');
  return response.result.structuredContent;
}

function runCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(node, [knoloBin, ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`knolo ${args.join(' ')} failed (${code}): ${stderr || stdout}`));
      else resolve({ stdout, stderr });
    });
  });
}

async function writeJson(file, value) {
  await writeFile(path.join(outDir, file), `${JSON.stringify(value, null, 2)}\n`);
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

async function mcpRetrieval(pin) {
  await rm(runtimeDir, { recursive: true, force: true });
  await mkdir(path.join(runtimeDir, 'audit'), { recursive: true });
  const configPath = path.join(runtimeDir, 'knolo-mcp.json');
  const config = {
    agentId: 'latency-demo',
    sessionId: 'latency-censoring-demo',
    auditDir: path.join(runtimeDir, 'audit'),
    maxHits: 8,
    mounts: [{
      id: 'latency-censoring',
      path: imagePath,
      sha256: pin.sha256,
      stateRoot: pin.stateRoot,
      policyPath,
      agents: ['latency-demo'],
      principal: 'box:reader',
    }],
  };
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);

  const child = spawn(node, [mcpBin, '--config', configPath], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const rpc = new JsonRpcClient(child);
  try {
    const initialized = await rpc.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'latency-censoring-demo', version: '1.0.0' },
    });
    rpc.notify('notifications/initialized');
    const tools = await rpc.request('tools/list');
    const toolNames = (tools.result?.tools ?? []).map((tool) => tool.name).sort();
    if (!toolNames.includes('knolo_search') || !toolNames.includes('knolo_verify')) {
      throw new Error('pinned MCP did not expose expected Knolo tools');
    }
    const status = structured(await rpc.request('tools/call', { name: 'knolo_status', arguments: {} }));
    const query = 'positive fixture selected';
    const search = structured(await rpc.request('tools/call', { name: 'knolo_search', arguments: { query, limit: 3 } }));
    if (!Array.isArray(search.hits) || search.hits.length === 0 || !Array.isArray(search.receipts) || search.receipts.length === 0) {
      throw new Error('pinned MCP search returned no evidence receipt');
    }
    const first = search.hits[0];
    const fetched = structured(await rpc.request('tools/call', {
      name: 'knolo_get',
      arguments: {
        imageId: first.imageId,
        objectId: first.objectId,
        stateRoot: first.stateRoot,
        start: first.start,
        end: first.end,
      },
    }));
    const verified = structured(await rpc.request('tools/call', { name: 'knolo_verify', arguments: { imageId: first.imageId } }));
    const verifiedMount = verified.results?.find((row) => row.imageId === first.imageId);
    if (!verifiedMount?.valid || verifiedMount.byteSha256 !== pin.sha256 || verifiedMount.stateRoot !== pin.stateRoot) {
      throw new Error('knolo_verify did not confirm the pinned image bytes and stateRoot');
    }
    const fetchedText = typeof fetched.content === 'string' ? fetched.content : '';
    const citedTerms = ['B is selected by the censor-aware bound', 'q95(A) >= 400ms', 'q95(B) = 250ms'];
    const missingCitedTerm = citedTerms.find((term) => !fetchedText.includes(term));
    if (missingCitedTerm) throw new Error(`knolo_get excerpt does not support cited claim term: ${missingCitedTerm}`);
    const receiptId = search.receipts[0].receiptId;
    if (!/^qr_[a-f0-9]{24}$/u.test(receiptId)) throw new Error('MCP receipt id has unexpected format');
    return {
      schema: 'mcp-stdio-retrieval-1',
      transport: 'stdio',
      server: 'knolo-mcp@0.2.4',
      initialized: initialized.result?.serverInfo?.name ?? 'knolo',
      tools: toolNames.filter((name) => name.startsWith('knolo_')),
      query,
      status,
      search,
      get: fetched,
      verify: verified,
      receiptId,
    };
  } finally {
    child.stdin.end();
    await new Promise((resolve) => child.once('close', resolve));
    if (stderr && !stderr.includes('serving stdio')) console.error(stderr.trim());
  }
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
const pin = packReady && !forceRebuild
  ? JSON.parse(await readFile(path.join(portableDir, 'pack-pin.json'), 'utf8'))
  : await buildPortablePack();
if (await exists(outDir) && !forceRebuild && await exists(path.join(outDir, 'demo-manifest.json'))) {
  throw new Error('out/ already contains a demo manifest; pass --rebuild to replace evidence');
}
await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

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

let retrieval;
try {
  retrieval = await mcpRetrieval(pin);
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
  const bundlePath = path.join(outDir, 'receipt-bundle.json');
  await runCli([
    'receipt', 'export', retrieval.receiptId,
    '--config', path.relative(ROOT, path.join(runtimeDir, 'knolo-mcp.json')),
    '--out', path.relative(ROOT, bundlePath), '--redact',
  ]);
  const verified = await runCli([
    'receipt', 'verify', path.relative(ROOT, bundlePath),
    '--pack', path.relative(ROOT, imagePath),
  ]);
  await writeFile(path.join(outDir, 'receipt-verify.json'), verified.stdout.trimEnd() + '\n');
  await runCli([
    'receipt', 'cite', path.relative(ROOT, bundlePath),
    '--pack', path.relative(ROOT, imagePath),
    '--out', path.relative(ROOT, path.join(outDir, 'verified-answer.json')),
  ]);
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
} finally {
  await rm(runtimeDir, { recursive: true, force: true });
}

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
