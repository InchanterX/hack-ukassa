# S5 attempt-2 local preparation evidence

Date: 2026-12-06 UTC. These observations validate local source and prepared instructions. They do not establish Helm install/upgrade, initial migration behavior, rendered browser acceptance, Live generation/dialogue, actual payment MCP, public TLS or Loki collection.

The assigned checks ran from source `8e7acdb52b0698e92b64826e7affd6adcb926308`, before subsequent evidence-only corrections. Application/build/test source is unchanged from baseline `b1925edaa9a773ee3aa40804cbc47b9f27bc91c2`. [Source](local-attempt2/source.txt), [Docker/Compose versions](local-attempt2/tools.txt). The check scripts stream repository archives into their pinned containers; no host compiler or browser result is claimed.

| Executed command / observation | Actual outcome | Portable evidence |
| --- | --- | --- |
| `sh scripts/checks/run.sh validate` | pass, exit 0; build/type/schema checks | [exit](local-attempt2/validate.exit), [reviewed stdout/stderr](local-attempt2/validate.stdout-stderr.log.gz) |
| `sh scripts/checks/run.sh component` | pass, exit 0; 48 files / 1086 tests; 600.71s, Fastify deprecation warnings | [exit](local-attempt2/component.exit), [reviewed stdout/stderr](local-attempt2/component.stdout-stderr.log.gz) |
| `sh -n docs/evidence/live/fresh-migrations.sh` | pass, exit 0; shell syntax only | [script](fresh-migrations.sh) |
| Extract coordinator JS from script; pinned inventory Node 24.11.1 image `node --check /tmp/ukassa-s5-gate.mjs` | pass, exit 0; JavaScript syntax only | Coordinator is embedded in the script; no PostgreSQL connection made |
| Extract script Job function/post-renderer; pinned inventory `alpine/k8s:1.32.3` Helm/yq/jq offline render | pass, exit 0 after correction below | Chart render accepted; post-renderer changes only app replica count; migration Job retains actual image/env/Secret refs/resources/security/command; gate command and Kubernetes List JSON valid. No cluster connection |
| Matrix/file/anchor/ownership/archive inspection | pass, exit 0 on completed evidence set | All R01–R36 once, six groups, R04 blocked and 35 not_verified; 66 available relative file/scenario-anchor links resolve; changed/new paths owned; archive SHA-256/exits and lossless contents verified |

The first offline migration render failed at setup: chart schema rejects `replicas=0` (`Must be greater than or equal to 1`). This was a defect in the prepared command, not a behavioral application-test RED. The corrected [scenario](migrations.md) passes `replicas=1` through schema validation and applies a recorded test-only Helm post-renderer that changes just the rendered app replica count to zero before install. Offline verification reversed that one field and compared JSON for every rendered document with the unmodified render: equal. This preserves a genuinely empty initial schema for the later contention experiment. It does not claim that Jobs/migrations ran.

[Archive checksums](local-attempt2/checksums.sha256) cover both lossless logs, exit files, source and tool versions. Verify from that directory with `sha256sum -c checksums.sha256`; inspect logs with `gzip -dc <file>.log.gz`.

Review archived diagnostics before sharing; these runs used deterministic synthetic tests and no Live provider credentials. Log contents retain test names and Fastify deprecation warnings. Full local check results do not close R04/Q1, T21 integration e2e, T23 final-source packaging, or any mandatory public/Live observation. Build/deploy retain publication/digest/rollout ownership.
