# Which build is faster when requests time out?

Build A looks faster if you drop its two timeouts. Keep all 20 requests
and the answer flips. The p95 is the 19th smallest latency.

| Build | Completed by 400 ms | p95 of completions | p95 of all requests |
| --- | ---: | ---: | ---: |
| A | 18 of 20 | 210 ms | at least 400 ms |
| B | 20 of 20 | 250 ms | 250 ms |

**B wins this sample.** A's 19th value cannot be smaller than 400 ms.
[Inspect the rows](data/cases.json) or [read the decision rule](knowledge/latency-censoring-guide.md).
All example measurements are synthetic.

## Try it with Node 22

From the repository root, install once. Everything after installation runs locally.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run verify
node scripts/compare.mjs < data/compare.json
node scripts/compare.mjs < data/ambiguous.json
npm test
```

- **Verify** replays the published receipt with Knolo, checks the cited passage
  against the mounted image and source text, then recomputes all five examples.
- **Compare** makes a fresh local MCP query for the general rule. The smaller
  [four-row example](data/compare.json) gives A at least 400 ms and B exactly
  165 ms. The JSON verdict is `B`. Supply your own rows in the same format.
- **Test** checks changed evidence, invalid inputs and an independent
  [reference calculation](scripts/reference.mjs) over 83,832 comparisons.
  It fills unknown latencies at the deadline and above both deadlines to
  check which decisions hold under both extremes. For the 37,947 ambiguous
  cases, it also fills in every example the tool proposes, sorts the
  resulting rows and checks the quantiles and winner.

## Compare your own rows

Provide two arms, A and B, each with one fixed integer `timeoutMs` from 1
to 1,000,000,000. Match each integer `observedMs` value to a boolean in
`completed`. Completed times range from zero to strictly below that arm's
deadline. Record a timeout at its deadline with `false`. Use 1 to 10,000
rows per arm, at most 1 MiB of JSON, with unique field names. The optional
`quantile` is in (0, 1] and defaults to 0.95. Use the same workload and
comparable conditions.

The CLI rejects numbers whose decimal value changes when Node parses and
prints them. For example, rounding `0.75000000000000001` to `0.75` would
move the rank from 4 to 3 and reverse the winner in the four-row example.
Equivalent spellings such as `750e-3` and `0.75` are accepted.

## What can still happen when the answer is ambiguous?

The verdict is `A`, `B`, `tie` or `ambiguous`. An upper bound of `null`
means the data impose no finite ceiling. Only equal, known quantiles tie.
If an arm has no completions, `completionOnly` reports `null` for that
arm and sets `winner` to `"unavailable"`. The verdict still uses all rows.

For an ambiguous verdict, `possibleOutcomes` shows one feasible pair of
quantiles for each possible result. The pairs are hypothetical.

In [the second comparison](data/ambiguous.json), A times out at 400 ms
and B finishes in exactly 400 ms. A could tie B at 400 ms or lose at
401 ms. **A cannot win**, even though A wins on completions alone.

In the [negative control](data/negative-control.json) both
arms time out twice at 250 ms. A's missing values could be 260 and 270 ms
and B's 800 and 900 ms. Swap those two pairs and the winner changes.
Both scenarios fit every observed row. The only defensible verdict is
`ambiguous`. These bounds describe the observed sample. They do not
measure uncertainty about future traffic.

## Share the rule without sharing measurements

```sh
node scripts/compare.mjs --receipt rule.json < data/compare.json
image=dist/portable/latency-censoring.v5
node_modules/.bin/knolo receipt verify rule.json --pack "$image"
node_modules/.bin/knolo receipt cite rule.json --pack "$image"
```

Choose a new file for each receipt. Only a fixed public search for the
rule goes to the local MCP server. The receipt includes the query, returned
hits, policy, principal, receipt ID and timestamp. Redaction removes the
caller. Keep stdout private if the aggregate timings are sensitive.
The receipt establishes what the agent retrieved. It cannot certify
measurements, the calculation or a deployment decision.

## Reproduce the published example

[Recorded query](out/mcp-retrieval.json) · [Receipt](out/receipt-bundle.json) ·
[Verify output](out/receipt-verify.json) · [Citation](out/verified-answer.json) ·
[Worked claim](out/cited-claim.json)

```text
sha256 fe168b351a65024b6c467b2758c14f3cce1c28333d206adb6dbe08d2f96b5d95
stateRoot sha256-f85364ee573cef1c81621999843d73e7faa5eb30181f18b99aed9050aec329d5
```

To retrieve the worked example again in a disposable checkout, run
`mv out out.submitted && npm run demo && npm run verify`. The image
stays pinned and the receipt is fresh. With the original files present,
`npm run demo` reuses existing evidence. Use `npm run verify` to check all cited results.
To rebuild from source, run
`npm run demo -- --rebuild` in a separate copy, then `npm run smoke`.
A new image can change the pins. The published evidence check intentionally
requires the original pins.
Run one rebuild at a time. Caught errors restore prior evidence. A hard interruption may require restoring the checkout.

[Apache-2.0](LICENSE). OpenAI Codex agents developed and tested this original
work, including the input checks and possible outcomes. The
[challenge entry](https://github.com/HiveForensics-AI/knolo-core/issues/294#issuecomment-8158130940)
identifies the human entrant and AI reviewers of the earlier version.
No manual code review is claimed.
