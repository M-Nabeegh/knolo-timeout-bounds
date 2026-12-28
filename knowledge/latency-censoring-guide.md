# Censor-aware latency decisions

This small knowledge image is a reusable decision aid for comparing latency
arms when measurements can time out. It is deliberately synthetic and does not
establish a production performance claim.

## The failure mode

An observation that times out at deadline `D` is not a latency of `D`. It is a
right-censored observation: the true latency is at least `D`, and might be much
larger. Dropping those rows makes an arm with a slow tail look unusually good.
The supplied `data/cases.json` contains a reproducible flip, ambiguous cases,
and a tie. The values are fixed test fixtures; each case records a seed-like
fixture identifier for traceability. The raw JSON is kept beside the image
source; the image itself indexes the guide and the compact `cases.txt` index.

## The checked bound

The tool evaluates a target quantile `p` under one explicit assumption: every
arm has one fixed administrative deadline, every completed value is strictly
below it, and every timeout is known only to be at least it. For `n` rows let
`r = ceil(p*n)` and let `m` be the completed-row count.

* If `m >= r`, the exact quantile is the `r`th sorted completed value. The
  bound is `[q, q]`.
* If `m < r`, the quantile is only bounded below by the deadline: `[D, +inf)`.
  The tool rejects a winner unless another arm is strictly below that lower
  bound. An unbounded upper tail is never treated as a tie or as a zero; it can
  still lose when the other arm is strictly below its lower bound.

These are deterministic censoring bounds, not a confidence interval and not a
truth certificate. Varying deadlines and population-level uncertainty are
outside this fixture; choose and validate a survival model and censoring
assumptions separately rather than inventing them here.

## Decision rule

Only strict separation selects an arm: `A.upper < B.lower` selects A, and the
mirror condition selects B. Equal identified bounds are a tie. If strict
separation fails, overlap or an unbounded tail is `ambiguous` with
recommendation `reject`. The completion-only
quantile and mean are shown as diagnostics, never as evidence for a winner.

The positive fixture demonstrates the reversal: A wins on completed-only 95th
percentile, but B is selected by the censor-aware bound because A has two
timeouts and therefore `q95(A) >= 400ms`, while `q95(B) = 250ms`.

## Reproduce

From this directory, after `npm install`:

```sh
npm test                 # pure evaluator + independent negative control
npm run demo             # build with @knolo/box, mount local MCP over stdio,
                        # retrieve, export, verify, and cite a receipt
```

`out/` contains clean JSON evidence. `dist/portable/latency-censoring.v5` is
the generated image. `dist/portable/pack-pin.json` records its SHA-256 and
stateRoot. MCP is read-only and is pinned to both values. Receipt verification
checks the image bytes and roots; citation is an integrity check and does not
prove the statistical conclusion.

## Scope and disclosure

The image contains only synthetic fixtures and this guide. No network call is
needed. AI assistance was used to draft the implementation and prose; no human
review is claimed. The outputs are a reproducibility demonstration, not a
benchmark result, safety case, or recommendation to deploy an arm.
