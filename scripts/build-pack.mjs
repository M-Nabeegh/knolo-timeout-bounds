#!/usr/bin/env node

import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const boxBin = path.join(ROOT, 'node_modules', '.bin', 'knolo-box');
const staging = path.join(ROOT, '.runtime-box');
const exportDir = path.join(ROOT, '.runtime-export');
const portable = path.join(ROOT, 'dist', 'portable');

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`${path.basename(command)} ${args.join(' ')} failed (${code}): ${stderr || stdout}`));
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

export async function buildPortablePack() {
  await rm(staging, { recursive: true, force: true });
  await rm(exportDir, { recursive: true, force: true });
  await mkdir(portable, { recursive: true });
  await run(boxBin, ['build', '--config', 'box.config.json']);
  await run(boxBin, [
    'export', '--config', 'box.config.json', '--out', '.runtime-export',
    '--license', 'Apache-2.0', '--scope', 'files',
  ]);

  const imagePath = path.join(exportDir, 'files.v5');
  const outputImage = path.join(portable, 'latency-censoring.v5');
  const policyPath = path.join(staging, 'policy.json');
  const outputPolicy = path.join(portable, 'policy.json');
  await copyFile(imagePath, outputImage);
  await copyFile(policyPath, outputPolicy);

  const bytes = await readFile(outputImage);
  const core = await import('@knolo/core');
  const verification = core.verifyKnowledgeImageV5(bytes);
  const image = core.mountKnowledgeImageV5(bytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const pin = {
    schema: 'portable-knowledge-image-pin-1',
    format: 'KNLOV5',
    builder: '@knolo/box@0.1.2',
    license: 'Apache-2.0',
    image: 'latency-censoring.v5',
    bytes: bytes.length,
    sha256,
    stateRoot: image.stateRoot,
    commitDigest: image.commitDigest,
    verified: verification.valid === true,
  };
  await writeFile(path.join(portable, 'pack-pin.json'), `${JSON.stringify(pin, null, 2)}\n`);
  await rm(staging, { recursive: true, force: true });
  await rm(exportDir, { recursive: true, force: true });
  return pin;
}

if (pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const pin = await buildPortablePack();
  console.log(JSON.stringify(pin, null, 2));
}
