import type { StockMovement, StockScope } from './stock-movement.js';

/** 
 * Input for appending a stock movement to the ledger 
 */
export interface AppendStockMovementInput extends StockScope {
    readonly quantityDelta: number;
    readonly reference: StockMovement['reference'];
    readonly reason: string;
    readonly actorUserId: string;
    readonly idempotencyKey: string;
    readonly requestFingerprint: string;
}

/**
 * Transaction for appending stock movements to the ledger
 */
export interface StockLedgerTransaction {
    query<T extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
        values?: readonly unknown[],
    ): Promise<{ rows: T[]; rowCount: number | null }>;
    lockIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<void>;
    findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<StockMovement | null>;
    lockBalance(scope: StockScope): Promise<void>;
    sumMovements(scope: StockScope): Promise<number>;
    appendMovement(input: AppendStockMovementInput): Promise<StockMovement>;
}


/**
 * Repository for appending stock movements to the ledger
 */
export interface StockLedgerRepository {
    transaction<T>(
        work: (tx: StockLedgerTransaction) => Promise<T>
    ): Promise<T>;
}
