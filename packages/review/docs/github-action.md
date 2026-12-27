# GitHub Action setup

The composite Action runs a single Codex review with `--gate` against the exact event head. Keep the workflow on the trusted base branch. Use a fresh Linux runner with Docker and an inference-only Responses API proxy that the Codex container can reach. Set the repository variable `DEVROLL_CODEX_PROXY_URL` to its URL. In the base commit's `.devroll/review/config.json`, keep the Codex adapter and set `inference.auth` to `action-proxy` with an explicit model. Remove `inference.credentialEnv` and any `harness.executable` override.

Save this as `.github/workflows/devroll-review.yml`. Replace both occurrences of `REPLACE_WITH_TRUSTED_DEVROLL_SHA` with the same full commit SHA for the Action and its Dockerfile. Use the exact released CLI version for that revision.

```yaml
name: Devroll review

on:
  pull_request_target:
    types: [opened, synchronize, reopened]

permissions:
  contents: read

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - name: Prepare review images
        shell: bash
        run: |
          docker pull node:22-bookworm-slim@sha256:83f487e0a63425e5b4d146fb5e5be574bcbe1b7b843d3ebafdd95eaf7767a7e5
          curl --fail --silent --show-error --location \
            https://raw.githubusercontent.com/21nCo/devroll/REPLACE_WITH_TRUSTED_DEVROLL_SHA/packages/review/docker/harness-codex/Dockerfile \
            | docker build -t reviewfn-codex:0.154.0 -

      - name: Check out the PR head
        uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
        with:
          ref: ${{ github.event.pull_request.head.sha }}
          fetch-depth: 0
          persist-credentials: false

      - name: Run the Devroll gate
        id: devroll
        uses: 21nCo/devroll/packages/review/action@REPLACE_WITH_TRUSTED_DEVROLL_SHA
        with:
          version: '0.1.0'
          base: ${{ github.event.pull_request.base.sha }}
          head: ${{ github.event.pull_request.head.sha }}
          pull-request: ${{ github.event.pull_request.number }}
          codex-api-base-url: ${{ vars.DEVROLL_CODEX_PROXY_URL }}

      - name: Upload review artifacts
        if: always()
        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2
        with:
          name: devroll-review-${{ github.event.pull_request.number }}-${{ github.run_id }}-${{ github.run_attempt }}
          path: ${{ runner.temp }}/devroll-review-output
```

The Action installs `@devroll/cli` outside the checkout with install scripts disabled. It reads policy from the trusted base. Keep provider and publishing credentials out of this job. Use a separate trusted job for `devroll review publish`, with the retained report, repository, PR number, and expected head. The publisher checks the current PR head and writes a neutral GitHub check. Use the gate job's status for required CI.

## Publish from a trusted job

Upload the caller-owned output directory with `actions/upload-artifact` and a unique PR/head/run name; pin that action, and `actions/download-artifact` in the publisher job, to reviewed commit SHAs as well. Include report JSON, rendered Markdown and its artifacts directory. Publish in a separate trusted job with `pull-requests: write`, `issues: write`, and `checks: write`, without checking out PR code. Pin/install the published CLI there, download only the artifact from the corresponding review job, and run:

```sh
devroll review publish --input "$REPORT" --repository "$REPOSITORY" \
  --pull-request "$PR_NUMBER" --head "$EXPECTED_HEAD" --profile requirements
```

Provide these identity values from trusted workflow event metadata, not the artifact. Export the publication token only in this job. Use a workflow concurrency group such as `devroll-review-${{ github.repository }}-${{ github.event.pull_request.number }}-requirements` with `cancel-in-progress: false`. This serializes publishers across machines; the API adapter also serializes concurrent callers in one process and takes an exclusive local filesystem lease across processes. A crashed lease is never stolen by timeout; verify its recorded process is dead before operator cleanup. A failed publish can rerun this command against the same artifact without inference.

Head changes detected before writes return stale. The comment includes the exact reviewed SHA; because GitHub lacks conditional comment writes tied to the current PR head, a change during a write can still leave a clearly labeled older-head comment. The next run replaces it. The single marker-scoped comment must belong to the configured publisher login (default `github-actions[bot]`). Oversized reports fail publication with a bounded error while the full local report is retained. Checks remain neutral regardless of verdict. Use the gate job status for required CI.

For public forks, provision a runner whose inference proxy is isolated from other workloads.

For a PAT or GitHub App publisher, pass `--publisher-login` with the authenticated comment author login. The default is `github-actions[bot]`. The local lease is deliberately never stolen after a crash, including interruption before owner metadata is written; confirm no publisher is active before removing that lease.

The CLI preserves a named base ref as target-branch provenance. With SHA-only input it records `unknown` unless `--target-branch` or the Actions `GITHUB_BASE_REF` supplies the branch label; the reviewed commits remain separately pinned.
