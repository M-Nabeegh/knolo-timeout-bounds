import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const node = process.execPath;
const mcpBin = path.join(ROOT, 'node_modules', '@knolo', 'mcp', 'bin', 'knolo-mcp.mjs');
const knoloBin = path.join(ROOT, 'node_modules', '@knolo', 'cli', 'bin', 'knolo.mjs');
const portableDir = path.join(ROOT, 'dist', 'portable');
const imagePath = path.join(portableDir, 'latency-censoring.v5');
const policyPath = path.join(portableDir, 'policy.json');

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
    const fail = error => {
      for (const { reject } of this.pending.values()) reject(error);
      this.pending.clear();
    };
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.on('exit', (code, signal) => fail(
      new Error(`MCP exited before response (code=${code}, signal=${signal ?? 'none'})`),
    ));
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

async function mcpRetrieval(pin, runtimeDir, query, citedTerms) {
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

  const child = spawn(node, [mcpBin, '--config', configPath], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], timeout: 30000 });
  const closed = new Promise(resolve => child.once('close', resolve));
  child.stderr.resume();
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
    const missingCitedTerm = citedTerms.find((term) => !fetchedText.includes(term));
    if (missingCitedTerm) throw new Error(`knolo_get excerpt does not support cited claim term: ${missingCitedTerm}`);
    const receiptId = first.receiptId;
    const receipt = search.receipts.find(row => row.receiptId === receiptId);
    if (first.imageId !== 'latency-censoring' || first.stateRoot !== pin.stateRoot ||
        receipt?.imageId !== first.imageId || receipt.stateRoot !== first.stateRoot ||
        receipt.planRoot !== first.planRoot || receipt.resultRoot !== first.resultRoot ||
        fetched.imageId !== first.imageId || fetched.objectId !== first.objectId ||
        fetched.stateRoot !== first.stateRoot || fetched.start !== first.start || fetched.end !== first.end) {
      throw new Error('MCP hit, retrieval and receipt disagree');
    }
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
    await closed;
  }
}

// Only the public rule or fixture query crosses the MCP boundary. Each run
// uses a fresh, private audit directory, even under concurrent comparisons.
export async function queryPinnedImage({ pin, query, citedTerms }) {
  const dir = await mkdtemp(path.join(tmpdir(), 'knolo-latency-'));
  const bundlePath = path.join(dir, 'receipt-bundle.json');
  const cli = (...args) => exec(node, [knoloBin, 'receipt', ...args], { cwd: ROOT, timeout: 30000 });
  try {
    const retrieval = await mcpRetrieval(pin, dir, query, citedTerms);
    await cli('export', retrieval.receiptId, '--config', path.join(dir, 'knolo-mcp.json'), '--out', bundlePath, '--redact');
    const { stdout: verifyText } = await cli('verify', bundlePath, '--pack', imagePath);
    const { stdout: citeText } = await cli('cite', bundlePath, '--pack', imagePath);
    const bundle = await readFile(bundlePath);
    const { receipt } = JSON.parse(bundle);
    const verified = JSON.parse(verifyText);
    const citation = JSON.parse(citeText);
    const hit = retrieval.get;
    if (!verified.ok || !verified.redactedCaller || verified.decision !== 'allow' ||
        verified.integrity !== 'record-and-replay' || citation.version !== 'knolo-verified-answer-v1' ||
        verified.receiptId !== retrieval.receiptId || verified.byteSha256 !== pin.sha256 ||
        verified.stateRoot !== pin.stateRoot || citation.pack.byteSha256 !== pin.sha256 ||
        citation.pack.stateRoot !== pin.stateRoot || receipt.query !== query ||
        receipt.imageId !== hit.imageId || receipt.receiptId !== retrieval.receiptId ||
        !receipt.returned.some(row => row.objectId === hit.objectId && row.start === hit.start && row.end === hit.end)) {
      throw new Error('Verified bundle does not match the retrieved evidence');
    }
    return { retrieval, bundle, verified, citation };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
