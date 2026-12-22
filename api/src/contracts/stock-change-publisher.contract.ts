export interface StockChange {
    readonly tenantId: string;
    readonly siteId: string;
    readonly skuId: string;
}

export interface StockChangePublisher {
    publish(change: StockChange): void;
}

export const noOpStockChangePublisher: StockChangePublisher = {
    publish: () => {},
};