import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

async function checkout(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'knolo-demo-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['scripts', 'knowledge', 'data', 'out', 'dist', 'box.config.json']) {
    await cp(path.join(root, name), path.join(dir, name), { recursive: true });
  }
  await symlink(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  return dir;
}

function run(dir, ...args) {
  return spawnSync(process.execPath, ['scripts/run-demo.mjs', ...args], {
    cwd: dir, encoding: 'utf8', timeout: 60000,
  });
}

async function snapshot(dir) {
  const files = {};
  for (const folder of ['out', 'dist/portable']) {
    for (const file of await readdir(path.join(dir, folder))) {
      files[folder + '/' + file] = await readFile(path.join(dir, folder, file));
    }
  }
  return files;
}

test('an unrecognized output directory is left intact', async t => {
  const dir = await checkout(t);
  await rm(path.join(dir, 'out/demo-manifest.json'));
  await writeFile(path.join(dir, 'out/notes.txt'), 'unrelated');
  const before = await snapshot(dir);
  const result = run(dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /nonempty/);
  assert.deepEqual(await snapshot(dir), before);
});

test('failed rebuild restores the original pack and evidence', async t => {
  const dir = await checkout(t);
  const before = await snapshot(dir);
  await writeFile(path.join(dir, 'knowledge/latency-censoring-guide.md'), 'No supporting evidence here.');
  const result = run(dir, '--rebuild');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no evidence receipt|does not support cited claim/);
  assert.deepEqual(await snapshot(dir), before);
  const reuse = run(dir);
  assert.equal(reuse.status, 0, reuse.stderr);
  assert.equal(JSON.parse(reuse.stdout).reused, true);
});

test('fresh replay and successful rebuild retain unrelated files', async t => {
  const dir = await checkout(t);
  await rm(path.join(dir, 'out'), { recursive: true });
  const fresh = run(dir);
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.ok(JSON.parse(fresh.stdout).receiptId);
  const notes = path.join(dir, 'out/notes.txt');
  await writeFile(notes, 'unrelated');
  const rebuilt = run(dir, '--rebuild');
  assert.equal(rebuilt.status, 0, rebuilt.stderr);
  assert.equal(await readFile(notes, 'utf8'), 'unrelated');
  const reuse = run(dir);
  assert.equal(reuse.status, 0, reuse.stderr);
  assert.equal(JSON.parse(reuse.stdout).sha256, JSON.parse(rebuilt.stdout).sha256);
});
