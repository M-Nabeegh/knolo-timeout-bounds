import { readFileSync } from 'node:fs';
import { analyzeCase, analyzeFixture, possibleOutcomes } from './latency-tool.mjs';
const fixture = (f) => JSON.parse(readFileSync(new URL('../data/' + f + '.json', import.meta.url)));
const dataset = fixture('cases'),
  control = fixture('negative-control');
let count = 0,
  failures = {},
  first = {},
  scope = '',
  checks = 0,
  witnesses = {};
const check = (label, got, want, id) => {
  ++checks;
  if (
    typeof got === 'number' &&
    typeof want === 'number' &&
    label.includes('meanMs') &&
    Math.abs(got - want) <= Number.EPSILON * Math.abs(want) * 2
  )
    return;
  if (got !== want) {
    const key = scope + ' ' + label;
    failures[key] = (failures[key] ?? 0) + 1;
    first[key] ??= { got, want, id };
  }
};
const cmp = (a, b) => (a == null || b == null ? 'unavailable' : a === b ? 'tie' : a < b ? 'A' : 'B');
function quant(xs, k = 95, d = 100) {
  if (!xs.length) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  // First point whose empirical CDF reaches k/d, using integer comparisons.
  return sorted.find((_, i) => d * (i + 1) >= k * xs.length);
}
// Replace every timeout by the deadline, then by a number above both
// deadlines. These are feasible completions of the censored observations.
// If the rank moves, its upper endpoint is unbounded. The finite stand-in
// already exceeds every possible lower endpoint of the other arm.
function reference({ timeoutMs: D, observedMs: xs, completed: flags }, k, d, max) {
  const completed = xs.filter((_, i) => flags[i]);
  const lo = quant(xs, k, d);
  const hi = quant(
    xs.map((x, i) => (flags[i] ? x : max)),
    k,
    d,
  );
  const n = xs.length;
  let rank = 1;
  while (rank * d < k * n) rank++;
  const sum = completed.reduce((v, x) => v + BigInt(x), 0n);
  return {
    q: quant(completed, k, d),
    sum,
    avg: completed.length ? Number(sum) / completed.length : null,
    lo,
    hi,
    bounds: {
      n,
      completed: completed.length,
      censored: n - completed.length,
      rank,
      deadlineMs: D,
      lowerMs: lo,
      upperMs: lo === hi ? hi : null,
      identified: lo === hi,
    },
  };
}
function verify(test, k = 95, d = 100, result = null) {
  count++;
  const {
    id,
    arms: { A, B },
  } = test;
  const max = 1 + Math.max(A.timeoutMs, B.timeoutMs);
  const a = reference(A, k, d, max),
    b = reference(B, k, d, max);
  let r;
  try {
    r = result ?? analyzeCase({ ...test, quantile: k / d });
  } catch (e) {
    check('valid input', e.message, 'accepted', id);
    return;
  }
  const possible = new Set([cmp(a.lo, b.hi), cmp(a.hi, b.lo)]);
  const verdict = possible.size === 1 ? [...possible][0] : 'ambiguous';
  if (possible.size > 1) {
    // If the two extreme assignments disagree, the attainable intervals
    // intersect. A tie is possible even when neither extreme produced one.
    possible.add('tie');
    const examples = possibleOutcomes(r.bounds);
    check('possible outcomes', examples.map(x => x.winner).sort().join(), [...possible].sort().join(), id);
    for (const { winner, quantileMs } of examples) {
      const realized = {};
      for (const [name, arm] of Object.entries({ A, B })) {
        const filled = arm.observedMs.map((v, i) =>
          arm.completed[i] ? v : Math.max(arm.timeoutMs, quantileMs[name]));
        realized[name] = quant(filled, k, d);
        check(name + ' feasible quantile', realized[name], quantileMs[name], id);
      }
      check('feasible winner', cmp(realized.A, realized.B), winner, id);
    }
  }
  witnesses[verdict] = (witnesses[verdict] ?? 0) + 1;
  const rec = { A: 'select-A', B: 'select-B', tie: 'tie', ambiguous: 'reject' }[verdict];
  for (const [name, x] of Object.entries({ A: a, B: b })) {
    for (const [key, v] of Object.entries(x.bounds)) check(name + '.' + key, r.bounds[name][key], v, id);
    check(name + '.naive', r.naive[name], x.q, id);
    check(name + '.meanMs', r.naive.meanMs[name], x.avg, id);
  }
  const winner = cmp(a.q, b.q);
  const mw =
    a.avg == null || b.avg == null
      ? 'unavailable'
      : cmp(a.sum * BigInt(b.bounds.completed), b.sum * BigInt(a.bounds.completed));
  check('naive winner', r.naive.winner, winner, id);
  check('naive mean winner', r.naive.meanWinner, mw, id);
  check('verdict', r.robust.verdict, verdict, id);
  check('recommendation', r.robust.recommendation, rec, id);
  if (test.expected) {
    check('expected naive', test.expected.naiveWinner, winner, id);
    check('expected verdict', test.expected.robustVerdict, verdict, id);
    check('expected rec', test.expected.recommendation, rec, id);
    console.log({
      id,
      rank: a.bounds.rank,
      q: [a.q, b.q],
      means: [a.avg, b.avg],
      bounds: [
        [a.lo, a.bounds.upperMs],
        [b.lo, b.bounds.upperMs],
      ],
      verdict,
      rec,
    });
  }
}
scope = 'fixtures';
check('fixture count', dataset.cases.length, 4, 'cases');
const results = analyzeFixture(dataset);
dataset.cases.forEach((test, i) => verify(test, 95, 100, results[i]));
verify(control);
const arm = (D, xs) => ({ timeoutMs: D, observedMs: xs, completed: xs.map((x) => x < D) });
const pair = (id, A, B) => ({ id, arms: { A, B } });
function tuples(d, n) {
  if (n === 0) return [[]];
  return tuples(d, n - 1).flatMap((t) => Array.from({ length: d + 1 }, (_, i) => [...t, i]));
}
const arms = [2, 3].flatMap((D) => [1, 2, 3].flatMap((n) => tuples(D, n).map((xs) => arm(D, xs))));
for (const D of [2, 3])
  for (const n of [19, 20, 21, 39, 40, 41, 99, 100, 101]) {
    for (const censored of [0, 1, 2, 3, 4, 5, 6, n - 1, n]) {
      arms.push(
        arm(
          D,
          Array.from({ length: n }, (_, i) => (i < censored ? D : (i * 11) % D)),
        ),
      );
    }
  }
scope = 'p95';
for (const [i, A] of arms.entries())
  for (const [j, B] of arms.entries()) verify(pair(i + '/' + j, A, B));
scope = 'strictness';
function invalid(id, A, B, quantile = 0.95) {
  let ok = false;
  try {
    analyzeCase({ ...pair(id, A, B), quantile });
  } catch {
    ok = true;
  }
  check('refuse ' + id, ok, true, id);
}
const base = arm(2, [1]);
for (const [id, x, done] of [
  ['completed deadline', 2, true],
  ['censor early', 1, false],
  ['censor late', 3, false],
  ['completion late', 3, true],
  ['negative', -1, true],
  ['nonfinite', Infinity, true],
  ['flag not boolean', 1, 1],
])
  invalid(id, { timeoutMs: 2, observedMs: [x], completed: [done] }, base);
for (const p of [0, -1, 1.1, Infinity, NaN, true, [0.95], '0.95'])
  invalid('p ' + typeof p + ' ' + String(p), base, base, p);
scope = 'decimal';
for (const k of [1, 7, 14, 28, 55, 56, 57, 58, 68, 90, 95, 99, 100]) {
  for (let n = 1; n <= 200; n++) {
    const i = Math.floor((n * k) / 100);
    const A = arm(
      n + 1,
      Array.from({ length: n }, (_, j) => (j < i ? j : n + 1)),
    );
    const B = arm(
      n + 2,
      Array.from({ length: n }, (_, j) => j + 1),
    );
    verify(pair(k + '/' + n, A, B), k);
  }
}
scope = 'integer limits';
const limit = 1000000000;
verify(
  pair(
    'sum order',
    arm(limit, [limit - 1, limit - 2, limit - 3]),
    arm(limit, [limit - 1, limit - 2, limit - 2]),
  ),
);
verify(
  pair(
    'sum order reversed',
    arm(limit, [limit - 1, limit - 2, limit - 2]),
    arm(limit, [limit - 1, limit - 2, limit - 3]),
  ),
);
console.log(JSON.stringify({ count, checks, witnesses, failures, first }, null, 2));
if (count !== 83832 || witnesses.ambiguous !== 37947 || Object.keys(failures).length) process.exitCode = 1;
