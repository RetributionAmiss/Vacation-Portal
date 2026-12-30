# PR78 scheduled backup rehearsal

Only for the isolated staging project and its synthetic test spreadsheet. The SQL and Edge Function are staging source copies, outside the migration and deployment directories. The Apps Script uses a text extension to keep it out of the portal's clasp upload.

Run node tests/financial_timer.mjs from the repository root to exercise the simulated transport. The existing GitHub delivery covers sequences 5 through 7. This separate, opt-in timer only processes later staging edits.

1. In the dedicated sandbox spreadsheet open Extensions → Apps Script. Add the contents of staging-timer.gs.txt to an empty script file and run installPR78. Use only a trusted owner account. Spreadsheet editors can change a bound script. Do not share the workbook with additional editors while the timer runs.
2. Confirm the PR78 Timer tab displays a fingerprint and expiry. Only the fingerprint is public. The random bearer value stays in User Properties and is sent over HTTPS to the staging Edge Function. Never put it in a cell, log, or chat.
3. A staging operator must verify the owner initiated the request and approve the exact fingerprint in private.pr78_timer. Set the expiry no later than the displayed expiry and no more than 24 hours ahead. Never auto-approve changed fingerprints.
4. After pairing, verify last_poll advances. Test a synthetic edit, compare the entire decoded snapshot with the journal, and verify the lease clears and delivered_at is set. Recheck after a subsequent poll. Check the timer tab and journal for failures. There are no application email alerts.
5. Run stopPR78 to remove the installing user's trigger and key early. Also revoke the matching database registration for immediate server-side cutoff. At the 24-hour limit the next poll removes the trigger. No production scheduling or production data is included.

Rows are keyed by sequence plus one. Never sort, clear or reorder them. A read-back mismatch leaves the event pending. Stop on a collision and investigate the destination before editing it.
