// @ts-ignore Node.js test runner types may not be configured in this project.
import test from 'node:test';
import assert from 'node:assert/strict';
import { IdempotencyConflictError, InsufficientStockError, SiteAccessDeniedError, StockNotFoundError } from '../src/modules/stock-movements/stock-ledger.errors';
import { StockLedgerService } from '../src/modules/stock-movements/stocke-ledger.service';
const actor = {
    userId: 'user-1',
    tenantId: 'tenant-1',
    role: 'STORE_MANAGER',
    siteIds: ['site-1']
};
class FakeRepository {
    movements = [];
    sequence = 0;
    async transaction(work) {
        const tx = {
            lockIdempotencyKey: async () => { },
            findByIdempotencyKey: async (tenant, key) => this.movements.find(m => m.tenantId === tenant && m.idempotencyKey === key) ?? null,
            lockBalance: async () => { },
            sumMovements: async (scope) => this.movements.filter(m => m.tenantId ===
                scope.tenantId && m.skuId ===
                scope.skuId && m.siteId ===
                scope.siteId).reduce((n, m) => n + m.quantityDelta, 0),
            appendMovement: async (input) => {
                const row = {
                    ...input, id: `movement-${++this.sequence}`,
                    createdAt: new Date('2026-12-03T00:00:00Z')
                };
                this.movements.push(row);
                return row;
            },
        };
        return work(tx);
    }
}
const products = {
    findSku: async (tenantId, id) => ({ id, tenantId })
};
const sites = {
    findSite: async (tenantId, id) => ({ id, tenantId })
};
function setup() {
    const repository = new FakeRepository();
    return {
        repository,
        service: new StockLedgerService(repository, products, sites)
    };
}
const input = {
    skuId: 'sku-1',
    siteId: 'site-1',
    quantityDelta: 12,
    reference: {
        type: 'OPENING_STOCK_IMPORT',
        id: 'row-1'
    },
    reason: 'Opening stock',
    idempotencyKey: 'opening-row-1',
};
test('appends a movement and derives on-hand from the ledger sum', async () => {
    const { repository, service } = setup();
    const result = await service.recordMovement(actor, input);
    assert.equal(result.onHand, 12);
    assert.equal(result.replayed, false);
    assert.equal(repository.movements.length, 1);
    assert.equal(repository.movements[0]?.actorId, actor.userId);
    assert.ok(repository.movements[0]?.createdAt instanceof Date);
    assert.equal(await service.getOnHand(actor, 'sku-1', 'site-1'), 12);
});
test('rejects a movement that would make stock negative', async () => {
    const { repository, service } = setup();
    await assert.rejects(service.recordMovement(actor, { ...input, quantityDelta: -1 }), InsufficientStockError);
    assert.equal(repository.movements.length, 0);
});
test('identical retry returns original movement without appending', async () => {
    const { repository, service } = setup();
    const first = await service.recordMovement(actor, input);
    const retry = await service.recordMovement(actor, input);
    assert.equal(retry.movement.id, first.movement.id);
    assert.equal(repository.movements.length, 1);
    assert.equal(retry.replayed, true);
    assert.equal(retry.onHand, 12);
});
test('rejects reuse of idempotency key with a different payload', async () => {
    const { service } = setup();
    await service.recordMovement(actor, input);
    await assert.rejects(service.recordMovement(actor, { ...input, quantityDelta: 13 }), IdempotencyConflictError);
});
test('rejects a site outside the authenticated actor scope', async () => {
    const { service } = setup();
    await assert.rejects(service.recordMovement(actor, { ...input, siteId: 'site-2' }), SiteAccessDeniedError);
});
test('hides foreign-tenant SKU references behind not-found', async () => {
    const foreign = { findSku: async (_tenant, id) => ({ id, tenantId: 'other-tenant' }) };
    const service = new StockLedgerService(new FakeRepository(), foreign, sites);
    await assert.rejects(service.recordMovement(actor, input), StockNotFoundError);
});
test('rejects zero and fractional quantities', async () => {
    const { service } = setup();
    await assert.rejects(service.recordMovement(actor, { ...input, quantityDelta: 0 }), /non-zero safe integer/);
    await assert.rejects(service.recordMovement(actor, { ...input, quantityDelta: 1.5 }), /non-zero safe integer/);
});
