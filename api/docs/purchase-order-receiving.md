# Purchase order receiving

The BRD (R15–R17) treats partial receipts as normal, refuses over-receipts, and requires challan/season traceability. The code accepts only APPROVED or PARTIALLY_RECEIVED purchase orders for new receipt requests. This status restriction follows the existing lifecycle; idempotent replays are resolved first and still return the original receipt.

## Endpoints and authentication

All operations require `Authorization: Bearer <accessToken>` from `POST /api/v1/auth/login`. The tenant and actor are resolved from the signed token and active database membership. Only `GODOWN_IN_CHARGE` may post receiving; the PO's site must be assigned to that membership.

```text
GET  /api/purchase-orders/:purchaseOrderId
POST /api/purchase-orders/:purchaseOrderId/receipts
POST /api/v1/receipts
```

The BRD-compatible receipt endpoint accepts the PO ID in the body:

```json
{
  "purchaseOrderId": "140",
  "challanNumber": "CH-1042",
  "idempotencyKey": "warehouse-receipt-1042",
  "lines": [{ "purchaseOrderLineId": "141", "skuId": "2", "quantityPieces": 3 }]
}
```

For set packs, provide `sets` entries with `packDefinitionId` and positive whole `quantitySets`; the active pack definition expands into component SKU pieces using its existing ratio. The expanded SKU quantities must correspond to lines on the order. Each receipt line snapshots the Style season and pack/set details. The 1-2-2-2-1 example produces eight piece movements for one set. Set transfers/breaking/rebuild remain outside this API.

## Quantity calculation and result

For each purchase order line, the source of truth is posted receipt lines:

```text
quantityReceived = SUM(GoodsReceiptLine.quantityPieces for POSTED receipts)
quantityOutstanding = quantityOrdered - quantityReceived
```

Draft/voided receipts do not contribute. There is no mutable received counter on PurchaseOrderLine. An order of 5 receiving 3 returns `newlyReceived=3`, `quantityReceived=3`, `quantityOutstanding=2`. Another 3 returns HTTP 409 `OVER_RECEIPT`; exactly 2 succeeds and leaves 0 outstanding. Zero, negative, fractional and out-of-range quantities fail validation.

## Atomicity, concurrency and ledger

The service acquires the tenant/request idempotency advisory lock, locks the order, then locks affected purchase order lines in ascending ID order before summing prior posted receipts. The order lock also serializes multi-line requests for that PO. It then inserts the GoodsReceipt and GoodsReceiptLines and calls the central `StockLedgerService` in the same transaction. Each positive `PURCHASE_RECEIPT` movement references its GoodsReceiptLine ID, parent receipt site, active actor membership, and database timestamp. The balance remains `SUM(Movement.quantityDelta)`.

Any failed validation, over-receipt, ledger insert or commit rolls back the receipt header, lines, status transition and movement rows together. Order status becomes PARTIALLY_RECEIVED or RECEIVED according to all posted line totals, within the same transaction.

## Idempotency

`GoodsReceipt` stores the tenant idempotency key and request fingerprint, with a partial unique index. Same key and same actor/request returns the original receipt result without new rows; same key with changed request returns conflict. The request lock and unique index protect concurrent retries. The fingerprint includes actor user ID, so a retry made by another user conflicts. Replayed result quantities are the historical quantities at that receipt, not a fresh current order balance.

## Tests and migration

`src/test/stock-ledger.integration.test.ts` covers partial/over/exact remainder, tenant/site/SKU validation, concurrent receipt requests, rollback, authenticated HTTP receipt flow, idempotent replay/conflict, set ratio expansion, season snapshot, status transition and on-hand movement sums. `src/test/api.routes.test.ts` covers HTTP conflict behavior.

Run from `api/`:

```powershell
npm run build
npm test
$env:STOCK_LEDGER_TEST_ALLOW_ISOLATED_SCHEMA = '1'
npm run test:integration
Remove-Item Env:STOCK_LEDGER_TEST_ALLOW_ISOLATED_SCHEMA
```

The integration suite uses a random isolated schema and removes only that schema. Receiving adds `GoodsReceipt.idempotencyKey`, `GoodsReceipt.requestFingerprint`, `GoodsReceiptLine.season`, and the partial unique index `GoodsReceipt_tenant_idempotency_unique`; migration `20261214T2132_receiving_idempotency_set_audit` must be reviewed and applied through the installed Prisma 8 workflow before integration tests can clone the schema.
