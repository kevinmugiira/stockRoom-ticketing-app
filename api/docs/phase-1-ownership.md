# Phase 1 module ownership and integration contracts

## Ownership record

No team ownership agreement or assigned-owner roster was present in the repository when this document was prepared. The current implementer is recorded as **Current implementer (Kevin, account/workspace owner)** only for the Ledger and Receiving work personally assigned in this task. Other owner names and the team's role split remain **pending confirmation**; this document does not claim that unverified assignments were agreed.

| Module | Owner | Responsibility | Key dependencies | Current status |
|---|---|---|---|---|
| Organisation | Pending team confirmation | Tenant, companies, sites, locations, staff and role administration | Shared tenant and membership schema; authentication | Models exist; administration workflow incomplete |
| Item master | Pending team confirmation | Styles, colours, sizes, SKUs, packs and search | Shared tenant, SKU, style and pack models | Core schema exists; product search/API incomplete |
| Ledger | Current implementer (Kevin) | Append-only movements, stock balance, source validation and reversals | Authentication, membership, sites, SKU, PostgreSQL | Service/API and integration coverage implemented; see traceability |
| Receiving | Current implementer (Kevin) | Purchase order receipt, partial quantities, over-receipt guard and receipt movements | Purchase orders, pack definitions, ledger, authentication | Service/API and transaction tests implemented; see traceability |
| Transfers | Pending team confirmation | Dispatch, in-transit quantities, receipt and shortfall closure | Ledger, sites, SKU, transfer models | Source validation/read-side in transit exist; transfer workflow incomplete |
| Counts | Pending team confirmation | Blind counts, approval and ledger adjustment | Ledger, sites, count models, role policy | Models/source validation exist; user workflow and BRD controls incomplete |
| Data loader | Pending team confirmation | Idempotent opening data import and reconciliation | Tenant, SKU, site, ledger | Import models/source validation exist; full loader incomplete |
| Live updates | Pending team confirmation | Notify clients of stock changes without refresh | Ledger events, Redis, BullMQ, Socket.io | Socket.IO server scaffold exists; authenticated tenant-scoped events incomplete |

## Shared contracts

- Every stock-changing operation must call the central `StockLedgerService`; modules must not maintain an authoritative mutable stock quantity or insert movement rows independently.
- Tenant scope comes from an authenticated active membership. A request body, query string or header cannot establish tenant/user/role identity.
- Site write permission is checked server-side against active `StaffSite` assignments. BRD read access permits staff to view stock across their tenant's sites; it does not grant write access there.
- Movement and source records must remain tenant-scoped and auditable with actor membership and database timestamp. Historical corrections use a new reversal movement.
- Reuse shared Tenant, Site, StaffMembership, Style, Sku, purchase, receipt, transfer, count and import models. Do not fork parallel identities or stock tables.
- Multi-row inventory changes use one PostgreSQL transaction. Acquire stable idempotency and stock-balance locks before checking state and writing movements.

## Role/permission decisions

BRD roles are Administrator, Godown In-charge, Merchandiser, Store Manager, Store Staff and Viewer. Receiving writes are currently restricted to Godown In-charge, consistent with the BRD role table's receiving responsibility. Broader permissions for purchase-order viewing and the exact roles allowed to approve manual adjustments need confirmation against the detailed organizational policy; no unverified role assignments are asserted here.
