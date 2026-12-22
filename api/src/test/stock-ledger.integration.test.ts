// @ts-ignore Node.js test runner types may not be configured in this project.
import test from 'node:test';
import assert from 'node:assert/strict';
import 'dotenv/config';
import { Pool } from 'pg';
import type { AuthenticatedActor } from '../contracts/actor.contract.js';
import type { ProductContract } from '../contracts/product.contract.js';
import type { SiteContract } from '../contracts/site.contract.js';
import { PostgresStockLedgerRepository } from '../adapters/postgres/postgres-stock-ledger.repository.js';
import { InsufficientStockError, StockLedgerError } from '../modules/stock-movements/stock-ledger.errors.js';
import { StockLedgerService } from '../modules/stock-movements/stocke-ledger.service.js';
import { PurchaseReceivingService } from '../modules/purchase-receiving/purchase-receiving.service.js';
import { createApiApp } from '../app.js';
import { AuthenticationService, hashPassword } from '../modules/auth/authentication.service.js';
import type {
    StockChange,
    StockChangePublisher,
} from '../contracts/stock-change-publisher.contract.js';

const databaseUrl = process.env.STOCK_LEDGER_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const enabled = process.env.STOCK_LEDGER_TEST_ALLOW_ISOLATED_SCHEMA === '1' && Boolean(databaseUrl);

class RecordingStockChangePublisher implements StockChangePublisher {
    readonly changes: StockChange[] = [];

    publish(change: StockChange): void {
        this.changes.push(change);
    }
}


// This suite creates one random, test-owned schema, clones only ledger/source
// tables from public, and drops only that schema when it finishes.
test('Stock ledger PostgreSQL integration', {
    skip: enabled ? false : 'Set STOCK_LEDGER_TEST_ALLOW_ISOLATED_SCHEMA=1 and configure DATABASE_URL to opt into the Docker PostgreSQL integration suite.'
}, async (t) => {
    const schema = `stock_ledger_it_${process.pid}_${Date.now()}`;
    const admin = new Pool({ connectionString: databaseUrl, max: 1 });
    let scoped: Pool | undefined;
    let schemaCreated = false;
    try {
        await admin.query(`CREATE SCHEMA "${schema}"`);
        schemaCreated = true;
        const tables = [
            'Movement', 'StaffMembership', 'GoodsReceipt', 'GoodsReceiptLine',
            'PurchaseOrder', 'PurchaseOrderLine', 'Site', 'Tenant', 'User', 'StaffSite', 'Style', 'Sku', 'PackDefinition', 'PackComponent',
            'StockTransfer', 'StockTransferLine', 'StockCount', 'StockCountLine',
            'OpeningStockImport', 'OpeningStockImportRow', 'StockAdjustment',
        ];
        for (const table of tables) {
            await admin.query(`CREATE TABLE "${schema}"."${table}" (LIKE public."${table}" INCLUDING ALL)`);
        }
        const sourceIndexes = [
            `CREATE UNIQUE INDEX IF NOT EXISTS "Movement_purchase_receipt_source_unique" ON "${schema}"."Movement" ("tenantId", "sourceId") WHERE "sourceType" = 'PURCHASE_RECEIPT' AND "sourceId" IS NOT NULL`,
            `CREATE UNIQUE INDEX IF NOT EXISTS "Movement_opening_import_source_unique" ON "${schema}"."Movement" ("tenantId", "sourceId") WHERE "sourceType" = 'OPENING_STOCK_IMPORT' AND "sourceId" IS NOT NULL`,
            `CREATE UNIQUE INDEX IF NOT EXISTS "Movement_transfer_line_type_unique" ON "${schema}"."Movement" ("tenantId", "transferLineId", "type") WHERE "type" IN ('TRANSFER_DISPATCH', 'TRANSFER_RECEIPT') AND "transferLineId" IS NOT NULL`,
            `CREATE UNIQUE INDEX IF NOT EXISTS "Movement_count_line_unique" ON "${schema}"."Movement" ("tenantId", "countLineId") WHERE "type" = 'COUNT_ADJUSTMENT' AND "countLineId" IS NOT NULL`,
            `CREATE UNIQUE INDEX IF NOT EXISTS "Movement_reversal_original_unique" ON "${schema}"."Movement" ("tenantId", "reversalOfId") WHERE "type" = 'REVERSAL' AND "reversalOfId" IS NOT NULL`,
        ];
        for (const indexSql of sourceIndexes) await admin.query(indexSql);
        await admin.query(`CREATE SEQUENCE "${schema}"."Movement_id_seq"`);
        await admin.query(`ALTER TABLE "${schema}"."Movement" ALTER COLUMN "id" SET DEFAULT nextval('"${schema}"."Movement_id_seq"'::regclass)`);
        for (const [table, column] of [['GoodsReceipt', 'id'], ['GoodsReceiptLine', 'id']] as const) {
            const sequence = `${table}_${column}_seq`;
            await admin.query(`CREATE SEQUENCE "${schema}"."${sequence}"`);
            await admin.query(`ALTER TABLE "${schema}"."${table}" ALTER COLUMN "${column}" SET DEFAULT nextval('"${schema}"."${sequence}"'::regclass)`);
        }
        scoped = new Pool({
            connectionString: databaseUrl,
            max: 4,
            options: `-c search_path=${schema},public`,
            application_name: 'stock-ledger-integration-test',
        });

        await scoped.query(`INSERT INTO "Tenant" ("id", "code", "name", "isActive", "createdAt", "updatedAt") VALUES (1, 'KASHVI', 'Kashvi Apparel', TRUE, NOW(), NOW())`);
        const authPasswordHash = await hashPassword('integration secure password 2026');
        await scoped.query(`
            INSERT INTO "User" ("id", "email", "name", "passwordHash", "isActive", "createdAt", "updatedAt")
            VALUES (88, 'godown@example.test', 'Integration Godown User', $1, TRUE, NOW(), NOW())
        `, [authPasswordHash]);
        await scoped.query(`
            INSERT INTO "StaffMembership" ("id", "tenantId", "userId", "role", "isActive", "createdAt", "updatedAt")
            VALUES (8, 1, 88, 'GODOWN_IN_CHARGE', TRUE, NOW(), NOW())
        `);
        await scoped.query(`
            INSERT INTO "Site" ("id", "tenantId", "code", "name", "siteType", "isActive", "createdAt", "updatedAt")
            VALUES (3, 1, 'integration-site', 'Integration Site', 'STORE', TRUE, NOW(), NOW()),
                   (9, 1, 'integration-site-9', 'Integration Site 9', 'STORE', TRUE, NOW(), NOW()),
                   (10, 1, 'integration-site-10', 'Integration Site 10', 'STORE', TRUE, NOW(), NOW()),
                   (11, 1, 'integration-acceptance-site', 'Acceptance Site', 'STORE', TRUE, NOW(), NOW()),
                   (12, 1, 'integration-concurrent-site', 'Concurrent Site', 'STORE', TRUE, NOW(), NOW())
        `);
        await scoped.query(`INSERT INTO "StaffSite" ("id", "tenantId", "membershipId", "siteId") VALUES (1, 1, 8, 3)`);
        await scoped.query(`
            INSERT INTO "Style" ("id", "tenantId", "code", "name", "season", "mrp", "isDiscontinued", "createdAt", "updatedAt")
            VALUES (1, 1, 'INTEGRATION-STYLE', 'Integration Style', 'FEST26', '1299.00', FALSE, NOW(), NOW())
        `);
        await scoped.query(`
            INSERT INTO "Sku" ("id", "tenantId", "styleId", "colourId", "sizeId", "code", "isActive", "createdAt")
            VALUES (2, 1, 1, 1, 1, 'INTEGRATION-SKU', TRUE, NOW()),
                   (20, 1, 1, 1, 20, 'SET-S', TRUE, NOW()), (21, 1, 1, 1, 21, 'SET-M', TRUE, NOW()),
                   (22, 1, 1, 1, 22, 'SET-L', TRUE, NOW()), (23, 1, 1, 1, 23, 'SET-XL', TRUE, NOW()),
                   (24, 1, 1, 1, 24, 'SET-XXL', TRUE, NOW())
        `);
        await scoped.query(`
            INSERT INTO "PackDefinition" ("id", "tenantId", "styleId", "colourId", "code", "name", "isActive", "createdAt")
            VALUES (200, 1, 1, 1, 'INTEGRATION-RATIO', '1-2-2-2-1', TRUE, NOW())
        `);
        await scoped.query(`
            INSERT INTO "PackComponent" ("id", "tenantId", "packDefinitionId", "skuId", "piecesPerSet")
            VALUES (200, 1, 200, 20, 1), (201, 1, 200, 21, 2), (202, 1, 200, 22, 2), (203, 1, 200, 23, 2), (204, 1, 200, 24, 1)
        `);
        await scoped.query(`
            INSERT INTO "PurchaseOrder" ("id", "tenantId", "siteId", "supplierId", "createdById", "orderNumber", "status", "orderedAt", "createdAt", "updatedAt")
            VALUES (140, 1, 3, 1, 8, 'integration-po-receiving', 'APPROVED', NOW(), NOW(), NOW()),
                   (160, 1, 3, 1, 8, 'integration-po-rollback', 'APPROVED', NOW(), NOW(), NOW()),
                   (170, 1, 3, 1, 8, 'integration-po-concurrent', 'APPROVED', NOW(), NOW(), NOW()),
                   (180, 1, 3, 1, 8, 'integration-po-set', 'APPROVED', NOW(), NOW(), NOW()),
                   (190, 1, 3, 1, 8, 'integration-po-auth', 'APPROVED', NOW(), NOW(), NOW()),
                   (240, 2, 3, 1, 8, 'integration-po-foreign-line', 'APPROVED', NOW(), NOW(), NOW())
        `);
        await scoped.query(`
            INSERT INTO "PurchaseOrderLine" ("id", "tenantId", "purchaseOrderId", "skuId", "quantityOrdered", "unitCost")
            VALUES (141, 1, 140, 2, 5, '10.00'), (161, 1, 160, 2, 5, '10.00'), (171, 1, 170, 2, 2, '10.00'),
                   (181, 1, 180, 20, 2, '10.00'), (182, 1, 180, 21, 4, '10.00'), (183, 1, 180, 22, 4, '10.00'),
                   (184, 1, 180, 23, 4, '10.00'), (185, 1, 180, 24, 2, '10.00'), (191, 1, 190, 2, 5, '10.00'),
                   (241, 2, 240, 2, 5, '10.00')
        `);
        await scoped.query(`
            INSERT INTO "StockAdjustment" (
                "id", "tenantId", "skuId", "siteId", "quantityDelta", "reason", "note", "status",
                "createdByMembershipId", "approvedByMembershipId", "createdAt", "approvedAt", "postedAt"
            )
            VALUES
                (110, 1, 2, 3, 2, 'DAMAGED', 'pending adjustment', 'PENDING', 8, NULL, NOW(), NULL, NULL),
                (111, 1, 2, 3, 2, 'FOUND', 'approved adjustment', 'APPROVED', 8, 8, NOW(), NOW(), NULL),
                (112, 1, 2, 3, -2, 'MISCOUNT', 'quantity mismatch', 'APPROVED', 8, 8, NOW(), NOW(), NULL)
        `);
        await scoped.query(`
            INSERT INTO "GoodsReceipt" ("id", "tenantId", "purchaseOrderId", "siteId", "receivedById", "challanNumber", "status", "receivedAt", "createdAt")
            VALUES (20, 1, 40, 3, 8, 'integration-receipt', 'POSTED', NOW(), NOW()),
                   (21, 1, 40, 11, 8, 'integration-acceptance-receipt', 'POSTED', NOW(), NOW())
        `);
        await scoped.query(`
            INSERT INTO "GoodsReceiptLine" ("id", "tenantId", "receiptId", "purchaseOrderLineId", "skuId", "quantityPieces")
            VALUES (30, 1, 20, 41, 2, 5), (31, 1, 21, 41, 2, 5)
        `);
        await scoped.query(`
            INSERT INTO "StockTransfer" ("id", "tenantId", "transferNumber", "fromSiteId", "toSiteId", "createdById", "status", "createdAt")
            VALUES (50, 1, 'integration-transfer', 3, 10, 8, 'DISPATCHED', NOW()),
                   (52, 1, 'integration-acceptance-transfer', 11, 10, 8, 'DISPATCHED', NOW())
        `);
        await scoped.query(`
            INSERT INTO "StockTransferLine" ("id", "tenantId", "transferId", "skuId", "quantityDispatched", "quantityReceived")
            VALUES (60, 1, 50, 2, 10, 7), (62, 1, 52, 2, 3, NULL)
        `);
        await scoped.query(`
            INSERT INTO "StockCount" ("id", "tenantId", "siteId", "countNumber", "status", "createdById", "approvedById", "approvedAt", "createdAt")
            VALUES (70, 1, 3, 'integration-count', 'APPROVED', 8, 8, NOW(), NOW()),
                   (71, 1, 12, 'integration-count-concurrent-a', 'APPROVED', 8, 8, NOW(), NOW()),
                   (72, 1, 3, 'integration-count-positive', 'APPROVED', 8, 8, NOW(), NOW()),
                   (73, 1, 12, 'integration-count-concurrent-b', 'APPROVED', 8, 8, NOW(), NOW())
        `);
        await scoped.query(`
            INSERT INTO "StockCountLine" ("id", "tenantId", "countId", "skuId", "systemQuantityAtStart", "countedQuantity")
            VALUES (80, 1, 70, 2, 5, 3),
                   (81, 1, 72, 2, 5, 7),
                   (82, 1, 71, 2, 1, 0),
                   (83, 1, 73, 2, 1, 0)
        `);
        await scoped.query(`
            INSERT INTO "OpeningStockImport" ("id", "tenantId", "createdById", "fileName", "fileChecksum", "status", "createdAt")
            VALUES (90, 1, 8, 'integration.csv', 'integration-checksum', 'POSTED', NOW())
        `);
        await scoped.query(`
            INSERT INTO "OpeningStockImportRow" ("id", "tenantId", "importId", "sourceRowNumber", "rawRow", "siteId", "skuId", "sourceQuantity", "quantityUnit", "resolvedPieces", "status", "createdAt")
            VALUES (100, 1, 90, 1, '{}'::jsonb, 3, 2, 5, 'PIECES', 5, 'RESOLVED', NOW()),
                   (101, 1, 90, 2, '{}'::jsonb, 3, 2, 3, 'PIECES', 3, 'RESOLVED', NOW()),
                   (102, 1, 90, 3, '{}'::jsonb, 9, 2, 1, 'PIECES', 1, 'RESOLVED', NOW()),
                   (103, 1, 90, 4, '{}'::jsonb, 3, 2, 2, 'PIECES', 2, 'RESOLVED', NOW()),
                   (104, 1, 90, 5, '{}'::jsonb, 3, 2, 10, 'PIECES', 10, 'RESOLVED', NOW()),
                   (105, 1, 90, 6, '{}'::jsonb, 11, 2, 10, 'PIECES', 10, 'RESOLVED', NOW()),
                   (106, 1, 90, 7, '{}'::jsonb, 9, 2, 1, 'PIECES', 1, 'RESOLVED', NOW()),
                   (107, 1, 90, 8, '{}'::jsonb, 12, 2, 1, 'PIECES', 1, 'RESOLVED', NOW())
        `);
        await scoped.query(`
            INSERT INTO "OpeningStockImportRow" ("id", "tenantId", "importId", "sourceRowNumber", "rawRow", "siteId", "skuId", "sourceQuantity", "quantityUnit", "resolvedPieces", "status", "createdAt")
            SELECT 2000 + n, 1, 90, 100 + n, '{}'::jsonb, 3, 2, 1, 'PIECES', 1, 'RESOLVED', NOW()
            FROM generate_series(1, 50) AS n
        `);

        const repository = new PostgresStockLedgerRepository(scoped);
        const products: ProductContract = { findSku: async (tenantId, id) => ({ id, tenantId }) };
        const sites: SiteContract = { findSite: async (tenantId, id) => ({ id, tenantId }) };
        const publisher = new RecordingStockChangePublisher();
        const service = new StockLedgerService(repository, products, sites, publisher);
        const receiving = new PurchaseReceivingService(repository, service, publisher);
        const actor: AuthenticatedActor = {
            userId: '88', tenantId: '1', role: 'GODOWN_IN_CHARGE', siteIds: ['3', '9', '10', '11', '12'],
        };
        const opening = {
            skuId: '2', siteId: '3', quantityDelta: 5,
            reference: { type: 'OPENING_STOCK_IMPORT' as const, id: '100' },
            reason: 'integration opening', idempotencyKey: 'integration-opening-100',
        };

        await t.test('persists a movement and derives on-hand from PostgreSQL SUM', async () => {
            const result = await service.recordMovement(actor, opening);
            assert.equal(result.onHand, 5);
            assert.equal(result.replayed, false);
            assert.equal(await service.getOnHand(actor, '2', '3'), 5);
            const count = await scoped!.query('SELECT COUNT(*)::int AS count FROM "Movement" WHERE "tenantId" = 1 AND "idempotencyKey" = $1', [opening.idempotencyKey]);
            assert.equal(count.rows[0].count, 1);
        });

        await t.test('serializes fifty simultaneous stock entries for one SKU and site', async () => {
            const before = await service.getOnHand(actor, '2', '3');
            const results = await Promise.all(Array.from({ length: 50 }, (_, index) => service.recordMovement(actor, {
                ...opening,
                quantityDelta: 1,
                reference: { type: 'OPENING_STOCK_IMPORT' as const, id: String(2001 + index) },
                idempotencyKey: `brd-fifty-concurrent-${index}`,
            })));
            assert.equal(results.length, 50);
            assert.equal(await service.getOnHand(actor, '2', '3'), before + 50);
            const persisted = await scoped!.query(`
                SELECT COUNT(*)::int AS count, SUM("quantityDelta")::int AS total
                FROM "Movement" WHERE "tenantId" = 1 AND "skuId" = 2 AND "siteId" = 3
                  AND "idempotencyKey" LIKE 'brd-fifty-concurrent-%'
            `);
            assert.deepEqual(persisted.rows[0], { count: 50, total: 50 });
        });

        await t.test('sums persisted positive and negative movements through the HTTP on-hand endpoint and persists actor timestamp', async () => {
            await service.recordMovement(actor, {
                ...opening, siteId: '11', quantityDelta: 10,
                reference: { type: 'OPENING_STOCK_IMPORT', id: '105' },
                idempotencyKey: 'acceptance-ledger-opening-10',
            });
            const receipt = await service.recordMovement(actor, {
                ...opening, siteId: '11', quantityDelta: 5,
                reference: { type: 'PURCHASE_RECEIPT', id: '31' },
                idempotencyKey: 'acceptance-ledger-receipt-5',
            });
            await service.recordMovement(actor, {
                ...opening, siteId: '11', quantityDelta: -3,
                reference: { type: 'TRANSFER_DISPATCH', id: '62' },
                idempotencyKey: 'acceptance-ledger-dispatch-3',
            });
            const persisted = await scoped!.query(`
                SELECT "actorMembershipId", "createdAt" FROM "Movement" WHERE "tenantId" = 1 AND "id" = $1
            `, [Number(receipt.movement.id)]);
            assert.equal(persisted.rows[0]?.actorMembershipId, 8);
            assert.ok(persisted.rows[0]?.createdAt instanceof Date);
            assert.ok(Number.isFinite(persisted.rows[0]?.createdAt.getTime()));

            // A foreign-tenant ledger row at the same SKU/site is excluded by the SUM scope.
            await scoped!.query(`
                INSERT INTO "Movement" ("tenantId", "skuId", "siteId", "actorMembershipId", "quantityDelta", "type", "sourceType", "sourceId", "reason", "idempotencyKey", "requestFingerprint")
                VALUES (2, 2, 3, 8, 99, 'OPENING_STOCK', 'OPENING_STOCK_IMPORT', 999, 'other tenant', 'other-tenant-movement', 'foreign')
            `);
            const app = createApiApp({ ledger: service, receiving, resolveActor: () => actor });
            const server = app.listen(0);
            await new Promise<void>((resolve) => server.once('listening', resolve));
            const address = server.address();
            assert.ok(address && typeof address !== 'string');
            try {
                const response = await fetch(`http://127.0.0.1:${address.port}/api/stock/2/sites/11/on-hand`);
                assert.equal(response.status, 200);
                assert.deepEqual(await response.json(), { onHand: 12 });
                assert.equal(await service.getOnHand(actor, '2', '10'), 0);
            } finally {
                await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
            }
        });

        await t.test('login authenticates from PostgreSQL and completes the fixed v1 stock and receipt APIs', async () => {
            const authentication = new AuthenticationService(scoped!, 'integration-only-signing-secret-32-bytes-minimum');
            const app = createApiApp({
                ledger: service, receiving, authentication,
                resolveActor: (request) => authentication.authenticateAuthorizationHeader(request.get('authorization')),
            });
            const server = app.listen(0);
            await new Promise<void>((resolve) => server.once('listening', resolve));
            const address = server.address();
            assert.ok(address && typeof address !== 'string');
            const base = `http://127.0.0.1:${address.port}`;
            try {
                const login = await fetch(`${base}/api/v1/auth/login`, {
                    method: 'POST', headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ email: 'godown@example.test', password: 'integration secure password 2026', tenantCode: 'KASHVI' }),
                });
                assert.equal(login.status, 200);
                const session = await login.json() as { accessToken: string; actor: AuthenticatedActor };
                assert.deepEqual(session.actor.siteIds, ['3']);
                const headers = { authorization: `Bearer ${session.accessToken}` };

                const stock = await fetch(`${base}/api/v1/stock?productId=2`, { headers });
                assert.equal(stock.status, 200);
                const stockResult = await stock.json() as {
                    sites: Array<{ siteId: string; onHand: number }>;
                    inTransit: Array<{ fromSiteId: string; toSiteId: string; quantity: number }>
                };
                assert.equal(stockResult.sites.find((site) => site.siteId === '11')?.onHand, 12);
                assert.deepEqual(stockResult.inTransit.find((line) => line.fromSiteId === '11'), {
                    transferId: '52',
                    fromSiteId: '11',
                    toSiteId: '10',
                    quantity: 3
                });

                const receiptBody = {
                    purchaseOrderId: '190',
                    challanNumber: 'authenticated-v1-challan',
                    idempotencyKey: 'authenticated-v1-receipt',
                    lines: [{
                        purchaseOrderLineId: '191',
                        skuId: '2',
                        quantityPieces: 1
                    }],
                };
                const notificationsBeforeReceipt = publisher.changes.length;
                const posted = await fetch(`${base}/api/v1/receipts`, {
                    method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(receiptBody),
                });
                assert.equal(posted.status, 201);
                const original = await posted.json() as {
                    receipt: { id: string };
                    lines: Array<{ quantityOutstanding: number }>
                };
                assert.equal(original.lines[0]?.quantityOutstanding, 4);

                assert.equal(
                    publisher.changes.length,
                    notificationsBeforeReceipt + 1,
                );
                assert.deepEqual(publisher.changes.at(-1), {
                    tenantId: '1',
                    siteId: '3',
                    skuId: '2',
                });

                const retry = await fetch(`${base}/api/v1/receipts`, {
                    method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(receiptBody),
                });
                assert.equal(retry.status, 201);
                assert.equal((await retry.json() as typeof original).receipt.id, original.receipt.id);

                assert.equal(
                    publisher.changes.length,
                    notificationsBeforeReceipt + 1,
                    'An idempotent receipt retry must not publish another notification.',
                );

                const conflictingRetry = await fetch(`${base}/api/v1/receipts`, {
                    method: 'POST', headers: {
                        ...headers,
                        'content-type': 'application/json'
                    },
                    body: JSON.stringify({
                         ...receiptBody,
                         challanNumber: 'changed',
                         lines: [{
                            purchaseOrderLineId: '191',
                            skuId: '2',
                            quantityPieces: 2
                        }]
                    }),
                });
                assert.equal(conflictingRetry.status, 409);

                assert.equal(
                    publisher.changes.length,
                    notificationsBeforeReceipt + 1,
                    'A conflicting receipt retry must not publish a notification.',
                );

                const order = await fetch(`${base}/api/purchase-orders/190`, { headers });
                const orderResult = await order.json() as { status: string; lines: Array<{ quantityReceived: number; quantityOutstanding: number }> };
                assert.equal(orderResult.status, 'PARTIALLY_RECEIVED');
                assert.equal(orderResult.lines[0]?.quantityReceived, 1);
                assert.equal(orderResult.lines[0]?.quantityOutstanding, 4);
                const invalid = await fetch(`${base}/api/v1/stock?productId=2`, { headers: { authorization: `Bearer ${session.accessToken}x` } });
                assert.equal(invalid.status, 401);
            } finally {
                await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
            }
        });

        await t.test('idempotent retry returns the original row and later replay reports current balance', async () => {
            const balanceBeforeReplay = await service.getOnHand(actor, '2', '3');
            const retry = await service.recordMovement(actor, opening);
            assert.equal(retry.replayed, true);
            assert.equal(retry.onHand, balanceBeforeReplay);
            const extra = await service.recordMovement(actor, {
                ...opening, quantityDelta: 2,
                reference: { type: 'COUNT_APPROVAL', id: '81' },
                idempotencyKey: 'integration-count-positive',
            });
            assert.equal(extra.onHand, balanceBeforeReplay + 2);
            const laterReplay = await service.recordMovement(actor, opening);
            assert.equal(laterReplay.replayed, true);
            assert.equal(laterReplay.onHand, balanceBeforeReplay + 2);
            assert.equal(laterReplay.movement.id, retry.movement.id);
        });

        await t.test('rejects an invalid source without inserting a movement', async () => {
            await assert.rejects(service.recordMovement(actor, {
                ...opening, quantityDelta: 4, reference: { type: 'PURCHASE_RECEIPT', id: '30' }, idempotencyKey: 'integration-invalid-source',
            }), StockLedgerError);
            const result = await scoped!.query('SELECT COUNT(*)::int AS count FROM "Movement" WHERE "idempotencyKey" = $1', ['integration-invalid-source']);
            assert.equal(result.rows[0].count, 0);
        });

        await t.test('rejects duplicate source references with a different idempotency key', async () => {
            await assert.rejects(service.recordMovement(actor, {
                ...opening, idempotencyKey: 'integration-duplicate-source',
            }), (error: unknown) => error instanceof StockLedgerError && error.code === 'DUPLICATE_MOVEMENT_SOURCE');
        });

        await t.test('manual adjustment requires approval, exact quantity, and posts once', async () => {
            for (const [id, quantityDelta] of [['110', 2], ['112', 2]] as const) {
                await assert.rejects(service.recordMovement(actor, {
                    ...opening, quantityDelta,
                    reference: { type: 'MANUAL_ADJUSTMENT', id },
                    idempotencyKey: `integration-manual-invalid-${id}`,
                }), StockLedgerError);
            }
            const absent = await scoped!.query(`
                SELECT COUNT(*)::int AS count FROM "Movement"
                WHERE "sourceType" = 'MANUAL_ADJUSTMENT' AND "sourceId" IN (110, 112)
            `);
            assert.equal(absent.rows[0].count, 0);

            const posted = await service.recordMovement(actor, {
                ...opening, quantityDelta: 2,
                reference: { type: 'MANUAL_ADJUSTMENT', id: '111' },
                idempotencyKey: 'integration-manual-approved',
            });
            assert.equal(posted.movement.reference.type, 'MANUAL_ADJUSTMENT');
            const adjustment = await scoped!.query(`
                SELECT "status", "postedAt" FROM "StockAdjustment" WHERE "tenantId" = 1 AND "id" = 111
            `);
            assert.equal(adjustment.rows[0].status, 'POSTED');
            assert.ok(adjustment.rows[0].postedAt);

            await assert.rejects(service.recordMovement(actor, {
                ...opening, quantityDelta: 2,
                reference: { type: 'MANUAL_ADJUSTMENT', id: '111' },
                idempotencyKey: 'integration-manual-second-key',
            }), (error: unknown) => error instanceof StockLedgerError && error.code === 'DUPLICATE_MOVEMENT_SOURCE');
            const postedMovements = await scoped!.query(`
                SELECT COUNT(*)::int AS count FROM "Movement"
                WHERE "sourceType" = 'MANUAL_ADJUSTMENT' AND "sourceId" = 111
            `);
            assert.equal(postedMovements.rows[0].count, 1);
        });

        await t.test('database partial unique index rejects duplicate sources independently of repository checks', async () => {
            await assert.rejects(scoped!.query(`
                INSERT INTO "Movement" ("tenantId", "skuId", "siteId", "actorMembershipId", "quantityDelta", "type", "sourceType", "sourceId", "reason", "idempotencyKey", "requestFingerprint")
                VALUES (1, 2, 3, 8, 5, 'OPENING_STOCK', 'OPENING_STOCK_IMPORT', 100, 'direct duplicate test', 'integration-index-duplicate', 'direct')
            `), (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23505');
        });

        await t.test('accepts partial transfer receipt quantities and validates direction/site', async () => {
            await service.recordMovement(actor, {
                ...opening, quantityDelta: 3, reference: { type: 'OPENING_STOCK_IMPORT', id: '101' },
                idempotencyKey: 'integration-transfer-stock',
            });
            await service.recordMovement(actor, {
                ...opening, quantityDelta: -10, siteId: '3',
                reference: { type: 'TRANSFER_DISPATCH', id: '60' },
                idempotencyKey: 'integration-transfer-dispatch',
            });
            await service.recordMovement(actor, {
                ...opening, quantityDelta: 7, siteId: '10',
                reference: { type: 'TRANSFER_RECEIPT', id: '60' },
                idempotencyKey: 'integration-transfer-receipt',
            });
            const transfer = await scoped!.query('SELECT "quantityDispatched", "quantityReceived" FROM "StockTransferLine" WHERE "id" = 60');
            assert.equal(transfer.rows[0].quantityDispatched, 10);
            assert.equal(transfer.rows[0].quantityReceived, 7);
            await assert.rejects(service.recordMovement(actor, {
                ...opening, quantityDelta: 7, siteId: '3',
                reference: { type: 'TRANSFER_RECEIPT', id: '60' },
                idempotencyKey: 'integration-transfer-wrong-site',
            }), StockLedgerError);
        });

        await t.test('reversal inserts a new row and leaves the original unchanged', async () => {
            const original = await scoped!.query(`
                INSERT INTO "Movement" ("tenantId", "skuId", "siteId", "actorMembershipId", "quantityDelta", "type", "sourceType", "sourceId", "reason", "idempotencyKey", "requestFingerprint")
                VALUES (1, 2, 3, 8, -4, 'COUNT_ADJUSTMENT', 'STOCK_COUNT', 200, 'original', 'integration-original', 'original')
                RETURNING "id", "quantityDelta", "type"
            `);
            const before = { ...original.rows[0] };
            const reversal = await service.recordMovement(actor, {
                ...opening, quantityDelta: 4,
                reference: { type: 'REVERSAL', id: String(before.id) },
                idempotencyKey: 'integration-reversal',
            });
            const after = await scoped!.query('SELECT "quantityDelta", "type" FROM "Movement" WHERE "id" = $1', [before.id]);
            assert.deepEqual(after.rows[0], { quantityDelta: before.quantityDelta, type: before.type });
            assert.notEqual(reversal.movement.id, String(before.id));
            await assert.rejects(service.recordMovement(actor, {
                ...opening, quantityDelta: 4,
                reference: { type: 'REVERSAL', id: String(before.id) },
                idempotencyKey: 'integration-reversal-twice',
            }), StockLedgerError);
        });

        await t.test('receiving a 1-2-2-2-1 set expands to eight piece movements and records season', async () => {
            const first = await receiving.receive(actor, '180', {
                challanNumber: 'integration-set-first', idempotencyKey: 'integration-set-first',
                sets: [{ packDefinitionId: '200', quantitySets: 1 }],
            });
            assert.equal(first.lines.length, 5);
            assert.equal(first.lines.reduce((sum, line) => sum + line.newlyReceived, 0), 8);
            assert.ok(first.lines.every((line) => line.season === 'FEST26' && line.setReceipts[0]?.quantitySets === 1));
            const receiptId = Number(first.receipt.id);
            const records = await scoped!.query(`
                SELECT COUNT(*)::int AS lines, SUM("quantityPieces")::int AS pieces,
                       COUNT(*) FILTER (WHERE "season" = 'FEST26')::int AS seasonal
                FROM "GoodsReceiptLine" WHERE "receiptId" = $1 AND "packDefinitionId" = 200 AND "setsReceived" = 1
            `, [receiptId]);
            assert.deepEqual(records.rows[0], { lines: 5, pieces: 8, seasonal: 5 });
            const second = await receiving.receive(actor, '180', {
                challanNumber: 'integration-set-second', idempotencyKey: 'integration-set-second',
                sets: [{ packDefinitionId: '200', quantitySets: 1 }],
            });
            assert.equal(second.lines.reduce((sum, line) => sum + line.newlyReceived, 0), 8);
            const order = await receiving.getPurchaseOrder(actor, '180');
            assert.equal(order.status, 'RECEIVED');
            assert.equal(order.quantityOutstanding, 0);
            for (const [skuId, expected] of [[20, 2], [21, 4], [22, 4], [23, 4], [24, 2]]) {
                assert.equal(await service.getOnHand(actor, String(skuId), '3'), expected);
            }
        });

        await t.test('purchase receiving API supports a partial receipt, rejects over-receipt, and accepts the exact remainder', async () => {
            const app = createApiApp({ ledger: service, receiving, resolveActor: () => actor });
            const server = app.listen(0);
            await new Promise<void>((resolve) => server.once('listening', resolve));
            const address = server.address();
            assert.ok(address && typeof address !== 'string');
            const endpoint = `http://127.0.0.1:${address.port}/api/purchase-orders/140`;
            const initialOnHand = await service.getOnHand(actor, '2', '3');
            const body = (challanNumber: string, quantityPieces: number, idempotencyKey: string) => ({
                challanNumber, idempotencyKey,
                lines: [{ purchaseOrderLineId: '141', skuId: '2', quantityPieces }],
            });
            try {
                const partial = await fetch(`${endpoint}/receipts`, {
                    method: 'POST', headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(body('integration-partial-3', 3, 'receiving-partial')),
                });
                assert.equal(partial.status, 201);
                const partialResult = await partial.json() as { lines: Array<{ quantityOrdered: number; previouslyReceived: number; newlyReceived: number; quantityReceived: number; quantityOutstanding: number }> };
                assert.deepEqual(partialResult.lines[0], {
                    purchaseOrderLineId: '141', skuId: '2', quantityOrdered: 5,
                    previouslyReceived: 0, newlyReceived: 3, quantityReceived: 3, quantityOutstanding: 2,
                    season: 'FEST26', setReceipts: [],
                });
                let order = await (await fetch(endpoint)).json() as { lines: Array<{ quantityReceived: number; quantityOutstanding: number }> };
                assert.equal(order.lines[0]?.quantityReceived, 3);
                assert.equal(order.lines[0]?.quantityOutstanding, 2);
                assert.equal(await service.getOnHand(actor, '2', '3'), initialOnHand + 3);
                const before = await scoped!.query(`SELECT (SELECT COUNT(*)::int FROM "GoodsReceipt" WHERE "tenantId" = 1 AND "purchaseOrderId" = 140) AS receipts, (SELECT COUNT(*)::int FROM "GoodsReceiptLine" WHERE "tenantId" = 1 AND "purchaseOrderLineId" = 141) AS lines, (SELECT COUNT(*)::int FROM "Movement" WHERE "tenantId" = 1 AND "sourceType" = 'PURCHASE_RECEIPT' AND "sourceId" IN (SELECT id FROM "GoodsReceiptLine" WHERE "purchaseOrderLineId" = 141)) AS movements`);

                const notificationsBeforeOver = publisher.changes.length;

                const over = await fetch(`${endpoint}/receipts`, {
                    method: 'POST', headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(body('integration-over-3', 3, 'receiving-over')),
                });
                assert.equal(over.status, 409);
                assert.equal((await over.json() as { code: string }).code, 'OVER_RECEIPT');

                assert.equal(
                    publisher.changes.length,
                    notificationsBeforeOver,
                    'An over-receipt must not publish a stock change notification.',
                );

                const afterOver = await scoped!.query(`SELECT (SELECT COUNT(*)::int FROM "GoodsReceipt" WHERE "tenantId" = 1 AND "purchaseOrderId" = 140) AS receipts, (SELECT COUNT(*)::int FROM "GoodsReceiptLine" WHERE "tenantId" = 1 AND "purchaseOrderLineId" = 141) AS lines, (SELECT COUNT(*)::int FROM "Movement" WHERE "tenantId" = 1 AND "sourceType" = 'PURCHASE_RECEIPT' AND "sourceId" IN (SELECT id FROM "GoodsReceiptLine" WHERE "purchaseOrderLineId" = 141)) AS movements`);
                assert.deepEqual(afterOver.rows[0], before.rows[0]);
                assert.equal(await service.getOnHand(actor, '2', '3'), initialOnHand + 3);

                const exact = await fetch(`${endpoint}/receipts`, {
                    method: 'POST', headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(body('integration-exact-2', 2, 'receiving-exact')),
                });
                assert.equal(exact.status, 201);
                order = await (await fetch(endpoint)).json() as typeof order;
                assert.equal(order.lines[0]?.quantityReceived, 5);
                assert.equal(order.lines[0]?.quantityOutstanding, 0);
                assert.equal(await service.getOnHand(actor, '2', '3'), initialOnHand + 5);
            } finally {
                await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
            }
        });

        await t.test('purchase receiving rejects invalid quantities, foreign tenant references, unauthorized sites, and SKU mismatch', async () => {
            for (const quantityPieces of [0, -1, 1.5]) {
                await assert.rejects(receiving.receive(actor, '170', {
                    challanNumber: `invalid-${quantityPieces}`, idempotencyKey: `invalid-${quantityPieces}`,
                    lines: [{ purchaseOrderLineId: '171', skuId: '2', quantityPieces }],
                }));
            }
            await assert.rejects(receiving.getPurchaseOrder({ ...actor, tenantId: '2' }, '140'));
            await assert.rejects(receiving.receive(actor, '140', {
                challanNumber: 'foreign-tenant-line', idempotencyKey: 'foreign-tenant-line',
                lines: [{ purchaseOrderLineId: '241', skuId: '2', quantityPieces: 1 }],
            }));
            await assert.rejects(receiving.receive({ ...actor, siteIds: [] }, '140', {
                challanNumber: 'unauthorized-site', idempotencyKey: 'unauthorized-site',
                lines: [{ purchaseOrderLineId: '141', skuId: '2', quantityPieces: 1 }],
            }));
            await assert.rejects(receiving.receive(actor, '140', {
                challanNumber: 'wrong-sku', idempotencyKey: 'wrong-sku',
                lines: [{ purchaseOrderLineId: '141', skuId: '99', quantityPieces: 1 }],
            }));
        });

        await t.test('concurrent receiving requests cannot exceed a purchase order line quantity', async () => {
            const outcomes = await Promise.allSettled(['concurrent-a', 'concurrent-b'].map((key) => receiving.receive(actor, '170', {
                challanNumber: key, idempotencyKey: key,
                lines: [{ purchaseOrderLineId: '171', skuId: '2', quantityPieces: 2 }],
            })));
            assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
            const rejected = outcomes.find((outcome) => outcome.status === 'rejected');
            assert.ok(rejected?.status === 'rejected' && rejected.reason.code === 'OVER_RECEIPT');
            const order = await receiving.getPurchaseOrder(actor, '170');
            assert.equal(order.lines[0]?.quantityReceived, 2);
            assert.equal(order.lines[0]?.quantityOutstanding, 0);
        });

        await t.test('receiving transaction rolls back header and line when ledger idempotency conflicts', async () => {
            await service.recordMovement(actor, {
                ...opening, siteId: '9', quantityDelta: 1,
                reference: { type: 'OPENING_STOCK_IMPORT', id: '102' },
                idempotencyKey: 'receiving-rollback:purchase-line:0',
            });
            const receiptsBefore = await scoped!.query(`SELECT COUNT(*)::int AS count FROM "GoodsReceipt" WHERE "purchaseOrderId" = 160`);
            const linesBefore = await scoped!.query(`SELECT COUNT(*)::int AS count FROM "GoodsReceiptLine" WHERE "purchaseOrderLineId" = 161`);

            const notificationsBeforeRollback = publisher.changes.length;

            await assert.rejects(receiving.receive(actor, '160', {
                challanNumber: 'integration-rollback', idempotencyKey: 'receiving-rollback',
                lines: [{ purchaseOrderLineId: '161', skuId: '2', quantityPieces: 2 }],
            }));
            const receiptsAfter = await scoped!.query(`SELECT COUNT(*)::int AS count FROM "GoodsReceipt" WHERE "purchaseOrderId" = 160`);
            const linesAfter = await scoped!.query(`SELECT COUNT(*)::int AS count FROM "GoodsReceiptLine" WHERE "purchaseOrderLineId" = 161`);
            assert.equal(receiptsAfter.rows[0]?.count, receiptsBefore.rows[0]?.count);
            assert.equal(linesAfter.rows[0]?.count, linesBefore.rows[0]?.count);
            const movements = await scoped!.query(`SELECT COUNT(*)::int AS count FROM "Movement" WHERE "sourceType" = 'PURCHASE_RECEIPT' AND "sourceId" IN (SELECT "id" FROM "GoodsReceiptLine" WHERE "purchaseOrderLineId" = 161)`);
            assert.equal(movements.rows[0]?.count, 0);

            assert.equal(
                publisher.changes.length,
                notificationsBeforeRollback,
                'A rolled-back receipt must not publish a stock change notification.',
            );
        });

        await t.test('rolls back a movement when the surrounding transaction fails', async () => {
            await assert.rejects(repository.transaction(async (tx) => {
                await tx.lockIdempotencyKey('1', 'integration-rollback');
                await tx.lockBalance({ tenantId: '1', skuId: '2', siteId: '3' });
                await tx.appendMovement({
                    tenantId: '1', skuId: '2', siteId: '3', quantityDelta: 2,
                    reference: { type: 'OPENING_STOCK_IMPORT', id: '103' },
                    reason: 'rollback', actorUserId: '88',
                    idempotencyKey: 'integration-rollback', requestFingerprint: 'rollback',
                });
                throw new Error('intentional integration rollback');
            }), /intentional integration rollback/);
            const row = await scoped!.query('SELECT COUNT(*)::int AS count FROM "Movement" WHERE "idempotencyKey" = $1', ['integration-rollback']);
            assert.equal(row.rows[0].count, 0);
        });

        await t.test('serializes concurrent balance changes and prevents negative stock', async () => {
            await service.recordMovement(actor, {
                ...opening, siteId: '12', quantityDelta: 1,
                reference: { type: 'OPENING_STOCK_IMPORT', id: '107' },
                idempotencyKey: 'integration-concurrent-opening',
            });            const changes = await Promise.allSettled([82, 83].map((lineId) => service.recordMovement(actor, {
                skuId: '2', siteId: '12', quantityDelta: -1,
                reference: { type: 'COUNT_APPROVAL', id: String(lineId) },
                reason: 'concurrent count adjustment', idempotencyKey: `integration-concurrent-${lineId}`,
            })));
            assert.equal(changes.filter((result) => result.status === 'fulfilled').length, 1);
            const rejected = changes.find((result) => result.status === 'rejected');
            assert.ok(rejected && rejected.status === 'rejected' && rejected.reason instanceof InsufficientStockError);
            assert.equal(await service.getOnHand(actor, '2', '12'), 0);
        });
    } finally {
        await scoped?.end();
        if (schemaCreated) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
        await admin.end();
    }
});
