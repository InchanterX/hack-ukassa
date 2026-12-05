# Offline T16 continuation handoff

The operator approved offline implementation and deterministic-adapter PostgreSQL
checks. Real MCP create_payment stays fail-closed; verified production mapping and
live evidence belong to separate unfinished T25. Discovery/read-only does not close
financial acceptance. All consent/current-version/Money/barrier/idempotency/recovery
and atomic settlement requirements remain mandatory.

This source snapshot includes already accepted main plus UNACCEPTED published work:
- T16 e86ea1cf10c0e4cd0126a2212cac8e432f15ad32: retain existing execution lease,
  one-use dispatch fence and begin/dispatch/recovery regressions. Verify/review the
  existing implementation; do not redevelop it or count its import as acceptance.
- T22 be68d57913ff00f05d7d51476d93f4e8db62fd37: continue this published source, not
  the stale API ee945811 head. Its saved successful check is historical aa392d2a.
  Run sh scripts/checks/run.sh packaging on the exact new head, preserve full stdout/
  stderr and the true exit. validate/component never substitute packaging. LB/stream
  failures are not code-test results. Ownership and all original packaging AC remain.

T20 is already accepted as b44ec61 and inherited from main. Do not merge its stale
768c8d89 task branch or reimplement accepted runtime code. T13 and widget are also
accepted and inherited. accepted-and-wip.json binds all 18 accepted merge SHAs and
checks to the baseline; original-frozen-task-plan.json retains all 24 original specs.
The additional accepted T03-q20 is recorded in provenance, not reintroduced as work.

The actual remaining DAG is root tasks.yaml, seven tasks. Their state in the new
run is pending/ready according to dependencies, never merged merely due to code
presence. Existing coverage entries for omitted accepted tasks resolve through the
original plan and accepted source provenance, not missing dependency placeholders.

Uncommitted/unpushed worker work after T22 LB failure is NOT verified by these
artifacts. Audit retained worker checkouts/history before stop/publication; preserve
any recovered work separately and rebuild/review if it changes this snapshot.

Frozen integration -> build -> deploy -> accept-release/Gate nodes, settings,
contexts, versions, input bindings and outputs are preserved exactly. Gate is not
authorized to accept missing financial Live evidence. Live remains not_verified.
The pipeline cannot be started from a stale preview: recheck parent/task/assignment/
check/branch facts, and regenerate/review after any relevant change, including stop.
