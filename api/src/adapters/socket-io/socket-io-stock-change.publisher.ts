import type { Server } from 'socket.io';
import type {
    StockChange,
    StockChangePublisher,
} from '../../contracts/stock-change-publisher.contract.js';

export class SocketIoStockChangePublisher implements StockChangePublisher {
    constructor(private readonly io: Server) {}

    publish(change: StockChange): void {
        this.io.to(`tenant:${change.tenantId}`).emit('stock:changed', {
            tenantId: change.tenantId,
            siteId: change.siteId,
            skuId: change.skuId,
            occurredAt: new Date().toISOString(),
        });
    }
}