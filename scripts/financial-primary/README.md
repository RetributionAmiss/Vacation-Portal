# Isolated financial write preview

Run from the repository root with Node 22 in a disposable checkout.

```sh
npm install --no-save --package-lock=false --ignore-scripts @electric-sql/pglite@0.3.14
node tests/financial_primary.mjs
```

The test creates an in-memory PostgreSQL database using the repository migrations, stub auth functions and synthetic identities. It skips the pgcrypto extension declaration because PostgreSQL provides gen_random_uuid. Sheets responses are simulated. No credentials, Apps Script or live database connection are required.

## Selection rehearsal

In a disposable database only, bind_preview_selection accepts a trusted copy of the selected cabin ID, Portal Stage, Final Voting Closed and both expected database versions. The portal considers voting closed when either the stage is Voting Closed or the flag is Yes. A rental status of Candidate is compatible with that rule. The fixture updates the trip stage, preserves the rental status and pins the active rental with its booking plan. A later trip or rental version change blocks new writes until reverified. This is a point-in-time test. It does not observe subsequent Sheet changes or replace a trusted selection sync.

Run the test with --export-fixture to emit synthetic backup rows on the first output line. For a connector-based storage test, place each row at sequence + 1 as literal strings in a new FinancialBackup tab. Compare each read-back cell to the emitted value, decode every snapshot, replay one row and confirm row count and values remain unchanged. Sequence gaps are expected after a rollback. This verifies storage separately from the worker's OAuth and HTTP transport.

## Boundaries

Keep preview.sql outside migrations. The function runs with invoker privileges and is private to the database test harness. No portal role receives execution or journal access. The test supplies auth.uid() through a fixture only. Never expose this fixture, accept client-selected identities, grant table writes or connect this script to the live portal.

The function accepts a request UUID and one replacement command. Use the same UUID and identical payload for a retry. Edits and deletes require the returned legacy id and version. All amounts are integer cents. Payment edits clear confirmation, including notes-only edits. The schedule determines the payee when present. Manual reimbursements require a booking traveler. Budget mutations are organizer-only for this prototype. See the test for payloads. Existing pricing and installment generation are untouched.

## Backup and recovery

runBackup accepts a trusted PostgreSQL client with autocommit, a dedicated spreadsheetId, getToken for short-lived access, onFailure for alerts and an AbortSignal. No process starts on import. Use a separate restricted test spreadsheet with an empty FinancialBackup tab, 26 columns and enough preallocated rows. Never point this worker at the operational workbook. Reserve row 1 for headings. Do not sort or delete rows, reset the journal sequence, or reuse the tab across database resets.

Every committed mutation queues a complete Payments and Budget snapshot with the existing shadow contract field order. Row number equals sequence plus one. Columns A to C contain sequence, UTC timestamp and chunk count. Join the indicated cells from D onward, decode base64 as UTF-8 JSON, and check the contract, trip, rental and record totals. Base64 is encoding only. Protect the sheet like the ledger. Use the highest verified sequence for recovery review regardless of delivery order. These snapshots do not restore membership, booking dependencies, history before the first write or database versions.

The worker verifies the echoed values before acknowledging. A lost response rewrites the same row. A stopped worker leaves a two-minute lease. Failures retry with capped backoff. Monitor pending count, oldest age and attempts. Oversize snapshots above 23 chunks or exhausted grid capacity need operator intervention. Never silently discard pending jobs.

## Before any production proposal

- Implement trusted ongoing selection synchronization and revocation, including reopened voting and changes in the selected cabin. Never infer finalization from the rental status alone.
- Verify all payer and recipient memberships, financial dependency fingerprints, existing Budget relationships and policy parity. Review confirmation reset behavior.
- Add a reviewed server authorization boundary, test real RLS and concurrent sessions, restrict competing direct and shadow writes, and integrate versioned reads and saves with the portal. Never expose database owner privileges to a client.
- Exercise a separate Sheets sandbox, including outages, capacity alerts, baseline export and a restore drill. Validate a single writer cutover and rollback plan. Require manual acceptance and separate production approval.
