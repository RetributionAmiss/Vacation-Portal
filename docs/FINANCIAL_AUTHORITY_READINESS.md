# Financial write readiness after PR #73

Sheets still accepts financial saves. Before switching authority, run scripts/audit_financial_actor_coverage.sql in a trusted operator session. Require exactly one result and current_actor_coverage_complete=true. The audit counts distinct non-null payer and recipient references on active payments and installments for the finalized rental. It does not enumerate every potential future payer.

The November 29 check found 16 referenced travelers, 15 without an active linked membership, and no linked ordinary traveler role among these actors. An organizer preview cannot verify traveler self-service.

Use verified sign-in and an organizer-approved trip/traveler binding for onboarding. Never use Planning As, display name, or device ID as proof of account ownership. Test create/edit/delete for the bound payer and confirmation for the bound reimbursement recipient; deny payer reassignment, other travelers and other trips. Require idempotent retries, concurrency checks, durable downstream Sheet backup and retirement of the competing Sheet write path before promoting primary writes.
