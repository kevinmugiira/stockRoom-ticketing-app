import type { MovementReference } from '../../contracts/movement-reference.contract.js'; 

/**
 * Scope of a stock movement, which identifies the tenant, SKU, and site.
 */
export interface StockScope { 
    readonly tenantId: string;
    readonly skuId: string;
    readonly siteId: string;
}

/**
 * The stock movement record in the ledger.
 */
export interface StockMovement extends StockScope {
    readonly id: string;
    readonly quantityDelta: number;
    readonly reference: MovementReference;
    readonly reason: string;
    readonly actorId: string;
    readonly idempotencyKey: string;
    readonly requestFingerprint: string;
    readonly createdAt: Date;
}

/**
 * Input for appending a stock movement to the ledger.
 */
export interface RecordStockMovementInput {
    readonly skuId: string;
    readonly siteId: string;
    readonly quantityDelta: number;
    readonly reference: MovementReference;
    readonly reason: string;
    readonly idempotencyKey: string;
}

/**
 * Result of recording a stock movement, including the movement record, the new on-hand quantity, and whether it was a replay.
 */
export interface RecordStockMovementResult {
    readonly movement: StockMovement;
    readonly onHand: number;
    readonly replayed: boolean;
}