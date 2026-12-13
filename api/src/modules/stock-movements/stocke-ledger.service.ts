import type { AuthenticatedActor } from '../../contracts/actor.contract';
import type { ProductContract } from '../../contracts/product.contract';
import type { SiteContract} from '../../contracts/site.contract';
import type { StockLedgerRepository } from './stock-ledger.port';
import { IdempotencyConflictError, InsufficientStockError, InvalidMovementError, SiteAccessDeniedError, StockNotFoundError } from './stock-ledger.errors';
import type { RecordStockMovementInput, RecordStockMovementResult } from './stock-movement';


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
    ) {}

    // record a stock movement in the ledger
    async recordMovement(actor: AuthenticatedActor, input: RecordStockMovementInput): Promise<RecordStockMovementResult> {
        validateQuantity(input.quantityDelta);
        const skuId = required(input.skuId, 'skuId');
        const siteId = required(input.siteId, 'siteId');
        const reason = required(input.reason, 'reason');
        const idempotencyKey = required(input.idempotencyKey, 'idempotencyKey');
        const referenceId = required(input.reference.id, 'reference.id');
        if (!actor.userId.trim() || !actor.tenantId.trim())
            throw new InvalidMovementError('Authenticated actor context is incomplete.');

        // check if the actor has access to the site
        if (!actor.siteIds.includes(siteId)) 
            throw new SiteAccessDeniedError();

        // check if the SKU and site exist and belong to the same tenant as the actor concurrently
        const [sku, site] = await Promise.all([
            this.products.findSku(actor.tenantId, skuId),
            this.sites.findSite(actor.tenantId, siteId),
        ]);

        // Ensure the SKU and site exist and belong to the same tenant as the actor
        if (
            !sku || 
            sku.tenantId !== actor.tenantId || 
            sku.id !== skuId || 
            !site || 
            site.tenantId !== actor.tenantId || 
            site.id !== siteId)
            throw new StockNotFoundError();

        // Normalize the input for recording the stock movement
        const normalized: RecordStockMovementInput = {
            skuId,
            siteId,
            quantityDelta: input.quantityDelta,
            reference: { 
                type: input.reference.type,
                id: referenceId
            },
            reason,
            idempotencyKey,
        };

        // Generate a fingerprint for the request to check for idempotency
        const fingerprint = requestFingerprint(actor, normalized);

        // Define the scope of the stock movement for locking and summing movements
        const scope = { 
            tenantId: actor.tenantId,
            skuId,
            siteId
        };

        return this.repository.transaction(async (tx) => {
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
        });
    }

    async getOnHand(actor: AuthenticatedActor, skuId: string, siteId: string): Promise<number> {

        // Validate the input parameters for SKU and site
        const sku = required(skuId, 'skuId');
        const site = required(siteId, 'siteId');

        // Check if the actor has access to the site
        if (!actor.siteIds.includes(site))
            throw new SiteAccessDeniedError();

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
}