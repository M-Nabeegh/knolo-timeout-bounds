#!/usr/bin/env node

/**
 * A deliberately small, dependency-free evaluator for fixed-deadline
 * right-censored latency fixtures. It exports pure functions for tests and
 * writes JSON only when invoked as a command.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

export async function readFixture(file) {
  const text = await readFile(path.resolve(ROOT, file), 'utf8');
  return JSON.parse(text);
}

function assert(condition, message) {
  if (!condition) throw new Error(`INVALID_FIXTURE: ${message}`);
}

function validateCase(testCase) {
  assert(testCase && typeof testCase === 'object', 'case must be an object');
  assert(typeof testCase.id === 'string' && testCase.id.length > 0, 'case id is required');
  const p = testCase.quantile ?? 0.95;
  assert(typeof p === 'number' && Number.isFinite(p) && p > 0 && p <= 1, `${testCase.id}: quantile must be a number in (0,1]`);
  assert(testCase.arms && typeof testCase.arms === 'object', `${testCase.id}: arms are required`);
  const names = Object.keys(testCase.arms).sort();
  assert(names.length === 2, `${testCase.id}: exactly two arms are required`);
  for (const name of names) {
    const arm = testCase.arms[name];
    assert(Number.isSafeInteger(arm.timeoutMs) && arm.timeoutMs > 0 && arm.timeoutMs <= 1000000000, `${testCase.id}/${name}: deadline must be a positive integer <= 1e9`);
    assert(Array.isArray(arm.observedMs) && Array.isArray(arm.completed), `${testCase.id}/${name}: rows`);
    assert(arm.observedMs.length > 0 && arm.observedMs.length <= 10000 && arm.observedMs.length === arm.completed.length, `${testCase.id}/${name}: row lengths`);
    for (let i = 0; i < arm.observedMs.length; i += 1) {
      const observed = arm.observedMs[i];
      const completed = arm.completed[i];
      assert(Number.isSafeInteger(observed) && observed >= 0, `${testCase.id}/${name}[${i}]: observed latency must be a non-negative integer`);
      assert(typeof completed === 'boolean', `${testCase.id}/${name}[${i}]: completed flag`);
      if (completed) {
        assert(observed < arm.timeoutMs, `${testCase.id}/${name}[${i}]: completed value must be below deadline`);
      } else {
        assert(observed === arm.timeoutMs, `${testCase.id}/${name}[${i}]: timeout must be recorded at its deadline`);
      }
    }
  }
  return { p, names };
}

function quantile(sortedValues, p) {
  if (sortedValues.length === 0) return null;
  const rank = quantileRank(p, sortedValues.length);
  return sortedValues[rank - 1];
}

function quantileRank(p, n) {
  const text = p.toString().toLowerCase();
  const [mantissa, exponentText] = text.split('e');
  const exponent = exponentText === undefined ? 0 : Number(exponentText);
  const [whole, fractional = ''] = mantissa.split('.');
  const digits = `${whole}${fractional}`.replace(/^0+(?=\d)/u, '') || '0';
  const scale = fractional.length - exponent;
  let numerator = BigInt(digits);
  let denominator = 1n;
  if (scale > 0) denominator = 10n ** BigInt(scale);
  else if (scale < 0) numerator *= 10n ** BigInt(-scale);
  const rank = (numerator * BigInt(n) + denominator - 1n) / denominator;
  return Number(rank < 1n ? 1n : rank);
}

function mean(values) {
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function compareMeans(left, right) {
  if (left.length === 0 || right.length === 0) return 'unavailable';
  const leftSum = left.reduce((sum, value) => sum + BigInt(value), 0n);
  const rightSum = right.reduce((sum, value) => sum + BigInt(value), 0n);
  const leftCross = leftSum * BigInt(right.length);
  const rightCross = rightSum * BigInt(left.length);
  if (leftCross === rightCross) return 'tie';
  return leftCross < rightCross ? 'A' : 'B';
}

function armBounds(arm, p) {
  const completed = arm.observedMs.filter((_, index) => arm.completed[index]).sort((a, b) => a - b);
  const n = arm.observedMs.length;
  const rank = quantileRank(p, n);
  const identified = completed.length >= rank;
  const value = identified ? completed[rank - 1] : null;
  return {
    n,
    completed: completed.length,
    censored: n - completed.length,
    rank,
    deadlineMs: arm.timeoutMs,
    lowerMs: identified ? value : arm.timeoutMs,
    upperMs: value,
    identified,
    method: identified ? 'exact-order-statistic' : 'one-sided-deadline-bound',
    completedValues: completed,
  };
}

function compareNaive(left, right) {
  if (left === null || right === null) return 'unavailable';
  if (left === right) return 'tie';
  return left < right ? 'A' : 'B';
}

function compareBounds(a, b) {
  if (a.upperMs !== null && b.upperMs !== null && a.lowerMs === a.upperMs && b.lowerMs === b.upperMs) {
    if (a.lowerMs === b.lowerMs) {
      return { verdict: 'tie', recommendation: 'tie', reason: 'identified bounds are equal' };
    }
    return a.upperMs < b.lowerMs
      ? { verdict: 'A', recommendation: 'select-A', reason: 'A upper bound is strictly below B lower bound' }
      : { verdict: 'B', recommendation: 'select-B', reason: 'B upper bound is strictly below A lower bound' };
  }
  if (a.upperMs !== null && b.lowerMs !== null && a.upperMs < b.lowerMs) {
    return { verdict: 'A', recommendation: 'select-A', reason: 'A upper bound is strictly below B lower bound' };
  }
  if (b.upperMs !== null && a.lowerMs !== null && b.upperMs < a.lowerMs) {
    return { verdict: 'B', recommendation: 'select-B', reason: 'B upper bound is strictly below A lower bound' };
  }
  const unbounded = a.upperMs === null || b.upperMs === null;
  return {
    verdict: 'ambiguous',
    recommendation: 'reject',
    reason: unbounded
      ? 'at least one target quantile has no finite upper bound under censoring'
      : 'finite quantile bounds overlap or touch',
  };
}

// Each unbounded quantile can take any value at or above its deadline.
// Assign that value to every timeout in the arm to realize the example.
export function possibleOutcomes({ A, B }) {
  const examples = [];
  const fits = (arm, value) => arm.upperMs === null || value <= arm.upperMs;
  const add = (winner, a, b) => {
    if (fits(A, a) && fits(B, b)) examples.push({ winner, quantileMs: { A: a, B: b } });
  };
  // The lowest possible winning time leaves the most room for a strict
  // win. One millisecond suffices to separate integer endpoints.
  add('A', A.lowerMs, Math.max(B.lowerMs, A.lowerMs + 1));
  add('B', Math.max(A.lowerMs, B.lowerMs + 1), B.lowerMs);
  const common = Math.max(A.lowerMs, B.lowerMs);
  add('tie', common, common);
  return examples;
}

export function analyzeCase(testCase) {
  const { p, names } = validateCase(testCase);
  const [first, second] = names;
  // The fixture names are intentionally A/B; refusing other names keeps the
  // comparison output unambiguous and makes accidental fixture edits visible.
  assert(first === 'A' && second === 'B', `${testCase.id}: arms must be named A and B`);
  const bounds = {
    A: armBounds(testCase.arms.A, p),
    B: armBounds(testCase.arms.B, p),
  };
  const naiveA = quantile(bounds.A.completedValues, p);
  const naiveB = quantile(bounds.B.completedValues, p);
  const naive = {
    A: naiveA,
    B: naiveB,
    winner: compareNaive(naiveA, naiveB),
    meanMs: {
      A: mean(bounds.A.completedValues),
      B: mean(bounds.B.completedValues),
    },
  };
  naive.meanWinner = compareMeans(bounds.A.completedValues, bounds.B.completedValues);
  const robust = compareBounds(bounds.A, bounds.B);
  return {
    id: testCase.id,
    seed: testCase.seed ?? null,
    label: testCase.label ?? null,
    quantile: p,
    robust,
    bounds: {
      A: {
        n: bounds.A.n,
        completed: bounds.A.completed,
        censored: bounds.A.censored,
        rank: bounds.A.rank,
        deadlineMs: bounds.A.deadlineMs,
        lowerMs: bounds.A.lowerMs,
        upperMs: bounds.A.upperMs,
        identified: bounds.A.identified,
        method: bounds.A.method,
      },
      B: {
        n: bounds.B.n,
        completed: bounds.B.completed,
        censored: bounds.B.censored,
        rank: bounds.B.rank,
        deadlineMs: bounds.B.deadlineMs,
        lowerMs: bounds.B.lowerMs,
        upperMs: bounds.B.upperMs,
        identified: bounds.B.identified,
        method: bounds.B.method,
      },
    },
    naive,
    expected: testCase.expected ?? null,
  };
}

export function analyzeFixture(fixture) {
  const defaultQuantile = fixture.quantile ?? 0.95;
  const cases = Array.isArray(fixture.cases)
    ? fixture.cases.map((item) => ({ ...item, quantile: item.quantile ?? defaultQuantile }))
    : [{ ...fixture, quantile: fixture.quantile ?? defaultQuantile }];
  return cases.map(analyzeCase);
}

export function checkExpected(result) {
  if (!result.expected) return { ...result, pass: true };
  const pass = result.naive.winner === result.expected.naiveWinner &&
    result.robust.verdict === result.expected.robustVerdict &&
    result.robust.recommendation === result.expected.recommendation;
  return { ...result, pass };
}

export function formatSummary(results) {
  return results.map((result) => ({
    id: result.id,
    naiveWinner: result.naive.winner,
    naiveMeanWinner: result.naive.meanWinner,
    robustVerdict: result.robust.verdict,
    recommendation: result.robust.recommendation,
    pass: result.pass,
  }));
}

async function main() {
  const fixturePath = process.argv[2] ?? 'data/cases.json';
  const fixture = await readFixture(fixturePath);
  const results = analyzeFixture(fixture).map(checkExpected);
  if (results.length === 0) throw new Error('fixture must contain at least one case');
  const output = { schema: 'latency-censoring-results-1', fixture: fixturePath, results, summary: formatSummary(results) };
  console.log(JSON.stringify(output, null, 2));
  if (results.some((result) => !result.pass)) process.exitCode = 1;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) await main();
