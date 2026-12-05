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

The full component failure is `server/src/modules/agent/dialogue.test.ts:187`:
after decline and another Buy, confirmation returned `completed` but the stored
decisions were only `[decline]`, instead of `[decline, confirm]`. A focused pass
does not clear that full-suite failure or prove its cause. The application and
that test are outside this task's file ownership. The focused command used the
same pinned Compose checks service, a streamed checkout, locked installation,
contract generation and a fresh dependency volume/database.

Packaging and the whole-dialogue-file rerun are recorded separately after their
completion. Integration e2e, release build/publication/digests, rollout and Live
acceptance remain with their pipeline owners.
