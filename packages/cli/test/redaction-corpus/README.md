# Redaction corpus

These cases replay the historical ProbeFn and ReviewFn floors against Devroll's Probe and Review implementations. The floor files preserve the original case IDs, implementation descriptions, and `hidden`, `missed`, `kept`, `lost` and `details` values.

| Product | Live coverage |
| --- | --- |
| Review | The redactor checks typed evidence after reference verification, typed fields and free text, event data, display text and CLI transcripts. The corpus also checks whether redacted references still verify and whether slot links retain their targets and counts. It uses the structured, redaction and source-context fixtures under `packages/review/test/core/fixtures/`. |
| Probe | Storage redaction reports counts and paths or rejection details. The checkpoint driver captures persisted DOM, accessibility and layout snapshots. On rejection it reads the public error and every residual file except the screenshot. The semantic comparator reports finding IDs and the evidence for each finding, including when finding IDs collide. |

Each case carries the source repository and ref, a test location or issue, and its original status. A `shipped` case must hide every hidden span, keep every safe span, match its declared details and meet its bounds. An `intended` case keeps the observed floor, including any misses or losses. The default suite verifies the recorded entries for intended cases with a time bound. Set `REDACTION_CORPUS_SLOW=1` to replay those cases too. Both runs compare against the committed floors.

## Coverage

The suite checks every case's coverage source and each row's case count.

<!-- coverage:start -->
| Source | Contents | Cases |
| --- | --- | ---: |
| `reviewfn:rev37-structured.contract.test.mjs` | `reviewfn/core/test/rev37-structured.contract.test.mjs` at REV-45 (`2bacdf384`): credentials spelled like keys, enums, event types and evidence kinds; telemetry; colliding IDs; pending reference probes on abort | 21 |
| `reviewfn:redact-harness-output-enum-allowlist` | REV-45 defect family | 1 |
| `reviewfn:redact-harness-output-untrusted-collections` | REV-45 defect family | 1 |
| `reviewfn:redacted-id-unsalted-digest-oracle` | REV-45 defect family | 1 |
| `reviewfn:redaction-collision-false-verification` | REV-45 defect family | 1 |
| `reviewfn:reference-probe-ignores-abort` | REV-45 defect family | 1 |
| `reviewfn:report-assembly-event-redaction-removed` | REV-45 defect family | 1 |
| `reviewfn:structured-evidence-reference-redaction` | REV-45 defect family | 1 |
| `reviewfn:verified-code-symbol-locator-mismatch` | REV-45 defect family | 1 |
| `reviewfn:verified-scope-echo-in-coverage-reason` | REV-45 defect family | 1 |
| `reviewfn:verified-source-excerpt-secret-echo` | REV-45 defect family | 1 |
| `reviewfn:gate-log-overlapping-credential-redaction` | REV-46 defect family | 1 |
| `reviewfn:REV-46:display-patterns` | Written for the corpus from `redactDisplayText` in `reviewfn/core/src/redaction.ts` at REV-46: a credential marker inside a value, `sk-` values | 2 |
| `reviewfn:harness-cli/redaction.test.ts` | `reviewfn/harness-cli/test/redaction.test.ts` (adapter unchanged since `reviewfn-harness-cli-v0.1.3`): a credential as written and under nested JSON escaping in a short CLI transcript; the 4 MB memory and time bound stays with that test | 1 |
| `probefn:storage/redaction.test.ts` | `probefn/packages/storage/test/redaction.test.ts` on `dev`, with its snapshot: values, counts and paths | 8 |
| `probefn:core/checkpoints.test.ts` | `probefn/packages/core/test/checkpoints.test.ts` on `dev`: a healthy checkpoint keeps its snapshots | 1 |
| `probefn:checkpoint-source.test.ts` | `browser-runner/test/checkpoint-source.test.ts` on the candidate (reconstructed): password, textarea, hidden CSRF, OTP and card classification, blank and short values | 6 |
| `probefn:checkpoint-redaction.ts` | `probefn/test/checkpoint-redaction.ts` on the candidate (reconstructed): nested frames, DOM escapes, run and session IDs, public ID names, reserved keys | 5 |
| `probefn:ax-assignment-span-breaks-structure` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:ax-sensitive-control-role-attribution` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:admin-checkpoint-source-drops-live-values` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-ax-iframe-capture-retry` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-ax-unchecked-state-spans` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-dom-snapshot-shape` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-fixed-key-credential-rejection` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-form-value-derived-field-leak` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-html-nonlinear-parse` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-html-script-double-escape-boundary` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-layout-foreign-control-type` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-layout-id-derived-from-form-value` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-live-form-sampling-race` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-long-value-propagation-cost` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-metadata-redaction-count` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-metadata-split-credential-rows` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-noscript-srcdoc-duplicate-text-credential` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-pairing-quadratic-group` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-redaction-analyzer-identity` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-redaction-marker-collision` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-redaction-rejection-marked-retryable` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-snapshot-assignment-value-boundaries` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-snapshot-shape-bypasses-redaction` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-text-element-srcdoc-false-failure` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-text-element-textarea-false-failure` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:dom-markup-pattern-coverage` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:dom-noscript-markup` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:form-value-global-substring-overredaction` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:layout-element-id-secret-leak` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:layout-elementid-form-value-leak` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:live-form-values-not-bound-to-capture` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:short-form-value-over-redaction` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:visual-baselines/compare.test.ts` | `probefn/packages/visual-baselines/test/compare.test.ts` on `dev`: the missing primary CTA finding | 1 |
| `probefn:PROBE-37` | PROBE-37 comparator cases (reconstructed): marker-free and partly masked layouts, repeated selectors, contradictory labels, legacy neutral evidence, primary-CTA legacy removal, distinct array references, moves and resizes | 8 |
| `probefn:checkpoint-masked-selector-semantic-identity` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-redaction-legacy-baseline-identity` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:redacted-layout-semantic-identity-collision` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:semantic-diff-same-label-matching-collapse` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:visual-baseline-normalized-finding-id-collision` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
<!-- coverage:end -->
