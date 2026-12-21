# StockRoom Phase 1 requirements traceability

Source: `Kashvi-BRD-v1.0.pdf` in the project owner's Downloads directory, read in full on 2026-12-15. The source PDF is not copied into the repository. IDs below refer to the BRD's numbered requirements and acceptance criteria. “Partial” means the present Ledger/Receiving scope does not implement the complete company-wide workflow.

| BRD requirement | Implementation and evidence | Tests | Result / remaining gap |
|---|---|---|---|
| R1 identity, role and site assignment | `AuthenticationService` resolves active User, Tenant, StaffMembership and active StaffSite records from PostgreSQL | `authentication.service.test.ts`; integrated login test | Partial: controlled account creation exists; user/membership administration workflow is outside these modules |
| R2 tenant-wide stock read, site-scoped actions | stock read sums all active tenant sites; ledger writes and receiving require assigned site | `stock-ledger.service.test.ts`; integration auth/stock flow | Implemented for the current stock and receiving API paths |
| R3 tenant isolation | authenticated tenant ID scopes repository queries and writes; foreign resources are hidden | repository and integration tenant tests | Implemented for current APIs; audit other future modules on integration |
| R4 prompt deactivation | each token request reloads active user, tenant and membership from DB | auth tests | Implemented for identity deactivation; staffing/admin endpoint is not implemented |
| R9/R10 audit and immutable movement history | actor membership and DB `createdAt` persist; API has no mutation routes; migration `20261214T2150_movement_audit_and_append_only` blocks DB UPDATE/DELETE/TRUNCATE; correction by reversal | route tests, PostgreSQL actor/timestamp test, catalog + transactional TRUNCATE probe | Implemented at API and trigger level. Owner/superuser can disable/drop guard; separate least-privilege runtime DB role remains recommended |
| R11 no negative stock | balance advisory lock, `SUM(quantityDelta)` and reject negative result | ledger service/repository tests | Implemented for paths using central ledger service |
| R12 stock card/running balance | tenant/site stock totals are returned from movement sums | integration stock-sum test | Partial: no paginated stock-card history with running balance yet |
| R13 concurrent entries | stable transaction-scoped balance advisory lock | `serializes fifty simultaneous stock entries for one SKU and site` in `stock-ledger.integration.test.ts` | Tested for 50 concurrent entries on one SKU/site; broader load/latency behaviour is not benchmarked |
| R14 purchase order details | existing purchase order models and receiving query | receiving tests | Partial: PO creation API/workflow is not part of this implementation |
| R15 partial receiving | posted receipt line sum defines received and outstanding; set packs expand to pieces | receiving integration tests | Implemented for receipt API |
| R16 no over-receipt | PO row and line locks precede posted-receipt sum; HTTP 409 on excess | receiving concurrency and overreceipt tests | Implemented for current receiving path |
| R17 challan and season per receipt line | challan on receipt, style season snapshot on receipt line | integration set/receipt tests | Implemented; supplier challan uniqueness is enforced by existing receipt constraint |
| R18-R20 transfers and shortfall closure | ledger source checks and stock endpoint in-transit sum | source validation tests | Partial: no transfer create/dispatch/receive/shortfall workflow API |
| R23-R26 counts, blind counts, approvals and thresholds | count source validation requires approval and exact delta | source validation tests | Partial: count creation, blind-entry UX, approval policy/thresholds are not implemented |
| R27-R30 set pack definition, receipt conversion, transfer/break/rebuild | PackDefinition/PackComponent reused; receipt expands each component ratio into pieces | 1-2-2-2-1 receiving integration test | Partial: set receiving supported; transfer set controls, breaking and rebuild are not implemented |
| R31-R37 holds/reservations | existing schema only | none in this scope | Not implemented: hold reservation and transfer/count exclusions remain outstanding |
| R38-R40 opening stock import | import models and ledger source validation exist | repository integration tests | Partial: full mapping/preview/idempotent import workflow not implemented |
| BRD role matrix | server-side active role and site resolution; receiving restricted to Godown In-charge | auth/route integration tests | Partial: full per-operation policy matrix needs product-owner confirmation and implementation for remaining modules |
| Password security / server-side access | scrypt password hashes; signed short-lived HMAC bearer; no client-supplied actor accepted | authentication unit and integration tests | Implemented for login/actor resolution; rate limiting and revocation are remaining hardening |
| Health and live update expectations | `/api/health` and `/api/v1/health` check PostgreSQL and Redis; Socket.IO scaffold exists | server route code | Partial: live tenant-scoped stock events are not implemented |
| Restore demo / lookup <=1s | not established by current tests or runtime evidence | none | Not verified; requires restore and item-search benchmark evidence |

## Explicit ambiguities and assumptions

- BRD names business roles but does not fully specify endpoint-by-endpoint viewing/approval rights. Current implementation uses the explicit receiver role (Godown In-charge) for receiving and limits writes to assigned sites; other write policies remain pending confirmation.
- The BRD says over-receipt is refused and the user task resolves this as HTTP 409. No silent tolerance or excess-receipt rule is introduced.
- Transfer shortfall disposition and closure are required by BRD but the current schema/workflow is not sufficient to infer a final status policy. They remain unimplemented rather than guessed.
- The BRD asks for live updates but does not specify event payload/version/replay guarantees. No unauthenticated broadcast is added.
- The existing PO status enum implies receipts should start from APPROVED and then PARTIALLY_RECEIVED. New receipt posting rejects DRAFT/CANCELLED; the BRD does not explicitly state this gate, so confirm it with the business owner.
