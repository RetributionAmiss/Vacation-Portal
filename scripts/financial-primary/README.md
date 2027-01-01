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

## Rehearse the write controls

The same test command runs controls.sql in the disposable cluster after the baseline tests. All control and write functions are private and owner-only. The fixture starts with Sheets selected at epoch 0. An epoch is the version of the authority setting. Every transition increments it, including a return to a previously selected source.

1. Pause the current writer by moving to `frozen` with the expected epoch. The control row serializes transitions with writes. A stale request must refresh its state before another attempt.
2. Drain the backup queue and reconcile the operational workbook against the latest delivered snapshot. The fixture reads the simulated FinancialBackup row at sequence + 1 and supplies its raw string cells alongside the sequence. The database reconstructs the row from the latest acknowledged journal entry and requires an exact match before either writer can resume. The comparison covers the sequence, UTC timestamp, chunk count and ordered base64 payload. Missing or extra cells fail the check. Freezing requires no backup.

   The simulator uses an in-memory workbook. A trusted operator still needs to read the correct workbook directly and compare all five operational tabs. A supplied row cannot prove its origin or prevent subsequent edits. PostgreSQL cannot stop Apps Script.
3. Moving to `primary` additionally requires a verified selection and active account coverage. Every command checks the current epoch, verified account, membership and command permissions. New payers and recipients must also have coverage.
4. To roll back, freeze again, reconcile committed changes and pass the newly verified sequence when selecting `sheets`. Missing account coverage does not prevent rollback. If reconciliation fails, stay frozen. Preserve outstanding request IDs and check receipts before retrying. Never submit a timed-out payment to the other writer automatically.

This tests the database side only. There is no client endpoint, operational workbook lock or automatic failover. Production activation still requires the independent checks above.

## Coordinate Sheets operations during a freeze

The isolated organizer exercise uses a second PostgreSQL connection and the repository's saveBudget function with an in-memory storage adapter. No Google account, spreadsheet or portal session is used. This exercises the handoff protocol. It does not install guards in deployed Apps Script.

- Reserve a unique request ID under the same control lock used by primary writes and handoffs. Commit that reservation on a dedicated autocommit connection **before** calling a trusted handler. Never wrap the external call in a database transaction.
- Both writers reject IDs already handled by the other. If a response is missing, keep the request unresolved. A freeze can still start, but neither writer can resume until all outstanding requests are resolved.
- Check the persisted row and confirm the original invocation has stopped. Record the same request, actor, epoch, method and JSON values with an outcome of applied or absent. A timeout alone proves neither. A confirmed absence retires the ID. Recovery with an unavailable original organizer remains an operator escalation.
- After an applied result, synchronize the Sheet change, capture and deliver a new snapshot, then verify workbook parity before requesting a handoff. The sequence check enforces ordering. It cannot verify the external workbook itself.

The test checks denial for ten financial operations while primary is selected. Only Budget save uses a real Apps Script entry point in the fixture. Before live use, integrate every financial entry point, including confirmation, installment generation and generic Budget deletion, preserve server-side actor authorization and cover all other writers. Direct spreadsheet edits bypass these controls. Never put credentials or session tokens in reservation payloads.

## Apps Script financial endpoint guard

Leave the script property `FINANCIAL_SHEET_WRITER_V1` unset. The client accepts legacy mode and pins a versioned Sheets session to the epoch in the initial page. The private transition helper has no browser entry point. Do not enable it on the live portal or edit the property manually.

The six booking and payment mutations, confirmation, installment generation, Budget save and Budget deletion check the property while holding the shared script lock. Pending spreadsheet operations flush before lock release. This adds serialization to confirmation and installment generation even in legacy mode. Other planner operations keep their existing lock behavior.

- Missing property preserves current clients. Malformed state fails closed.
- A frozen version blocks all ten entry points, including cached retries. A waiting operation reads the state after acquiring the lock.
- A versioned Sheets state accepts only an exact numeric financialEpoch on the request. Budget deletion takes the version as its third argument. Existing authorization checks still apply.
- The private transition helper compares the current epoch and increments it under the same lock. It only allows switching between frozen and Sheets, starting with a freeze. Never clear the property to resume writes after a freeze.

Run `node tests/financial_endpoint_guards.test.js` to exercise Apps Script functions with a synthetic script lock, properties, cache and workbook. This local guard does not contact PostgreSQL, create request reservations or establish workbook parity. Before activation, a trusted coordinator must drain both writers, verify reconciliation and coordinate the independent versions. Preview validation of the complete client and explicit activation remain outstanding. Older deployments and direct workbook changes bypass this guard.

## Financial client checks

Check status reads the server mode and version only. It never changes the writer, refreshes a ledger or resubmits a save. A changed version requires reopening the portal. The server remains responsible for enforcing the current mode and permissions. Keep the writer property unset in production.

Run `node tests/financial_client.test.js` for client and transport checks. For an isolated preview, verify the banner on Money, Payments and Budget, including on mobile. Pause the preview after opening a draft and confirm that stale saves roll back. Reopen before testing the next version.

The payment queue retries once only after the exact pre-write lock timeout, using the same request ID and payload for a new payment, new installment or version-checked mutation. Budget writes lack record versions and are never replayed automatically. Confirmations and batch generation also require manual review after errors. After a lost reply, compare the latest records before attempting another entry.

## Compare the five operational tabs

Use a trusted read-only session. Capture the complete used ranges of Booking Plans,
Payment Shares, Payment Schedule, Payments and Budget together, including headers.
Read unformatted values with numeric date serials. Run workbook.sql once against
the same trip, then repeat the workbook capture. Check the workbook identity, grid
bounds and timezone before using the results. Do not commit or log the inputs.

Pipe one private JSON object into `node scripts/financial-primary/workbook.cjs`.
Supply `timeZone` from workbook metadata, `before` and `after` keyed by the exact tab
names with row arrays, and `records` containing the SQL result array. The command
returns counts and mismatch categories. Any nonzero exit, partial read or stale
capture blocks release. Missing confirmation columns on a 12-column Payments
sheet are compared as blanks. Timestamps use New York wall time at millisecond
precision. This cannot distinguish the repeated hour when daylight saving ends.

This compares the five tab projections for the finalized cabin and trip Budget.
It does not validate unrelated tables, authenticate the source of a capture or
lock either system. Run it again under a coordinated freeze before any handoff.
The backup readback and account coverage checks are separate requirements.
