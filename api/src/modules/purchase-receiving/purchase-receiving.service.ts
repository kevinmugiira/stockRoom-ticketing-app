import { createHash } from 'node:crypto';
import type { AuthenticatedActor } from '../../contracts/actor.contract.js';
import type { StockLedgerRepository, StockLedgerTransaction } from '../stock-movements/stock-ledger.port.js';
import type { StockLedgerService } from '../stock-movements/stocke-ledger.service.js';
import { IdempotencyConflictError } from '../stock-movements/stock-ledger.errors.js';
import { OverReceiptError, PurchaseOrderNotFoundError, ReceivingPermissionDeniedError, ReceivingSiteForbiddenError, ReceivingValidationError } from './purchase-receiving.errors.js';
import {
    noOpStockChangePublisher,
    type StockChangePublisher,
} from '../../contracts/stock-change-publisher.contract.js';

export interface ReceivePurchaseOrderLineInput {
    readonly purchaseOrderLineId: string;
    readonly skuId: string;
    readonly quantityPieces: number;
}
export interface ReceivePurchaseOrderSetInput {
    readonly packDefinitionId: string;
    readonly quantitySets: number;
}
export interface ReceivePurchaseOrderInput {
    readonly challanNumber: string;
    readonly idempotencyKey: string;
    readonly lines?: readonly ReceivePurchaseOrderLineInput[];
    readonly sets?: readonly ReceivePurchaseOrderSetInput[];
}

interface PurchaseOrderRow extends Record<string, unknown> {
    id: number; tenantId: number; siteId: number; orderNumber: string; status: string;
}
interface PurchaseOrderLineRow extends Record<string, unknown> {
    id: number; tenantId: number; purchaseOrderId: number; skuId: number; quantityOrdered: number; season: string | null;
}
interface QuantityRow extends Record<string, unknown> { quantityReceived: string | number; }
interface ReceiptRow extends Record<string, unknown> { id: number; receivedAt: Date; }
interface MembershipRow extends Record<string, unknown> { id: number; }
interface PackComponentRow extends Record<string, unknown> {
    skuId: number; piecesPerSet: number; styleId: number; colourId: number; skuStyleId: number; skuColourId: number;
}

interface PlannedReceiptLine {
    purchaseOrderLineId: number; skuId: number; quantityPieces: number;
    packDefinitionId: number | null; setsReceived: number | null; season: string | null;
}

function id(value: string, name: string): number {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > 2_147_483_647)
        throw new ReceivingValidationError(`${name} must be a positive PostgreSQL integer ID.`);
    return parsed;
}
function required(value: string, name: string): string {
    if (typeof value !== 'string' || !value.trim()) throw new ReceivingValidationError(`${name} is required.`);
    return value.trim();
}
function assertReceiver(actor: AuthenticatedActor): void {
    if (actor.role !== 'GODOWN_IN_CHARGE') throw new ReceivingPermissionDeniedError();
}
function fingerprint(actor: AuthenticatedActor, tenantId: number, purchaseOrderId: number, challan: string, lines: readonly PlannedReceiptLine[]): string {
    const normalizedLines = [...lines]
        .map((line) => [line.purchaseOrderLineId, line.skuId, line.quantityPieces, line.packDefinitionId, line.setsReceived])
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    return createHash('sha256').update(JSON.stringify([actor.userId, tenantId, purchaseOrderId, challan, normalizedLines])).digest('hex');
}

export interface ReceivedOrderLine {
    purchaseOrderLineId: string;
    skuId: string;
    quantityOrdered: number;
    previouslyReceived: number;
    newlyReceived: number;
    quantityReceived: number;
    quantityOutstanding: number;
    season: string | null;
    setReceipts: Array<{ packDefinitionId: string; quantitySets: number }>;
}

export class PurchaseReceivingService {
    constructor(
        private readonly repository: StockLedgerRepository,
        private readonly ledger: StockLedgerService,
        private readonly stockChangePublisher: StockChangePublisher = noOpStockChangePublisher,
    ) {}

    async getPurchaseOrder(actor: AuthenticatedActor, purchaseOrderId: string) {
        assertReceiver(actor);
        const orderId = id(purchaseOrderId, 'purchaseOrderId');
        return this.repository.transaction(async (tx) => {
            const orderResult = await tx.query<PurchaseOrderRow>(`
                SELECT "id", "tenantId", "siteId", "orderNumber", "status"
                FROM "PurchaseOrder" WHERE "tenantId" = $1 AND "id" = $2
            `, [id(actor.tenantId, 'tenantId'), orderId]);
            const order = orderResult.rows[0];
            if (!order) throw new PurchaseOrderNotFoundError();
            if (!actor.siteIds.includes(String(order.siteId))) throw new ReceivingSiteForbiddenError();
            const lines = await tx.query<PurchaseOrderLineRow & QuantityRow>(`
                SELECT pol."id", pol."tenantId", pol."purchaseOrderId", pol."skuId", pol."quantityOrdered", sty."season",
                    COALESCE(SUM(grl."quantityPieces") FILTER (WHERE gr."status" = 'POSTED'), 0)::bigint AS "quantityReceived"
                FROM "PurchaseOrderLine" pol
                JOIN "Sku" sku ON sku."tenantId" = pol."tenantId" AND sku."id" = pol."skuId"
                JOIN "Style" sty ON sty."tenantId" = sku."tenantId" AND sty."id" = sku."styleId"
                LEFT JOIN "GoodsReceiptLine" grl
                    ON grl."tenantId" = pol."tenantId" AND grl."purchaseOrderLineId" = pol."id"
                LEFT JOIN "GoodsReceipt" gr
                    ON gr."tenantId" = grl."tenantId" AND gr."id" = grl."receiptId"
                WHERE pol."tenantId" = $1 AND pol."purchaseOrderId" = $2
                GROUP BY pol."id", sty."season" ORDER BY pol."id"
            `, [order.tenantId, order.id]);
            const receivedTotal = lines.rows.reduce((sum, line) => sum + Number(line.quantityReceived), 0);
            return {
                id: String(order.id), orderNumber: order.orderNumber, siteId: String(order.siteId), status: order.status,
                lines: lines.rows.map((line) => {
                    const received = Number(line.quantityReceived);
                    return {
                        purchaseOrderLineId: String(line.id), skuId: String(line.skuId), season: line.season,
                        quantityOrdered: line.quantityOrdered, quantityReceived: received,
                        quantityOutstanding: line.quantityOrdered - received,
                    };
                }),
                quantityOrdered: lines.rows.reduce((sum, line) => sum + line.quantityOrdered, 0),
                quantityReceived: receivedTotal,
                quantityOutstanding: lines.rows.reduce((sum, line) => sum + line.quantityOrdered - Number(line.quantityReceived), 0),
            };
        });
    }

    async receive(actor: AuthenticatedActor, purchaseOrderId: string, input: ReceivePurchaseOrderInput) {
        assertReceiver(actor);
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ReceivingValidationError('Receipt request body must be a JSON object.');
        if (!actor.userId?.trim() || !actor.tenantId?.trim()) throw new ReceivingValidationError('Authenticated actor context is incomplete.');
        const tenantId = id(actor.tenantId, 'tenantId');
        const orderId = id(purchaseOrderId, 'purchaseOrderId');
        const challanNumber = required(input.challanNumber, 'challanNumber');
        const requestKey = required(input.idempotencyKey, 'idempotencyKey');
        if (input.lines !== undefined && !Array.isArray(input.lines)) throw new ReceivingValidationError('lines must be an array.');
        if (input.sets !== undefined && !Array.isArray(input.sets)) throw new ReceivingValidationError('sets must be an array.');
        if ((!Array.isArray(input.lines) || input.lines.length === 0) && (!Array.isArray(input.sets) || input.sets.length === 0))
            throw new ReceivingValidationError('At least one receipt line or set is required.');

        const transactionResult = await this.repository.transaction(async (tx) => {
            // Lock ordering is request key -> order -> ascending PO lines -> ledger idempotency/balance.
            await tx.lockIdempotencyKey(actor.tenantId, `purchase-receipt:${requestKey}`);
            const orderResult = await tx.query<PurchaseOrderRow>(`
                SELECT "id", "tenantId", "siteId", "orderNumber", "status" FROM "PurchaseOrder"
                WHERE "tenantId" = $1 AND "id" = $2 FOR UPDATE
            `, [tenantId, orderId]);
            const order = orderResult.rows[0];
            if (!order) throw new PurchaseOrderNotFoundError();
            const siteId = String(order.siteId);
            if (!actor.siteIds.includes(siteId)) throw new ReceivingSiteForbiddenError();
            const site = await tx.query(`SELECT 1 FROM "Site" WHERE "tenantId" = $1 AND "id" = $2 AND "isActive" = TRUE`, [tenantId, order.siteId]);
            if (site.rows.length === 0) throw new PurchaseOrderNotFoundError();
            const membershipResult = await tx.query<MembershipRow>(`
                SELECT "id" FROM "StaffMembership" WHERE "tenantId" = $1 AND "userId" = $2 AND "isActive" = TRUE
            `, [tenantId, id(actor.userId, 'actor.userId')]);
            const membership = membershipResult.rows[0];
            if (!membership) throw new ReceivingValidationError('Authenticated actor has no active staff membership in this tenant.');

            const planned: PlannedReceiptLine[] = [];
            for (const line of input.lines ?? []) {
                if (!line || typeof line !== 'object' || Array.isArray(line)) throw new ReceivingValidationError('Each receipt line must be a JSON object.');
                const lineId = id(line.purchaseOrderLineId, 'purchaseOrderLineId');
                const skuId = id(line.skuId, 'skuId');
                if (!Number.isInteger(line.quantityPieces) || line.quantityPieces <= 0 || line.quantityPieces > 2_147_483_647)
                    throw new ReceivingValidationError('quantityPieces must be a positive whole number within the PostgreSQL integer range.');
                planned.push({ purchaseOrderLineId: lineId, skuId, quantityPieces: line.quantityPieces, packDefinitionId: null, setsReceived: null, season: null });
            }

            for (const setInput of input.sets ?? []) {
                if (!setInput || typeof setInput !== 'object' || Array.isArray(setInput)) throw new ReceivingValidationError('Each set receipt must be a JSON object.');
                const packDefinitionId = id(setInput.packDefinitionId, 'packDefinitionId');
                const quantitySets = setInput.quantitySets;
                if (!Number.isInteger(quantitySets) || quantitySets <= 0 || quantitySets > 2_147_483_647)
                    throw new ReceivingValidationError('quantitySets must be a positive whole number.');
                const componentResult = await tx.query<PackComponentRow>(`
                    SELECT pc."skuId", pc."piecesPerSet", pd."styleId", pd."colourId",
                           sku."styleId" AS "skuStyleId", sku."colourId" AS "skuColourId"
                    FROM "PackDefinition" pd
                    JOIN "PackComponent" pc ON pc."tenantId" = pd."tenantId" AND pc."packDefinitionId" = pd."id"
                    JOIN "Sku" sku ON sku."tenantId" = pc."tenantId" AND sku."id" = pc."skuId"
                    WHERE pd."tenantId" = $1 AND pd."id" = $2 AND pd."isActive" = TRUE
                    ORDER BY pc."skuId"
                `, [tenantId, packDefinitionId]);
                if (componentResult.rows.length === 0) throw new ReceivingValidationError(`Pack definition ${packDefinitionId} is missing, inactive, or has no components.`);
                for (const component of componentResult.rows) {
                    if (component.piecesPerSet <= 0 || component.styleId !== component.skuStyleId || component.colourId !== component.skuColourId)
                        throw new ReceivingValidationError(`Pack definition ${packDefinitionId} contains an invalid SKU component.`);
                    const pol = await tx.query<{ id: number } & Record<string, unknown>>(`
                        SELECT "id" FROM "PurchaseOrderLine"
                        WHERE "tenantId" = $1 AND "purchaseOrderId" = $2 AND "skuId" = $3
                    `, [tenantId, orderId, component.skuId]);
                    if (!pol.rows[0]) throw new ReceivingValidationError(`Purchase order does not contain pack component SKU ${component.skuId}.`);
                    const quantityPieces = component.piecesPerSet * quantitySets;
                    if (!Number.isSafeInteger(quantityPieces) || quantityPieces > 2_147_483_647)
                        throw new ReceivingValidationError('Expanded set quantity exceeds the PostgreSQL integer range.');
                    planned.push({
                        purchaseOrderLineId: pol.rows[0].id, skuId: component.skuId, quantityPieces,
                        packDefinitionId, setsReceived: quantitySets, season: null,
                    });
                }
            }

            const orderedIds = [...new Set(planned.map((line) => line.purchaseOrderLineId))].sort((a, b) => a - b);
            const locked = new Map<number, PurchaseOrderLineRow>();
            for (const lineId of orderedIds) {
                const lineResult = await tx.query<PurchaseOrderLineRow>(`
                    SELECT pol."id", pol."tenantId", pol."purchaseOrderId", pol."skuId", pol."quantityOrdered", sty."season"
                    FROM "PurchaseOrderLine" pol
                    JOIN "Sku" sku ON sku."tenantId" = pol."tenantId" AND sku."id" = pol."skuId"
                    JOIN "Style" sty ON sty."tenantId" = sku."tenantId" AND sty."id" = sku."styleId"
                    WHERE pol."tenantId" = $1 AND pol."id" = $2 AND pol."purchaseOrderId" = $3
                    FOR UPDATE OF pol
                `, [tenantId, lineId, orderId]);
                const row = lineResult.rows[0];
                if (!row) throw new PurchaseOrderNotFoundError();
                if (planned.some((line) => line.purchaseOrderLineId === lineId && line.skuId !== row.skuId))
                    throw new ReceivingValidationError(`SKU does not match purchase order line ${lineId}.`);
                locked.set(lineId, row);
            }
            const requestedPieces = new Map<number, number>();
            for (const line of planned) {
                const total = (requestedPieces.get(line.purchaseOrderLineId) ?? 0) + line.quantityPieces;
                if (!Number.isSafeInteger(total) || total > 2_147_483_647) throw new ReceivingValidationError('Combined receipt quantity is outside the supported range.');
                requestedPieces.set(line.purchaseOrderLineId, total);
            }
            // Stable plan order makes the request fingerprint and per-line ledger keys independent of input array order.
            planned.sort((a, b) => a.purchaseOrderLineId - b.purchaseOrderLineId || (a.packDefinitionId ?? 0) - (b.packDefinitionId ?? 0) || a.quantityPieces - b.quantityPieces);
            for (const line of planned) line.season = locked.get(line.purchaseOrderLineId)!.season;
            const requestFingerprint = fingerprint(actor, tenantId, orderId, challanNumber, planned);
            const priorResult = await tx.query<ReceiptRow & { requestFingerprint: string; status: string; challanNumber: string }>(`
                SELECT "id", "receivedAt", "requestFingerprint", "status", "challanNumber"
                FROM "GoodsReceipt" WHERE "tenantId" = $1 AND "idempotencyKey" = $2 FOR UPDATE
            `, [tenantId, requestKey]);
            const prior = priorResult.rows[0];
            if (prior) {
                if (prior.requestFingerprint !== requestFingerprint) {
                    throw new IdempotencyConflictError();
                }

                return {
                    response: await this.receiptResponse(
                        tx,
                        tenantId,
                        prior.id,
                        prior.challanNumber,
                        orderId,
                        siteId,
                        prior.receivedAt,
                    ),
                    replayed: true,
                    affectedSkuIds: [] as string[],
                };
            }

            if (order.status !== 'APPROVED' && order.status !== 'PARTIALLY_RECEIVED' && order.status !== 'RECEIVED') {
                throw new ReceivingValidationError(`Purchase order in status ${order.status} cannot receive goods.`);
            }

            for (const lineId of orderedIds) {
                const totalResult = await tx.query<QuantityRow>(`
                    SELECT COALESCE(SUM(grl."quantityPieces") FILTER (WHERE gr."status" = 'POSTED'), 0)::bigint AS "quantityReceived"
                    FROM "GoodsReceiptLine" grl
                    JOIN "GoodsReceipt" gr ON gr."tenantId" = grl."tenantId" AND gr."id" = grl."receiptId"
                    WHERE grl."tenantId" = $1 AND grl."purchaseOrderLineId" = $2
                `, [tenantId, lineId]);
                const received = Number(totalResult.rows[0]?.quantityReceived ?? 0);
                const requested = requestedPieces.get(lineId)!;
                const outstanding = locked.get(lineId)!.quantityOrdered - received;
                if (requested > outstanding) throw new OverReceiptError(String(lineId), outstanding, requested);
            }
            if (order.status === 'RECEIVED') {
                throw new ReceivingValidationError('A received purchase order cannot accept additional quantities.');
            }

            const receiptResult = await tx.query<ReceiptRow>(`
                INSERT INTO "GoodsReceipt" ("tenantId", "purchaseOrderId", "siteId", "receivedById", "challanNumber", "status", "idempotencyKey", "requestFingerprint")
                VALUES ($1, $2, $3, $4, $5, 'POSTED', $6, $7) RETURNING "id", "receivedAt"
            `, [tenantId, orderId, order.siteId, membership.id, challanNumber, requestKey, requestFingerprint]);
            const receipt = receiptResult.rows[0]!;

            for (const [ordinal, line] of planned.entries()) {
                const receiptLine = await tx.query<{ id: number } & Record<string, unknown>>(`
                    INSERT INTO "GoodsReceiptLine" ("tenantId", "receiptId", "purchaseOrderLineId", "skuId", "quantityPieces", "packDefinitionId", "setsReceived", "season")
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING "id"
                `, [tenantId, receipt.id, line.purchaseOrderLineId, line.skuId, line.quantityPieces, line.packDefinitionId, line.setsReceived, line.season]);
                await this.ledger.recordMovementInTransaction(actor, {
                    skuId: String(line.skuId), siteId, quantityDelta: line.quantityPieces,
                    reference: { type: 'PURCHASE_RECEIPT', id: String(receiptLine.rows[0]!.id) },
                    reason: `Purchase receipt ${challanNumber}`,
                    idempotencyKey: `${requestKey}:purchase-line:${ordinal}`,
                }, tx);
            }

            const orderTotals = await tx.query<{ quantityOrdered: number; quantityReceived: string | number } & Record<string, unknown>>(`
                SELECT pol."quantityOrdered", COALESCE(SUM(grl."quantityPieces") FILTER (WHERE gr."status" = 'POSTED'), 0)::bigint AS "quantityReceived"
                FROM "PurchaseOrderLine" pol
                LEFT JOIN "GoodsReceiptLine" grl ON grl."tenantId" = pol."tenantId" AND grl."purchaseOrderLineId" = pol."id"
                LEFT JOIN "GoodsReceipt" gr ON gr."tenantId" = grl."tenantId" AND gr."id" = grl."receiptId"
                WHERE pol."tenantId" = $1 AND pol."purchaseOrderId" = $2
                GROUP BY pol."id" ORDER BY pol."id"
            `, [tenantId, orderId]);
            const fullyReceived = orderTotals.rows.length > 0 && orderTotals.rows.every((line) => Number(line.quantityReceived) >= line.quantityOrdered);
            await tx.query(`UPDATE "PurchaseOrder" SET "status" = $3 WHERE "tenantId" = $1 AND "id" = $2`, [tenantId, orderId, fullyReceived ? 'RECEIVED' : 'PARTIALLY_RECEIVED']);

            return {
                response: await this.receiptResponse(
                    tx,
                    tenantId,
                    receipt.id,
                    challanNumber,
                    orderId,
                    siteId,
                    receipt.receivedAt,
                ),
                replayed: false,
                affectedSkuIds: [...new Set(planned.map((line) => String(line.skuId)))],
            };
        });

        if (!transactionResult.replayed) {
            for (const skuId of transactionResult.affectedSkuIds) {
                try {
                    this.stockChangePublisher.publish({
                        tenantId: actor.tenantId,
                        siteId: transactionResult.response.receipt.siteId,
                        skuId,
                    });
                } catch {
                    console.error('Failed to publish stock change notification.');
                }
            }
        }

        return transactionResult.response;
    }

    private async receiptResponse(tx: StockLedgerTransaction, tenantId: number, receiptId: number, challanNumber: string, orderId: number, siteId: string, receivedAt: Date) {
        const result = await tx.query<{
            purchaseOrderLineId: number; skuId: number; quantityOrdered: number; season: string | null;
            newlyReceived: string | number; previouslyReceived: string | number;
        } & Record<string, unknown>>(`
            SELECT pol."id" AS "purchaseOrderLineId", pol."skuId", pol."quantityOrdered", sty."season",
                   SUM(currentLine."quantityPieces")::bigint AS "newlyReceived",
                   COALESCE((
                       SELECT SUM(previousLine."quantityPieces")
                       FROM "GoodsReceiptLine" previousLine
                       JOIN "GoodsReceipt" previousReceipt ON previousReceipt."tenantId" = previousLine."tenantId" AND previousReceipt."id" = previousLine."receiptId"
                       WHERE previousLine."tenantId" = pol."tenantId" AND previousLine."purchaseOrderLineId" = pol."id"
                         AND previousReceipt."status" = 'POSTED'
                         AND (previousReceipt."receivedAt" < currentReceipt."receivedAt"
                              OR (previousReceipt."receivedAt" = currentReceipt."receivedAt" AND previousReceipt."id" < currentReceipt."id"))
                   ), 0)::bigint AS "previouslyReceived"
            FROM "GoodsReceiptLine" currentLine
            JOIN "GoodsReceipt" currentReceipt ON currentReceipt."tenantId" = currentLine."tenantId" AND currentReceipt."id" = currentLine."receiptId"
            JOIN "PurchaseOrderLine" pol ON pol."tenantId" = currentLine."tenantId" AND pol."id" = currentLine."purchaseOrderLineId"
            JOIN "Sku" sku ON sku."tenantId" = pol."tenantId" AND sku."id" = pol."skuId"
            JOIN "Style" sty ON sty."tenantId" = sku."tenantId" AND sty."id" = sku."styleId"
            WHERE currentLine."tenantId" = $1 AND currentLine."receiptId" = $2
            GROUP BY pol."tenantId", pol."id", pol."skuId", pol."quantityOrdered", sty."season", currentReceipt."receivedAt", currentReceipt."id"
            ORDER BY pol."id"
        `, [tenantId, receiptId]);
        const setRows = await tx.query<{ purchaseOrderLineId: number; packDefinitionId: number; setsReceived: number } & Record<string, unknown>>(`
            SELECT "purchaseOrderLineId", "packDefinitionId", SUM("setsReceived")::int AS "setsReceived"
            FROM "GoodsReceiptLine" WHERE "receiptId" = $1 AND "packDefinitionId" IS NOT NULL
            GROUP BY "purchaseOrderLineId", "packDefinitionId" ORDER BY "purchaseOrderLineId", "packDefinitionId"
        `, [receiptId]);
        const setsByLine = new Map<number, Array<{ packDefinitionId: string; quantitySets: number }>>();
        for (const row of setRows.rows) {
            const values = setsByLine.get(row.purchaseOrderLineId) ?? [];
            values.push({ packDefinitionId: String(row.packDefinitionId), quantitySets: row.setsReceived });
            setsByLine.set(row.purchaseOrderLineId, values);
        }
        const lines: ReceivedOrderLine[] = result.rows.map((row) => {
            const newlyReceived = Number(row.newlyReceived);
            const previouslyReceived = Number(row.previouslyReceived);
            return {
                purchaseOrderLineId: String(row.purchaseOrderLineId), skuId: String(row.skuId),
                quantityOrdered: row.quantityOrdered, previouslyReceived, newlyReceived,
                quantityReceived: previouslyReceived + newlyReceived,
                quantityOutstanding: row.quantityOrdered - previouslyReceived - newlyReceived,
                season: row.season, setReceipts: setsByLine.get(row.purchaseOrderLineId) ?? [],
            };
        });
        return {
            receipt: { id: String(receiptId), challanNumber, purchaseOrderId: String(orderId), siteId, receivedAt },
            lines,
        };
    }
}
