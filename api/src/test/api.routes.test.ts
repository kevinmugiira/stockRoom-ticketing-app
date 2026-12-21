// @ts-ignore Node.js test runner types may not be configured in this project.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiApp } from '../app.js';
import { OverReceiptError } from '../modules/purchase-receiving/purchase-receiving.errors.js';
import type { AuthenticatedActor } from '../contracts/actor.contract.js';

const actor: AuthenticatedActor = { userId: '7', tenantId: '3', role: 'GODOWN_IN_CHARGE', siteIds: ['4'] };
const emptyOrder = { id: '2', orderNumber: 'PO-2', siteId: '4', status: 'APPROVED', lines: [], quantityOrdered: 0, quantityReceived: 0, quantityOutstanding: 0 };
const emptyReceipt = { receipt: { id: '1', challanNumber: 'test', purchaseOrderId: '2', siteId: '4', receivedAt: new Date() }, lines: [] };

async function withHttpApp<T>(app: ReturnType<typeof createApiApp>, run: (baseUrl: string) => Promise<T>): Promise<T> {
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Test server did not bind a TCP port.');
    try { return await run(`http://127.0.0.1:${address.port}`); }
    finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

test('movement update, partial update and delete requests are absent and leave stock unchanged', async () => {
    let balance = 12;
    let mutations = 0;
    const app = createApiApp({
        ledger: { getOnHand: async () => balance, getStockBySite: async () => ({ productId: '9', sites: [], inTransit: [] }) },
        receiving: { getPurchaseOrder: async () => emptyOrder, receive: async () => emptyReceipt },
        resolveActor: () => actor,
    });
    await withHttpApp(app, async (baseUrl) => {
        const before = await (await fetch(`${baseUrl}/api/stock/9/sites/4/on-hand`)).json() as { onHand: number };
        for (const method of ['PUT', 'PATCH', 'DELETE']) {
            const response = await fetch(`${baseUrl}/api/stock/movements/91`, {
                method,
                ...(method === 'PUT' || method === 'PATCH' ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ quantityDelta: 100 }) } : {}),
            });
            assert.equal(response.status, 404);
            mutations += response.status === 404 ? 0 : 1;
        }
        const after = await (await fetch(`${baseUrl}/api/stock/9/sites/4/on-hand`)).json() as { onHand: number };
        assert.equal(before.onHand, 12);
        assert.deepEqual(after, before);
        assert.equal(balance, 12);
        assert.equal(mutations, 0);
    });
});

test('purchase receiving routes return a created receipt and map over-receipt to HTTP 409', async () => {
    const app = createApiApp({
        ledger: { getOnHand: async () => 0, getStockBySite: async () => ({ productId: '9', sites: [], inTransit: [] }) },
        receiving: {
            getPurchaseOrder: async () => ({ ...emptyOrder, lines: [{ purchaseOrderLineId: '10', skuId: '11', season: 'FEST26', quantityOrdered: 5, quantityReceived: 3, quantityOutstanding: 2 }] }),
            receive: async () => { throw new OverReceiptError('10', 2, 3); },
        },
        resolveActor: () => actor,
    });
    await withHttpApp(app, async (baseUrl) => {
        const read = await fetch(`${baseUrl}/api/purchase-orders/2`);
        assert.equal(read.status, 200);
        assert.equal((await read.json() as { lines: Array<{ quantityOutstanding: number }> }).lines[0]?.quantityOutstanding, 2);
        const response = await fetch(`${baseUrl}/api/purchase-orders/2/receipts`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ challanNumber: 'test', idempotencyKey: 'test-key', lines: [{ purchaseOrderLineId: '10', skuId: '11', quantityPieces: 3 }] }),
        });
        assert.equal(response.status, 409);
        assert.equal((await response.json() as { code: string }).code, 'OVER_RECEIPT');
    });
});

test('receiving API refuses to trust identity from the request body without authentication middleware', async () => {
    const app = createApiApp({
        ledger: { getOnHand: async () => 0, getStockBySite: async () => ({ productId: '9', sites: [], inTransit: [] }) },
        receiving: { getPurchaseOrder: async () => emptyOrder, receive: async () => emptyReceipt },
        resolveActor: () => null,
    });
    await withHttpApp(app, async (baseUrl) => {
        const response = await fetch(`${baseUrl}/api/purchase-orders/2/receipts`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ tenantId: '3', userId: '7', challanNumber: 'x', lines: [] }),
        });
        assert.equal(response.status, 401);
    });
});

test('all tenant roles can read cross-site stock while non-godown roles cannot post receipts', async () => {
    let stockReads = 0;
    const manager: AuthenticatedActor = { ...actor, role: 'STORE_MANAGER' };
    const app = createApiApp({
        ledger: {
            getOnHand: async () => 0,
            getStockBySite: async () => { stockReads++; return { productId: '9', sites: [{ siteId: '99', onHand: 4 }], inTransit: [] }; },
        },
        receiving: { getPurchaseOrder: async () => emptyOrder, receive: async () => emptyReceipt },
        resolveActor: () => manager,
    });
    await withHttpApp(app, async (baseUrl) => {
        const stock = await fetch(`${baseUrl}/api/v1/stock?productId=9`);
        assert.equal(stock.status, 200);
        assert.deepEqual((await stock.json() as { sites: Array<{ siteId: string }> }).sites.map((site) => site.siteId), ['99']);
        const receipt = await fetch(`${baseUrl}/api/v1/receipts`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ purchaseOrderId: '2', challanNumber: 'x', idempotencyKey: 'x', lines: [] }),
        });
        assert.equal(receipt.status, 403);
        assert.equal(stockReads, 1);
    });
});
