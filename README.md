# Censor-aware latency decision image

Small, standalone Knolo Knowledge Image for a common benchmarking trap:
right-censored timeouts can make the apparent winner flip. The image contains
only synthetic, reproducible fixtures and a concise method. It does not claim
any production result.

The evaluator uses an exact fixed-deadline bound for a target quantile. If fewer
than `ceil(p*n)` rows complete, the quantile is only `[deadline, +inf)` and the
tool rejects a winner unless the other arm is strictly below that bound. It
handles strict ties, ambiguous overlap, timeouts, and a negative control that
must not choose the completion-only winner.

## Run

```sh
npm ci --ignore-scripts
npm test
npm run demo
npm run smoke
```

After installation, the evaluator, image verification, MCP
stdio mount, and receipt checks run offline; no registry or model endpoint is
used. If the exact package tarballs are already cached, `npm ci --offline
--ignore-scripts` is also sufficient.

`npm run demo` builds `dist/portable/latency-censoring.v5` with
`@knolo/box@0.1.2`, creates a temporary pinned MCP configuration, retrieves
through local MCP stdio, and writes clean portable evidence to `out/`. Once
the pack and evidence exist, a plain `npm run demo` reuses them; pass
`npm run demo -- --rebuild` only when you intentionally want new pins and a
new receipt.

To rerun live MCP retrieval while preserving the submitted evidence for
comparison, use a clean copy (or first save the current output):

```sh
mv out out.submitted
npm run demo
```

Because the portable image and `pack-pin.json` remain in place, this rerun uses
the same SHA-256 and stateRoot; it creates a fresh stdio retrieval and receipt
under a new `out/`. Use `--rebuild` only when changing the image is intended.

- `decision-results.json` and `negative-control.json` — checked decisions;
- `mcp-retrieval.json` — actual `knolo_status`, `knolo_search`, `knolo_get`, and
  `knolo_verify` results;
- `cited-claim.json` — the judged synthetic claim with the retrieved evidence
  object and its receipt/stateRoot citation;
- `receipt-bundle.json` — exported portable receipt;
- `receipt-verify.json` and `verified-answer.json` — local verify and cite;
- `pack-verify.json` and `demo-manifest.json` — image pin and run manifest.

`dist/portable/pack-pin.json` records the image SHA-256 and `stateRoot`.
Receipt verification is an integrity check; it does not establish truth. The
image is read-only. No network access is needed.

## Verify the submitted evidence

The current portable image is pinned by both values in
`dist/portable/pack-pin.json`:

```text
sha256: fe168b351a65024b6c467b2758c14f3cce1c28333d206adb6dbe08d2f96b5d95
stateRoot: sha256-f85364ee573cef1c81621999843d73e7faa5eb30181f18b99aed9050aec329d5
```

After `npm install`, these are local-only checks (no registry contact):

```sh
sha256sum dist/portable/latency-censoring.v5
node_modules/.bin/knolo v5 info dist/portable/latency-censoring.v5
node_modules/.bin/knolo receipt verify out/receipt-bundle.json \
  --pack dist/portable/latency-censoring.v5
node_modules/.bin/knolo receipt cite out/receipt-bundle.json \
  --pack dist/portable/latency-censoring.v5
```

The positive fixture's cited evidence is in `out/cited-claim.json`; the
receipt's `verified-answer.json` is intentionally only a Knolo integrity
answer. The claim remains synthetic and does not establish truth.

Built and tested autonomously with AI assistance; no human review is claimed.
The bundled `LICENSE` declares Apache-2.0.
