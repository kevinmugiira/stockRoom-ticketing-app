// @ts-ignore Node.js test runner types may not be configured in this project.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AuthenticatedActor } from '../contracts/actor.contract.js';
import type { ProductContract } from '../contracts/product.contract.js';
import type { SiteContract } from '../contracts/site.contract.js';
import type { StockMovement, StockScope } from '../modules/stock-movements/stock-movement.js';
import type { AppendStockMovementInput, StockLedgerRepository, StockLedgerTransaction } from '../modules/stock-movements/stock-ledger.port.js';
import { IdempotencyConflictError, InsufficientStockError, SiteAccessDeniedError, StockNotFoundError, UnsupportedMovementSourceError } from '../modules/stock-movements/stock-ledger.errors.js';
import { StockLedgerService } from '../modules/stock-movements/stocke-ledger.service.js';
import type { StockChange, StockChangePublisher } from '../contracts/stock-change-publisher.contract.js';

const actor: AuthenticatedActor = { 
                                    userId: 'user-1', 
                                    tenantId: 'tenant-1', 
                                    role: 'STORE_MANAGER',
                                    siteIds: ['site-1'] 
};



class FakeRepository implements StockLedgerRepository {
    readonly movements: StockMovement[] = [];
    private sequence = 0;
    transactionCommitted = false;

    async transaction<T>(work: (tx: StockLedgerTransaction) => Promise<T>): Promise<T> {
        const tx: StockLedgerTransaction = {
            query: async () => ({ rows: [], rowCount: 0 }),
            lockIdempotencyKey: async () => {},
            findByIdempotencyKey: async (tenant, key) => 
                this.movements.find(m => m.tenantId === tenant && m.idempotencyKey === key) ?? null,
            lockBalance: async () => {},
            sumMovements: async (scope: StockScope) => 
                this.movements.filter(m => m.tenantId === 
                    scope.tenantId && m.skuId === 
                    scope.skuId && m.siteId === 
                    scope.siteId).reduce((n, m) => n + m.quantityDelta, 0),
            appendMovement: async (input: AppendStockMovementInput) => {
                const row: StockMovement = {
                        tenantId: input.tenantId,
                        skuId: input.skuId,
                        siteId: input.siteId,
                        quantityDelta: input.quantityDelta,
                        reference: input.reference,
                        reason: input.reason,
                        actorId: input.actorUserId,
                        idempotencyKey: input.idempotencyKey,
                        requestFingerprint: input.requestFingerprint,
                        id: String(++this.sequence),
                        createdAt: new Date(),
                    };
                this.movements.push(row);
                return row;
            },
        };
        const result = await work(tx);
        this.transactionCommitted = true;
        return result;
    }
}


class FakeStockChangePublisher implements StockChangePublisher {
    readonly changes: StockChange[] = [];
    readonly commitStates: boolean[] = [];

    constructor(private readonly isCommitted: () => boolean) {}

    publish(change: StockChange): void {
        this.changes.push(change);
        this.commitStates.push(this.isCommitted());
    }
}


const products: ProductContract = {
    findSku: async (tenantId, id) => ({ id, tenantId })
};

const sites: SiteContract = {
    findSite: async (tenantId, id) => ({ id, tenantId })
};

function setup() {
    const repository = new FakeRepository();
    const publisher = new FakeStockChangePublisher(
        () => repository.transactionCommitted,
    );

    return {
        repository,
        publisher,
        service: new StockLedgerService(
            repository,
            products,
            sites,
            publisher,
        ),
    };
}

const input = {
    skuId: 'sku-1',
    siteId: 'site-1',
    quantityDelta: 12,
    reference: { 
        type: 'OPENING_STOCK_IMPORT' as const,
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

test('tenant members can read stock at another site while movement writes remain site-scoped', async () => {
    const { service } = setup();
    await assert.rejects(service.recordMovement(actor, { ...input, siteId: 'site-2' }), SiteAccessDeniedError);
    assert.equal(await service.getOnHand(actor, 'sku-1', 'site-2'), 0);
});

test('hides foreign-tenant SKU references behind not-found', async () => {
    const foreign: ProductContract = { findSku: async (_tenant, id) => ({ id, tenantId: 'other-tenant' }) };
    const service = new StockLedgerService(new FakeRepository(), foreign, sites);
    await assert.rejects(service.recordMovement(actor, input), StockNotFoundError);
});

test('rejects zero and fractional quantities', async () => {
    const { service } = setup();
    await assert.rejects(service.recordMovement(actor, { ...input, quantityDelta: 0 }), /non-zero safe integer/);
    await assert.rejects(service.recordMovement(actor, { ...input, quantityDelta: 1.5 }), /non-zero safe integer/);
});
test('manual adjustments are delegated to repository approval validation while daily sales stays unsupported', async () => {
    const { repository, service } = setup();
    await service.recordMovement(actor, {
        ...input,
        reference: { type: 'MANUAL_ADJUSTMENT', id: '1' },
    });
    assert.equal(repository.movements.length, 1);
    assert.deepEqual(repository.movements[0].reference, { type: 'MANUAL_ADJUSTMENT', id: '1' });
    await assert.rejects(
        service.recordMovement(actor, {
            ...input,
            reference: { type: 'DAILY_SOLD_ENTRY', id: '1' },
        }),
        /sales source integration is not yet implemented/,
    );
    assert.equal(repository.movements.length, 1);
});

test('idempotency fingerprint includes the actor user ID', async () => {
    const { service } = setup();
    await service.recordMovement(actor, input);
    const retryingActor = { ...actor, userId: 'user-2' };
    await assert.rejects(
        service.recordMovement(retryingActor, input),
        IdempotencyConflictError,
    );
});

test('idempotent replay reports the current ledger balance', async () => {
    const { service } = setup();
    await service.recordMovement(actor, input);
    await service.recordMovement(actor, {
        ...input,
        quantityDelta: 3,
        reference: { type: 'COUNT_APPROVAL', id: 'count-line-2' },
        idempotencyKey: 'count-adjustment-2',
    });
    const replay = await service.recordMovement(actor, input);
    assert.equal(replay.replayed, true);
    assert.equal(replay.onHand, 15);
});


test('publishes one stock change only after the transaction commits', async () => {
    const { publisher, service } = setup();

    await service.recordMovement(actor, input);

    assert.equal(publisher.changes.length, 1);
    assert.deepEqual(publisher.changes[0], {
        tenantId: actor.tenantId,
        siteId: input.siteId,
        skuId: input.skuId,
    });
    assert.deepEqual(publisher.commitStates, [true]);
});

test('does not publish another notification for an idempotent replay', async () => {
    const { publisher, service } = setup();

    await service.recordMovement(actor, input);
    await service.recordMovement(actor, input);

    assert.equal(publisher.changes.length, 1);
    assert.deepEqual(publisher.commitStates, [true]);
});

test('does not publish a notification when the transaction fails', async () => {
    const { publisher, service } = setup();

    await assert.rejects(
        service.recordMovement(actor, {
            ...input,
            quantityDelta: -1,
        }),
        InsufficientStockError,
    );

    assert.equal(publisher.changes.length, 0);
});
