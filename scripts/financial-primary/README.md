# Financial migration rehearsal

Keep Sheets as the financial write source. This directory contains a local exercise and one read-only operator check. No portal setting, authorization grant, scheduled task or deployed migration changes.

## Reproduce the exercise

Use Node 22, npm, OpenSSL and PostgreSQL 16 or 17 as a non-root user. From the repository root run

```sh
export PATH="$(pg_config --bindir):$PATH"
npm ci --prefix scripts/financial-primary --ignore-scripts --no-audit --no-fund
bash scripts/financial-primary/test.sh
```

The runner creates a new password-protected cluster on loopback port 55480 and removes it on exit. Leave that port free. Test identities are synthetic. The database owner runs the fixture and simulates user IDs. The backup transport is a test double. Never run candidate.sql, preview.sql or test.mjs against a shared database. The fixture includes destructive recovery tests.

- PR #72 supplies the rules for checking trip selection, booking dependencies and stale versions. Keep the current main branch's dependency migration and portal checks.
- PR #74 supplies the payer and recipient coverage check. The audit also checks active profiles and verified account status. Keep #79's explicit acceptance flow.
- PR #78 supplies the isolated payment and Budget commands. Store per-actor retries separately from the v2 journal. The local snapshot includes referenced traveler keys for recovery. Check duplicate requests and stale updates on two concurrent PostgreSQL connections, then restore all seven tables from the simulated spreadsheet row. A restore assumes the same trip, rental and traveler identities. It does not recover authentication, historical receipts or timer configuration.

## Operator check

Run only readiness.sql in a trusted read-only session. Require one result, one active booking plan, nonzero financial actors, no missing access, no pending backups and an exact backup match. Missing scope, SQL errors or any failed condition block promotion. This comparison uses the latest acknowledged journal entry. Independently verify the actual spreadsheet payload and compare the five operational tabs against a fresh database snapshot before any switch.

Passing these checks alone does not authorize a switch. Require verified selection, payment actor coverage, reviewed server-side authorization, equivalent booking and installment writes, a tested rollback, retirement of competing Sheet writers and explicit release approval. An organizer cannot stand in for a traveler's account. The private prototype must never be exposed as a client RPC.
