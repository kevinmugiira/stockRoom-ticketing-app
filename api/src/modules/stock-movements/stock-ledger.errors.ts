

export class StockLedgerError extends Error {
    constructor(message: string, readonly code: string) {
        super(message);
        this.name = new.target.name;
    }
}

/** 
 * Error thrown when an invalid stock movement is attempted.  
 */
export class InvalidMovementError extends StockLedgerError {
    constructor(message: string) {
        super(message, 'INVALID_MOVEMENT');
    }
}

/** 
 * Error thrown when that stock reference is not present
 */
export class StockNotFoundError extends StockLedgerError {
    constructor() {
        super('SKU or site was not found.', 'STOCK_REFERENCE_NOT_FOUND');
    }
}

/** 
 * Error thrown when a user tries recording a stock movement at a site they don't have access to
 */
export class SiteAccessDeniedError extends StockLedgerError {
    constructor() {
        super('You are not permitted to record stock movements at this site.', 'SITE_ACCESS_DENIED');
    }
}

/** 
 * Error thrown when the amount of stock is not the expected one
 */
export class InsufficientStockError extends StockLedgerError {
    constructor(readonly available: number, readonly requestedOutflow: number) {
        super('The movement would reduce on-hand stock below zero.', 'INSUFFICIENT_STOCK');
    }
}

/** 
 * Error thrown when an idempotency key is used in multiple requests
 */
export class IdempotencyConflictError extends StockLedgerError {
    constructor() {
        super('This idempotency key was already used for a different movement.', 'IDEMPOTENCY_KEY_REUSED');
    }
}
export class UnsupportedMovementSourceError extends StockLedgerError {
    constructor() {
        super('Daily sold entries are unsupported because the sales source integration is not yet implemented.', 'UNSUPPORTED_MOVEMENT_SOURCE');
    }
}
