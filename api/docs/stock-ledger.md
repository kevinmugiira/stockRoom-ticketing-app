# Stock movement ledger

## Source support and quantity rules

| Source reference | Movement type | Stored reference | Quantity rule | Status |
|---|---|---|---|---|
| Purchase receipt | `PURCHASE_RECEIPT` | `GoodsReceiptLine.id` | Positive; equals `quantityPieces`; parent receipt must be `POSTED` | Implemented |
| Transfer dispatch | `TRANSFER_DISPATCH` | `StockTransferLine.id` | Negative; absolute value equals `quantityDispatched`; source site | Implemented |
| Transfer receipt | `TRANSFER_RECEIPT` | `StockTransferLine.id` | Positive; equals `quantityReceived`; destination site; dispatch must exist | Implemented, including receipt smaller than dispatch |
| Count approval | `COUNT_ADJUSTMENT` | `StockCountLine.id` | `countedQuantity - systemQuantityAtStart`; non-zero; approved count | Implemented |
| Opening import | `OPENING_STOCK` | `OpeningStockImportRow.id` | Positive; equals `resolvedPieces`; parent import must be `POSTED` | Implemented |
| Reversal | `REVERSAL` | Original `Movement.id` | Exact opposite of original; same tenant, SKU, and site | Implemented as a new row |
| Manual adjustment | `MANUAL_ADJUSTMENT` | `StockAdjustment.id` | Non-zero; equals the approved adjustment quantity; same tenant, SKU and site | Implemented for approved rows; status moves to `POSTED` atomically with the movement |
| Daily sold entry | — | — | — | Deferred; rejected because sales source integration is not implemented |

Repository validation checks tenant ownership and source records before insert. PostgreSQL `Int` quantities and IDs are limited to signed 32-bit range; IDs must be positive. Zero/fractional quantities and wrong movement directions are rejected.

## Idempotency, locking, and duplicate protection

The service locks `(tenantId, idempotencyKey)` before looking up a prior request. A matching fingerprint returns the original movement; reusing a key with a different fingerprint raises `IDEMPOTENCY_KEY_REUSED`. The fingerprint includes the actor user ID, so a retry by a different user conflicts even when the stock request is otherwise identical. Replay calculates `onHand` from the current ledger sum, not the historical balance at the time of the original request.

Before calculating stock, the service locks the stable `(tenantId, skuId, siteId)` advisory-lock key. It then reads `COALESCE(SUM(quantityDelta), 0)` and appends under that lock. The ledger sum is the only authoritative on-hand value; no mutable stock counter is maintained.

Application source checks provide clear duplicate errors. Five PostgreSQL partial unique indexes are installed for purchase receipt lines, opening import rows, transfer line plus movement type, count lines, and reversal originals. Existing public data was checked for duplicates before applying them; all checks returned zero rows.

The `StockAdjustment` record must be `APPROVED`, have an approver and approval timestamp, match the movement tenant/SKU/site/quantity, and not already be posted. The repository locks the adjustment row, inserts the movement, then marks the adjustment `POSTED` in the same transaction. The requester and approver must resolve to same-tenant staff memberships; the active authenticated actor must be the approver. A second request with another idempotency key is rejected after the source has been posted.

The model contains request, approval and audit fields, but this repository has no adjustment request/approval route or service that transitions a request to `APPROVED` and calls the ledger. That workflow must invoke the ledger after approval. The transaction above completes posting once that caller exists. A separate sixth partial unique index on `(tenantId, sourceId)` for `sourceType = 'MANUAL_ADJUSTMENT'` would additionally protect against direct SQL or future code paths that bypass the row lock/status transition; it is not part of the five ledger indexes and should be proposed as a separate migration.

## Reversals and append-only behavior

Corrections create a reversal movement; the original row is not edited. A reversal must target an existing same-tenant/SKU/site movement, have the exact opposite quantity, and cannot target a reversal or an already-reversed movement. The reversal unique index protects concurrent attempts.

The API/repository exposes append and read operations only; no movement update/delete route is defined. Migration `20261214T2150_movement_audit_and_append_only` installs a PostgreSQL row trigger rejecting UPDATE/DELETE and a statement trigger rejecting TRUNCATE. A safe transactional probe against Docker PostgreSQL confirmed TRUNCATE is rejected with SQLSTATE `55000` and rolled back. This protects ordinary SQL paths under the current owner connection. A database owner/superuser can still disable or drop triggers, so production should use a separate least-privilege runtime role that cannot alter the table, trigger or function; migrations should keep using the owner role.

## Unit tests

From `api/`:

```powershell
npm test
npm run build
```

The service tests use an in-memory repository. Repository tests use a query-recording PostgreSQL client double to verify SQL mappings, quantity boundaries, source checks, unsupported sources, and unique-violation translation. They do not replace the integration tests below.

## Original ledger acceptance evidence

| Criterion | Result | Evidence |
|---|---|---|
| Persisted movements sum to stock on hand, scoped by tenant/SKU/site | PASS | `sums persisted positive and negative movements through the HTTP on-hand endpoint and persists actor timestamp` in `src/test/stock-ledger.integration.test.ts` inserts +10, +5, -3, verifies HTTP on-hand 12, excludes a tenant 2 row at the same scope, and verifies another site returns 0. |
| No movement update/delete route; mutation attempts leave state unchanged | PASS | `movement update, partial update and delete requests are absent and leave stock unchanged` in `src/test/api.routes.test.ts` sends PUT, PATCH, DELETE; each is 404 and before/after balance is unchanged. Migration 2150 adds DB triggers for UPDATE/DELETE/TRUNCATE; live PostgreSQL catalog and rollback probe verified the guards. |
| Movement persists authenticated actor membership and timestamp | PASS | The first integration test above reads the PostgreSQL row and checks `actorMembershipId` 8 and a valid `createdAt` timestamp. |

The 50-entry concurrency acceptance passed: `serializes fifty simultaneous stock entries for one SKU and site` in `src/test/stock-ledger.integration.test.ts` persisted all 50 movements and verified the sum increased by 50.

The HTTP route factory requires an injected trusted actor resolver. `src/index.ts` now wires the signed Bearer authentication service, which reloads active user/tenant/membership and site assignments per request. Login requires a configured `AUTH_TOKEN_SECRET`; the bootstrap-user CLI is create-only and requires explicit environment confirmation. Movement immutability is enforced by API routes and database triggers; a privileged owner/superuser can still disable or drop those triggers.

## Docker PostgreSQL integration tests

The integration suite is opt-in. It uses `DATABASE_URL` from `api/.env` (or `STOCK_LEDGER_TEST_DATABASE_URL`) and creates a random schema named `stock_ledger_it_*`. It clones only the ledger/source tables into that schema, adds the five partial unique indexes to that isolated schema, uses test-owned fixtures, then drops only that schema. It never truncates or deletes records in `public`.

After confirming Docker PostgreSQL is running and the intended Prisma migration is applied, run from `api/`:

```powershell
$env:STOCK_LEDGER_TEST_ALLOW_ISOLATED_SCHEMA = '1'
npm run test:integration
Remove-Item Env:STOCK_LEDGER_TEST_ALLOW_ISOLATED_SCHEMA
```

If no explicit test URL is supplied, the suite reads the project's configured `DATABASE_URL` without printing it. The suite checks persistence and `SUM`, invalid and duplicate sources, PostgreSQL unique-index enforcement, idempotent replay, partial transfer receipt, append-only reversal behavior, transaction rollback, concurrent balance updates, and fifty simultaneous entries on one SKU/site. Public migration verification is performed separately with `prisma migration status`, `prisma db verify`, and a catalog query for indexes/triggers.

## Prisma 8 migration workflow

The project uses Prisma 8 migration packages under `migrations/app/`; do not use Prisma 7 `migrate` commands. Partial unique indexes and the actor audit index are declared in `src/prisma/schema.prisma`. Migration `20261214T2132_receiving_idempotency_set_audit` adds receipt idempotency/fingerprint columns, receipt-line season snapshot and a partial unique key. Migration `20261214T2150_movement_audit_and_append_only` adds the actor/time index and append-only triggers (custom DDL is required because the contract has no trigger primitive). Both are applied. With `DATABASE_URL` configured by `prisma.config.ts`, use:

```powershell
npx prisma contract emit
npx prisma migration status
npx prisma migration plan --name <change_name>
npx prisma migration show <migration-directory>
npx prisma db migrate --show
npx prisma db migrate
npx prisma migration status
```

Review generated operations and SQL before applying. Do not apply a plan if status reports duplicate source rows, an unexpected contract origin, destructive operations, or an unrelated schema diff. Verify migration status and contract with `npx prisma migration status` and `npx prisma db verify`; query `pg_indexes`/`pg_trigger` for public index and trigger definitions. Never use database reset, drop, truncate, or global cleanup commands for this feature.
