#!/usr/bin/env node

import { readFixture, analyzeFixture, analyzeCase, checkExpected, formatSummary } from './latency-tool.mjs';

const fixture = await readFixture('data/cases.json');
const results = analyzeFixture(fixture).map(checkExpected);
if (results.length !== 4 || results.some((result) => !result.pass)) {
  console.error(JSON.stringify({ results, summary: formatSummary(results) }, null, 2));
  throw new Error('fixture expectations failed');
}

// Independent negative control: both q95 tails are censored. A completion-only
// implementation says A; this check requires a refusal to select either arm.
const negative = await readFixture('data/negative-control.json');
const negativeResult = checkExpected(analyzeCase(negative));
if (!negativeResult.pass || negativeResult.robust.verdict !== 'ambiguous' || negativeResult.robust.recommendation !== 'reject') {
  console.error(JSON.stringify(negativeResult, null, 2));
  throw new Error('negative control was not rejected');
}

console.log(JSON.stringify({
  ok: true,
  tests: results.length,
  negativeControl: {
    id: negativeResult.id,
    naiveWinner: negativeResult.naive.winner,
    robustVerdict: negativeResult.robust.verdict,
    recommendation: negativeResult.robust.recommendation,
    pass: negativeResult.pass,
  },
}, null, 2));
