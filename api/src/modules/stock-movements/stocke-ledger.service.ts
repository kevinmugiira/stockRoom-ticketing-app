import type { AuthenticatedActor } from '../../contracts/actor.contract.js';
import type { ProductContract } from '../../contracts/product.contract.js';
import type { SiteContract} from '../../contracts/site.contract.js';
import type { StockLedgerRepository, StockLedgerTransaction } from './stock-ledger.port.js';
import { IdempotencyConflictError, InsufficientStockError, InvalidMovementError, SiteAccessDeniedError, StockNotFoundError, UnsupportedMovementSourceError } from './stock-ledger.errors.js';
import type { RecordStockMovementInput, RecordStockMovementResult } from './stock-movement.js';
import {
    noOpStockChangePublisher,
    type StockChangePublisher,
} from '../../contracts/stock-change-publisher.contract.js';


/** 
 * Validate the input from the user 
 */
function required(value: string, field: string): string {
    const v = value.trim();
    if (!v) throw new InvalidMovementError(`${field} is required.`);
    return v;
}

/** 
 * get the fingerprint of the request to check for idempotency 
*/
function requestFingerprint(actor: AuthenticatedActor, input: RecordStockMovementInput): string {
    return JSON.stringify([
                            actor.userId, 
                            input.skuId, 
                            input.siteId, 
                            input.quantityDelta,
                            input.reference.type,
                            input.reference.id,
                            input.reason.trim()
                        ])
    ;
}

/**
 * Validate the quantity of the stock
 */
function validateQuantity(delta: number): void {
    if (!Number.isSafeInteger(delta) || delta === 0)
        throw new InvalidMovementError('quantityDelta must be a non-zero safe integer number of pieces.')
}


/**
 * Service for recording stock movements in the ledger.
 */
export class StockLedgerService {
    constructor(
        private readonly repository: StockLedgerRepository,
        private readonly products: ProductContract,
        private readonly sites: SiteContract,
        private readonly stockChangePublisher: StockChangePublisher = noOpStockChangePublisher,
    ) {}

    // record a stock movement in the ledger
    async recordMovement(
            actor: AuthenticatedActor,
            input: RecordStockMovementInput,
        ): Promise<RecordStockMovementResult> {
            const result = await this.repository.transaction(
                (tx) => this.recordMovementInTransaction(actor, input, tx)
            );

            // Publish only after the database transaction has committed.
            // An idempotent replay does not represent a new stock change.
            if (!result.replayed) {
                try {
                    this.stockChangePublisher.publish({
                        tenantId: result.movement.tenantId,
                        siteId: result.movement.siteId,
                        skuId: result.movement.skuId,
                    });
                } catch {
                    // A notification failure must not turn a committed
                    // stock movement into a failed API operation.
                    console.error('Failed to publish stock change notification.');
                }
            }

            return result;
        }

    /** Append a movement using a caller-owned transaction. The caller must commit or roll back it. */
    async recordMovementInTransaction(
        actor: AuthenticatedActor,
        input: RecordStockMovementInput,
        tx: StockLedgerTransaction,
    ): Promise<RecordStockMovementResult> {
        validateQuantity(input.quantityDelta);
        if (input.reference.type === 'DAILY_SOLD_ENTRY') throw new UnsupportedMovementSourceError();
        const skuId = required(input.skuId, 'skuId');
        const siteId = required(input.siteId, 'siteId');
        const reason = required(input.reason, 'reason');
        const idempotencyKey = required(input.idempotencyKey, 'idempotencyKey');
        const referenceId = required(input.reference.id, 'reference.id');
        if (!actor.userId.trim() || !actor.tenantId.trim())
            throw new InvalidMovementError('Authenticated actor context is incomplete.');
        if (!actor.siteIds.includes(siteId)) throw new SiteAccessDeniedError();

        const [sku, site] = await Promise.all([
            this.products.findSku(actor.tenantId, skuId),
            this.sites.findSite(actor.tenantId, siteId),
        ]);
        if (!sku || sku.tenantId !== actor.tenantId || sku.id !== skuId ||
            !site || site.tenantId !== actor.tenantId || site.id !== siteId)
            throw new StockNotFoundError();

        const normalized: RecordStockMovementInput = {
            skuId, siteId, quantityDelta: input.quantityDelta,
            reference: { type: input.reference.type, id: referenceId },
            reason, idempotencyKey,
        };
        const fingerprint = requestFingerprint(actor, normalized);
        const scope = { 
            tenantId: actor.tenantId,
            skuId,
            siteId
        };

            // Always lock idempotency first, then balance, to keep lock ordering consistent.
            await tx.lockIdempotencyKey(actor.tenantId, idempotencyKey);
            const prior = await tx.findByIdempotencyKey(actor.tenantId, idempotencyKey);

            // Check if a prior movement exists with the same idempotency key
            if (prior) {
                if (prior.requestFingerprint !== fingerprint)
                    throw new IdempotencyConflictError();

                // If the fingerprint matches, return the prior movement and its on-hand quantity
                const onHand = await tx.sumMovements({ 
                    tenantId: prior.tenantId, 
                    skuId: prior.skuId, 
                    siteId: prior.siteId 
                });
                return { 
                    movement: prior, 
                    onHand, 
                    replayed: true 
                };
            }

            // Lock the balance for the stock scope and calculate the new on-hand quantity(a.k.a the new balance)
            await tx.lockBalance(scope);
            const before = await tx.sumMovements(scope);
            const after = before + input.quantityDelta;

            // Ensure the resulting quantity is a safe integer and not negative
            if (!Number.isSafeInteger(after) || after < 0)
                throw new InsufficientStockError(before, Math.abs(input.quantityDelta));

            // Append the new stock movement to the ledger and return the result
            const movement = await tx.appendMovement({
                ...scope,
                quantityDelta: input.quantityDelta,
                reference: normalized.reference,
                reason,
                actorUserId: actor.userId,
                idempotencyKey,
                requestFingerprint: fingerprint,
            });

            return {
                movement,
                onHand: await tx.sumMovements(scope),
                replayed: false
            };
    }

    async getOnHand(actor: AuthenticatedActor, skuId: string, siteId: string): Promise<number> {

        // Validate the input parameters for SKU and site
        const sku = required(skuId, 'skuId');
        const site = required(siteId, 'siteId');

        // Check if the SKU and site exist and belong to the same tenant as the actor concurrently
        const [product, location] = await Promise.all([
            this.products.findSku(actor.tenantId, sku),
            this.sites.findSite(actor.tenantId, site),
        ]);

        // Ensure the SKU and site exist and belong to the same tenant as the actor
        if (
            !product || 
            product.tenantId !== actor.tenantId || 
            product.id !== sku ||
            !location || 
            location.tenantId !== actor.tenantId || 
            location.id !== site)
            throw new StockNotFoundError()
        ;

        // Return the on-hand quantity (balance) for the specified SKU and site by summing the movements in a transaction
        return this.repository.transaction((tx) => 
            tx.sumMovements({
                tenantId: actor.tenantId,
                skuId: sku,
                siteId: site
            })
        );
    }

    /** R2: any active tenant member may view all site balances; write operations still require assignment. */
    async getStockBySite(actor: AuthenticatedActor, skuId: string): Promise<{
        productId: string;
        sites: Array<{ siteId: string; onHand: number }>;
        inTransit: Array<{ transferId: string; fromSiteId: string; toSiteId: string; quantity: number }>;
    }> {
        const sku = required(skuId, 'skuId');
        const product = await this.products.findSku(actor.tenantId, sku);
        if (!product || product.id !== sku || product.tenantId !== actor.tenantId) throw new StockNotFoundError();
        return this.repository.transaction(async (tx) => {
            const [siteRows, transitRows] = await Promise.all([
                tx.query<{ siteId: number; onHand: string | number } & Record<string, unknown>>(`
                    SELECT s."id" AS "siteId", COALESCE(SUM(m."quantityDelta"), 0)::bigint AS "onHand"
                    FROM "Site" s
                    LEFT JOIN "Movement" m ON m."tenantId" = s."tenantId" AND m."siteId" = s."id" AND m."skuId" = $2
                    WHERE s."tenantId" = $1 AND s."isActive" = TRUE
                    GROUP BY s."id" ORDER BY s."id"
                `, [Number(actor.tenantId), Number(sku)]),
                tx.query<{ transferId: number; fromSiteId: number; toSiteId: number; quantity: string | number } & Record<string, unknown>>(`
                    SELECT st."id" AS "transferId", st."fromSiteId", st."toSiteId",
                           GREATEST(ABS(dispatch."quantityDelta") - COALESCE(receipt."quantityDelta", 0), 0)::bigint AS "quantity"
                    FROM "StockTransfer" st
                    JOIN "StockTransferLine" stl ON stl."tenantId" = st."tenantId" AND stl."transferId" = st."id"
                    JOIN "Movement" dispatch ON dispatch."tenantId" = stl."tenantId"
                        AND dispatch."transferLineId" = stl."id" AND dispatch."type" = 'TRANSFER_DISPATCH'
                    LEFT JOIN "Movement" receipt ON receipt."tenantId" = stl."tenantId"
                        AND receipt."transferLineId" = stl."id" AND receipt."type" = 'TRANSFER_RECEIPT'
                    WHERE st."tenantId" = $1 AND stl."skuId" = $2
                      AND ABS(dispatch."quantityDelta") > COALESCE(receipt."quantityDelta", 0)
                    ORDER BY st."id", stl."id"
                `, [Number(actor.tenantId), Number(sku)]),
            ]);
            return {
                productId: sku,
                sites: siteRows.rows.map((row) => ({ siteId: String(row.siteId), onHand: Number(row.onHand) })),
                inTransit: transitRows.rows.map((row) => ({
                    transferId: String(row.transferId), fromSiteId: String(row.fromSiteId),
                    toSiteId: String(row.toSiteId), quantity: Number(row.quantity),
                })),
            };
        });
    }
}
