export class PurchaseReceivingError extends Error {
    constructor(message: string, readonly code: string, readonly status: number) {
        super(message);
        this.name = new.target.name;
    }
}

export class ReceivingValidationError extends PurchaseReceivingError {
    constructor(message: string) { super(message, 'INVALID_RECEIPT', 400); }
}

export class PurchaseOrderNotFoundError extends PurchaseReceivingError {
    constructor() { super('Purchase order was not found.', 'PURCHASE_ORDER_NOT_FOUND', 404); }
}

export class ReceivingSiteForbiddenError extends PurchaseReceivingError {
    constructor(message = 'You are not permitted to receive stock at this site.') { super(message, 'SITE_ACCESS_DENIED', 403); }
}

export class ReceivingPermissionDeniedError extends PurchaseReceivingError {
    constructor() { super('The authenticated role is not permitted to perform purchase receiving.', 'FORBIDDEN', 403); }
}

export class OverReceiptError extends PurchaseReceivingError {
    constructor(readonly purchaseOrderLineId: string, readonly outstanding: number, readonly requested: number) {
        super(`Receipt quantity exceeds the ${outstanding} pieces outstanding for purchase order line ${purchaseOrderLineId}.`, 'OVER_RECEIPT', 409);
    }
}
