// @ts-ignore Node.js test runner types may not be configured in this project.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Pool, PoolClient } from 'pg';
import { PostgresStockLedgerRepository } from '../adapters/postgres/postgres-stock-ledger.repository.js';
import type { AppendStockMovementInput } from '../modules/stock-movements/stock-ledger.port.js';
import { StockLedgerError, UnsupportedMovementSourceError } from '../modules/stock-movements/stock-ledger.errors.js';

type QueryCall = { sql: string; values: unknown[] };

function repositoryHarness(options: { sourceRowCount?: number; duplicate?: boolean; insertError?: unknown } = {}) {
    const calls: QueryCall[] = [];
    const client = {
        query: async (sqlOrConfig: string | { text: string }, values: unknown[] = []) => {
            const sql = typeof sqlOrConfig === 'string' ? sqlOrConfig : sqlOrConfig.text;
            calls.push({ sql, values });
            if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
                return { rows: [], rowCount: null };
            }
            if (sql.includes('SELECT EXISTS')) {
                return { rows: [{ exists: options.duplicate ?? false }], rowCount: 1 };
            }
            if (sql.includes('FROM "StaffMembership"')) {
                return { rows: [{ id: 8 }], rowCount: 1 };
            }
            if (sql.includes('INSERT INTO "Movement"')) {
                if (options.insertError) throw options.insertError;
                return {
                    rows: [{
                        id: 91,
                        tenantId: values[0],
                        skuId: values[1],
                        siteId: values[2],
                        quantityDelta: values[4],
                        type: values[5],
                        sourceType: values[6],
                        sourceId: values[7],
                        transferLineId: values[8],
                        countLineId: values[9],
                        reversalOfId: values[10],
                        reason: values[11],
                        idempotencyKey: values[12],
                        requestFingerprint: values[13],
                        createdAt: new Date(),
                    }],
                    rowCount: 1,
                };
            }
            return { rows: options.sourceRowCount === 0 ? [] : [{ id: 15 }], rowCount: options.sourceRowCount ?? 1 };
        },
        release: () => {},
    };
    const pool = { connect: async () => client } as unknown as Pool;
    return { repository: new PostgresStockLedgerRepository(pool), calls };
}

const baseInput: AppendStockMovementInput = {
    tenantId: '1', skuId: '2', siteId: '3', actorUserId: '4',
    quantityDelta: 5,
    reference: { type: 'PURCHASE_RECEIPT', id: '6' },
    reason: 'test', idempotencyKey: 'key-1', requestFingerprint: 'fingerprint',
};

async function append(input: AppendStockMovementInput, options: Parameters<typeof repositoryHarness>[0] = {}) {
    const harness = repositoryHarness(options);
    await harness.repository.transaction((tx) => tx.appendMovement(input));
    return harness;
}

test('purchase receipt validation joins the parent site and passes quantity as parameter five', async () => {
    const harness = await append(baseInput);
    const source = harness.calls.find((call) => call.sql.includes('FROM "GoodsReceiptLine"'))!;
    assert.match(source.sql, /gr\."siteId" = \$4/);
    assert.match(source.sql, /gr\."status" = 'POSTED'/);
    assert.match(source.sql, /grl\."quantityPieces" = \$5/);
    assert.doesNotMatch(source.sql, /grl\."siteId"/);
    assert.equal(source.values[4], 5);
});

test('invalid, unposted, mismatched, or already used receipt lines do not insert', async () => {
    for (const options of [{ sourceRowCount: 0 }, { duplicate: true }]) {
        const harness = repositoryHarness(options);
        await assert.rejects(
            harness.repository.transaction((tx) => tx.appendMovement(baseInput)),
            StockLedgerError,
        );
        assert.equal(harness.calls.some((call) => call.sql.includes('INSERT INTO "Movement"')), false);
    }
    await assert.rejects(append({ ...baseInput, quantityDelta: -5 }), StockLedgerError);
});

test('transfer dispatch and receipt validate their independent quantities and sites', async () => {
    const dispatch = await append({
        ...baseInput,
        quantityDelta: -10,
        reference: { type: 'TRANSFER_DISPATCH', id: '7' },
    });
    const dispatchSql = dispatch.calls.find((call) => call.sql.includes('FROM "StockTransferLine"'))!;
    assert.match(dispatchSql.sql, /"fromSiteId"/);
    assert.match(dispatchSql.sql, /quantityDispatched.*ABS\(\$5::bigint\)/);
    assert.equal(dispatchSql.values[4], -10);

    const receipt = await append({
        ...baseInput,
        quantityDelta: 7,
        siteId: '9',
        reference: { type: 'TRANSFER_RECEIPT', id: '7' },
    });
    const receiptSql = receipt.calls.find((call) => call.sql.includes('FROM "StockTransferLine"'))!;
    assert.match(receiptSql.sql, /"toSiteId"/);
    assert.match(receiptSql.sql, /"quantityReceived" = \$5/);
    assert.match(receiptSql.sql, /dispatch\."type" = 'TRANSFER_DISPATCH'/);
    assert.doesNotMatch(receiptSql.sql, /quantityReceived.*quantityDispatched/);
});

test('count movement compares the exact approved count difference', async () => {
    const harness = await append({
        ...baseInput,
        quantityDelta: -2,
        reference: { type: 'COUNT_APPROVAL', id: '8' },
    });
    const source = harness.calls.find((call) => call.sql.includes('FROM "StockCountLine"'))!;
    assert.match(source.sql, /"approvedAt" IS NOT NULL/);
    assert.match(source.sql, /"countedQuantity" IS NOT NULL/);
    assert.match(source.sql, /"countedQuantity"::bigint -/);
    assert.equal(source.values[4], -2);
});

test('opening import maps the row ID and requires posted resolved pieces', async () => {
    const harness = await append({
        ...baseInput,
        reference: { type: 'OPENING_STOCK_IMPORT', id: '10' },
    });
    const source = harness.calls.find((call) => call.sql.includes('FROM "OpeningStockImportRow"'))!;
    assert.match(source.sql, /r\."id" = \$2/);
    assert.match(source.sql, /r\."resolvedPieces" = \$5/);
    assert.match(source.sql, /i\."status" = 'POSTED'/);
    const insert = harness.calls.find((call) => call.sql.includes('INSERT INTO "Movement"'))!;
    assert.equal(insert.values[7], 10);
    assert.equal(insert.values[8], null);
});

test('reversal must negate a same-tenant SKU/site original and cannot be duplicated', async () => {
    const harness = await append({
        ...baseInput,
        quantityDelta: -5,
        reference: { type: 'REVERSAL', id: '91' },
    });
    const source = harness.calls.find((call) => call.sql.includes('FROM "Movement" original'))!;
    assert.match(source.sql, /"tenantId" = \$1/);
    assert.match(source.sql, /"skuId" = \$3/);
    assert.match(source.sql, /"siteId" = \$4/);
    assert.match(source.sql, /"quantityDelta"::bigint = -\(\$5::bigint\)/);
    assert.match(source.sql, /"type" <> 'REVERSAL'/);
});

test('daily sales stays unsupported until the sales source integration exists', async () => {
    const harness = repositoryHarness();
    await assert.rejects(
        harness.repository.transaction((tx) => tx.appendMovement({
            ...baseInput,
            reference: { type: 'DAILY_SOLD_ENTRY', id: '6' },
        })),
        UnsupportedMovementSourceError,
    );
    assert.equal(harness.calls.some((call) => call.sql.includes('INSERT INTO "Movement"')), false);
});

test('manual adjustment requires an approved matching row and posts it atomically', async () => {
    const valid = await append({
        ...baseInput,
        quantityDelta: -5,
        reference: { type: 'MANUAL_ADJUSTMENT', id: '12' },
    });
    const source = valid.calls.find((call) => call.sql.includes('FROM "StockAdjustment" adjustment'))!;
    assert.match(source.sql, /adjustment\."status" = 'APPROVED'/);
    assert.match(source.sql, /adjustment\."approvedAt" IS NOT NULL/);
    assert.match(source.sql, /adjustment\."postedAt" IS NULL/);
    assert.match(source.sql, /approver\."userId" = \$6/);
    assert.match(source.sql, /FOR UPDATE OF adjustment/);
    assert.deepEqual(source.values, [1, 12, 2, 3, -5, 4]);
    const insert = valid.calls.find((call) => call.sql.includes('INSERT INTO "Movement"'))!;
    assert.equal(insert.values[5], 'MANUAL_ADJUSTMENT');
    assert.equal(insert.values[6], 'MANUAL_ADJUSTMENT');
    assert.equal(insert.values[7], 12);
    const post = valid.calls.find((call) => call.sql.includes('UPDATE "StockAdjustment"'))!;
    assert.match(post.sql, /SET "status" = 'POSTED', "postedAt" = NOW\(\)/);

    for (const options of [{ sourceRowCount: 0 }, { duplicate: true }]) {
        const rejected = repositoryHarness(options);
        await assert.rejects(rejected.repository.transaction((tx) => tx.appendMovement({
            ...baseInput,
            reference: { type: 'MANUAL_ADJUSTMENT', id: '12' },
        })), StockLedgerError);
        assert.equal(rejected.calls.some((call) => call.sql.includes('INSERT INTO "Movement"')), false);
    }
});

test('PostgreSQL quantity and ID bounds reject before insertion', async () => {
    for (const quantityDelta of [0, 1.5, 2_147_483_648, -2_147_483_649]) {
        const harness = repositoryHarness();
        await assert.rejects(
            harness.repository.transaction((tx) => tx.appendMovement({ ...baseInput, quantityDelta })),
            (error: unknown) => error instanceof StockLedgerError && error.code === 'INVALID_MOVEMENT_QUANTITY',
        );
        assert.equal(harness.calls.some((call) => call.sql.includes('INSERT INTO "Movement"')), false);
    }
    const harness = repositoryHarness();
    await assert.rejects(
        harness.repository.transaction((tx) => tx.appendMovement({ ...baseInput, skuId: '2147483648' })),
        (error: unknown) => error instanceof StockLedgerError && error.code === 'INVALID_DATABASE_ID',
    );
});

test('database unique violations become source-specific domain errors', async () => {
    const harness = repositoryHarness({ insertError: { code: '23505', constraint: 'Movement_purchase_receipt_source_unique' } });
    await assert.rejects(
        harness.repository.transaction((tx) => tx.appendMovement(baseInput)),
        (error: unknown) => error instanceof StockLedgerError && error.code === 'DUPLICATE_MOVEMENT_SOURCE',
    );
});
test('purchase receipt rejects a mismatched parent site or quantity and requires POSTED', async () => {
    for (const input of [
        { ...baseInput, siteId: '9' },
        { ...baseInput, quantityDelta: 4 },
    ]) {
        const harness = repositoryHarness({ sourceRowCount: 0 });
        await assert.rejects(harness.repository.transaction((tx) => tx.appendMovement(input)), StockLedgerError);
        const source = harness.calls.find((call) => call.sql.includes('FROM "GoodsReceiptLine"'))!;
        assert.match(source.sql, /gr\."status" = 'POSTED'/);
        assert.equal(source.values[3], Number(input.siteId));
        assert.equal(source.values[4], input.quantityDelta);
        assert.equal(harness.calls.some((call) => call.sql.includes('INSERT INTO "Movement"')), false);
    }
});

test('opening import rejects unresolved or mismatched resolved pieces and requires posted import', async () => {
    const harness = repositoryHarness({ sourceRowCount: 0 });
    await assert.rejects(harness.repository.transaction((tx) => tx.appendMovement({
        ...baseInput, reference: { type: 'OPENING_STOCK_IMPORT', id: '10' }, quantityDelta: 6,
    })), StockLedgerError);
    const source = harness.calls.find((call) => call.sql.includes('FROM "OpeningStockImportRow"'))!;
    assert.match(source.sql, /r\."resolvedPieces" = \$5/);
    assert.match(source.sql, /i\."status" = 'POSTED'/);
    assert.equal(source.values[4], 6);
    assert.equal(harness.calls.some((call) => call.sql.includes('INSERT INTO "Movement"')), false);
});

test('transfer dispatch rejects positive and quantity-mismatched inputs before insert', async () => {
    for (const quantityDelta of [10, -9]) {
        const harness = repositoryHarness({ sourceRowCount: 0 });
        await assert.rejects(harness.repository.transaction((tx) => tx.appendMovement({
            ...baseInput, quantityDelta,
            reference: { type: 'TRANSFER_DISPATCH', id: '7' },
        })), StockLedgerError);
        assert.equal(harness.calls.some((call) => call.sql.includes('INSERT INTO "Movement"')), false);
    }
});

test('transfer receipt without a valid prior dispatch is rejected', async () => {
    const harness = repositoryHarness({ sourceRowCount: 0 });
    await assert.rejects(harness.repository.transaction((tx) => tx.appendMovement({
        ...baseInput, quantityDelta: 7,
        reference: { type: 'TRANSFER_RECEIPT', id: '7' },
    })), StockLedgerError);
    const source = harness.calls.find((call) => call.sql.includes('FROM "StockTransferLine"'))!;
    assert.match(source.sql, /dispatch\."type" = 'TRANSFER_DISPATCH'/);
    assert.match(source.sql, /dispatch\."quantityDelta" = -stl\."quantityDispatched"/);
    assert.equal(harness.calls.some((call) => call.sql.includes('INSERT INTO "Movement"')), false);
});

test('unapproved or incorrectly counted stock lines do not append movements', async () => {
    const harness = repositoryHarness({ sourceRowCount: 0 });
    await assert.rejects(harness.repository.transaction((tx) => tx.appendMovement({
        ...baseInput, quantityDelta: -2,
        reference: { type: 'COUNT_APPROVAL', id: '8' },
    })), StockLedgerError);
    const source = harness.calls.find((call) => call.sql.includes('FROM "StockCountLine"'))!;
    assert.match(source.sql, /"approvedAt" IS NOT NULL/);
    assert.ok(source.sql.includes('scl."countedQuantity"::bigint -'));
    assert.ok(source.sql.includes('scl."systemQuantityAtStart"::bigint'));
    assert.ok(source.sql.includes(') = $5'));
    assert.equal(harness.calls.some((call) => call.sql.includes('INSERT INTO "Movement"')), false);
});

test('duplicate reversal reference is rejected before inserting a second reversal', async () => {
    const harness = repositoryHarness({ duplicate: true });
    await assert.rejects(harness.repository.transaction((tx) => tx.appendMovement({
        ...baseInput, quantityDelta: -5,
        reference: { type: 'REVERSAL', id: '91' },
    })), (error: unknown) => error instanceof StockLedgerError && error.code === 'DUPLICATE_MOVEMENT_SOURCE');
    assert.equal(harness.calls.some((call) => call.sql.includes('INSERT INTO "Movement"')), false);
});
