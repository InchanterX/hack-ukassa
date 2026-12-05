# Continued-source verification, attempt 2

Checked source and tool versions are in `source.txt`. The archives retain full
combined stdout/stderr, verified by lossless decompression comparison. Each
`.exit` records the true exit returned by the execution tool. No assertion,
timeout, seed or application code was changed.

| Command | Exit | Observed result |
| --- | --- | --- |
| `sh scripts/checks/run.sh validate` | 0 | Contract generation, typechecks, all workspace builds and schema compilation passed. |
| `sh scripts/checks/run.sh component` | 1 | 47 files passed, 1 failed; 1,085 tests passed, 1 failed. |
| `npx --no-install vitest run server/src/modules/agent/dialogue.test.ts -t "Buy prepares only"` | 0 | The failed consent case passed in isolation; 74 other cases were filtered. |
| `npx --no-install vitest run server/src/modules/agent/dialogue.test.ts` | 1 | 74 tests passed, 1 failed at line 453; the original line-187 case passed. |
| `sh scripts/checks/run.sh packaging` | 0 | All independent packaging phases and disposable cleanup passed. |
| Pinned Playwright `docker pull` | 0 | MCR connectivity recovered; the exact inventoried image was pulled successfully. |

The full component failure is `server/src/modules/agent/dialogue.test.ts:187`:
after decline and another Buy, confirmation returned `completed` but the stored
decisions were only `[decline]`, instead of `[decline, confirm]`. A focused pass
does not clear that full-suite failure or prove its cause. The application and
that test are outside this task's file ownership. The focused command used the
same pinned Compose checks service, a streamed checkout, locked installation,
contract generation and a fresh dependency volume/database.

The whole-file rerun failed at `server/src/modules/agent/dialogue.test.ts:453`
in the unresolved soup/bread request case. Buy returned `completed` instead of
`stopped` with `composition_ambiguous`. These two observed failures remain
unresolved; neither rerun is a replacement for a passing full component check.
Both reruns used the same container setup described above, without test changes.

Packaging passed 9 files / 19 focused tests; Helm lint/template for A/B and all
internal/external DB/Redis combinations; invalid mode diagnostics; deterministic
base/demo rendering, kustomize and strict Kubernetes 1.32.3 schemas; both clean
Dockerfile builds; packaged imports, non-root/8080/revision checks and saved-layer
credential-pattern scans; isolated Compose health, migration completion/rerun,
UI/API/authenticated MCP and four fixture roles with checkout unavailable;
Node rejection of the untrusted CA followed by trusted HTTPS readiness; Chromium
verified TLS/rendered UI/same-origin API; and app shutdown with exit 0.

After cleanup, queries by Compose project label
`ukassa-packaging-tmp-qfcibphj1q` returned no containers, volumes or networks.
The local app/fixture tags and OCI revision labels used the source in `source.txt`.
All source archives/build inputs were captured before this evidence-only addition.
No release digest or deployment is claimed. Integration e2e, final build/push and
registry digests, rollout and Live acceptance remain with their pipeline owners;
T23 must repeat against integrated feature source.

Run `sha256sum -c dev/checks/verification/attempt2/checksums.sha256` from the
repository root to verify the compressed logs. The original host logs were
`/tmp/ukassa-<check>-attempt2.log`; committed gzip archives are the portable copies.
