#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const imagePath = path.join(ROOT, 'dist', 'portable', 'latency-censoring.v5');
const pinPath = path.join(ROOT, 'dist', 'portable', 'pack-pin.json');
const policyPath = path.join(ROOT, 'dist', 'portable', 'policy.json');
const [bytes, pinText, policyText] = await Promise.all([
  readFile(imagePath), readFile(pinPath, 'utf8'), readFile(policyPath, 'utf8'),
]);
const pin = JSON.parse(pinText);
JSON.parse(policyText);
const core = await import('@knolo/core');
const verification = core.verifyKnowledgeImageV5(bytes);
const image = core.mountKnowledgeImageV5(bytes);
const sha256 = createHash('sha256').update(bytes).digest('hex');
if (!verification.valid || sha256 !== pin.sha256 || image.stateRoot !== pin.stateRoot) {
  throw new Error('portable image pin or V5 verification failed');
}
console.log(JSON.stringify({
  ok: true,
  image: 'dist/portable/latency-censoring.v5',
  bytes: bytes.length,
  sha256,
  stateRoot: image.stateRoot,
  valid: verification.valid,
}, null, 2));
