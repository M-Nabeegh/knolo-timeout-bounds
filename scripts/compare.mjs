#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { analyzeCase, possibleOutcomes } from './latency-tool.mjs';
import { queryPinnedImage } from './pinned-query.mjs';

function onlyKeys(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !keys.includes(key))) {
    throw new Error('Unexpected shape');
  }
}

// Normalize equivalent spellings (0.75, 750e-3) without rounding the digits
// or allocating powers of ten for large exponents. Validation checks signs.
function decimalKey(text) {
  const [mantissa, exponent = '0'] = text.replace(/^-/, '').split(/[eE]/);
  const [whole, fraction = ''] = mantissa.split('.');
  const digits = (whole + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  return digits.slice(0, end) + 'e' + (Number(exponent) - fraction.length + digits.length - end);
}

function checkNumber(key, value, context) {
  if (typeof value !== 'number') return value;
  // quantileRank uses the decimal form of the parsed Number. Reject lost
  // digits before they can change a rank or make a fractional time integral.
  const parsed = String(value);
  if (!Number.isFinite(value) ||
      (context.source !== parsed && decimalKey(context.source) !== decimalKey(parsed))) {
    throw new Error('Lossy JSON number');
  }
  return value;
}

async function readComparison() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('Input too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  const input = JSON.parse(text, checkNumber);
  onlyKeys(input, ['quantile', 'arms']);
  onlyKeys(input.arms, ['A', 'B']);
  for (const arm of ['A', 'B']) {
    onlyKeys(input.arms[arm], ['timeoutMs', 'observedMs', 'completed']);
  }
  if (input.quantile === null) throw new Error('Invalid quantile');
  const result = analyzeCase({ id: 'stdin', ...input });
  // The validated schema has only numeric and boolean leaves. No allowed
  // string contains a colon, so each colon must belong to one object key.
  // Extra keys here mean JSON.parse silently collapsed duplicate fields.
  const fields = Object.keys(input).length + 2 + 2 * 3;
  if (text.split(':').length !== fields + 1) throw new Error('Duplicate field');
  return result;
}

async function main(args) {
  if (args.length && !(args.length === 2 && args[0] === '--receipt' && args[1])) {
    console.error('Usage: node scripts/compare.mjs [--receipt NEW_FILE] < data/compare.json');
    process.exitCode = 2;
    return;
  }
  let result;
  try {
    result = await readComparison();
  } catch {
    // JSON.parse and validation errors may contain fragments of private data.
    console.error('Invalid comparison. Supply one JSON object like data/compare.json (max 1 MiB).');
    process.exitCode = 2;
    return;
  }

  const pin = JSON.parse(await readFile(new URL('../dist/portable/pack-pin.json', import.meta.url)));
  const { retrieval, bundle, verified, citation } = await queryPinnedImage({
    pin,
    query: 'rule sorted separation deadline',
    citedTerms: ['Rule: r=ceil(p*n)', 'm >= r', '[deadline,+inf)', 'strict bound separation',
      'equal identified values are a tie', 'ambiguous and must be'],
  });

  if (args[1]) {
    try {
      await writeFile(args[1], bundle, { flag: 'wx', mode: 0o600 });
    } catch {
      console.error('Cannot save the receipt. Choose a new file in a writable directory.');
      process.exitCode = 1;
      return;
    }
  }

  // Only aggregates go to stdout. The optional receipt contains the fixed query alone.
  const { quantile, bounds, robust, naive } = result;
  console.log(JSON.stringify({
    quantile,
    completionOnly: { A: naive.A, B: naive.B, winner: naive.winner },
    bounds,
    verdict: robust.verdict,
    reason: robust.reason,
    possibleOutcomes: robust.verdict === 'ambiguous' ? possibleOutcomes(bounds) : undefined,
    ruleEvidence: {
      scope: 'Retrieval of the rule only. The inputs and calculation remain local.',
      query: retrieval.query,
      objectId: retrieval.get.objectId,
      receiptId: verified.receiptId,
      integrity: verified.integrity,
      citation,
    },
  }, null, 2));
}

main(process.argv.slice(2)).catch(() => {
  console.error('Could not retrieve and verify the rule. Check dependencies and image pins.');
  process.exitCode = 1;
});
