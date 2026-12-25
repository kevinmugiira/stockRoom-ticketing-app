
import type { Pool, PoolClient } from 'pg';

import type {
    AppendStockMovementInput,
    StockLedgerRepository,
    StockLedgerTransaction,
} from '../../modules/stock-movements/stock-ledger.port.js';

import type {
    StockMovement,
    StockScope,
} from '../../modules/stock-movements/stock-movement.js';

import type {
    MovementReference,
} from '../../contracts/movement-reference.contract.js';

import { StockLedgerError, UnsupportedMovementSourceError } from '../../modules/stock-movements/stock-ledger.errors.js';

interface MovementRow {
    id: number;
    tenantId: number;
    skuId: number;
    siteId: number;
    quantityDelta: number;
    type: string;
    sourceType: string;
    sourceId: number | null;
    transferLineId: number | null;
    countLineId: number | null;
    reversalOfId: number | null;
    reason: string;
    actorUserId: number;
    idempotencyKey: string;
    requestFingerprint: string;
    createdAt: Date;
}

interface MembershipRow {
    id: number;
}

function toDatabaseId(value: string, field: string): number {
    const id = Number(value);

    if (!Number.isSafeInteger(id) || id <= 0 || id > 2_147_483_647) {
        throw new StockLedgerError(`${field} must be a positive PostgreSQL integer ID.`, 'INVALID_DATABASE_ID');
    }

    return id;
}

function validateQuantityDelta(quantityDelta: number): void {
    // PostgreSQL Prisma Int fields use a signed 32-bit integer.
    const isPostgresInt =
        Number.isInteger(quantityDelta) &&
        quantityDelta >= -2_147_483_648 &&
        quantityDelta <= 2_147_483_647;

    if (!isPostgresInt || quantityDelta === 0) {
        throw new StockLedgerError(
            'Movement quantity must be a non-zero whole number within the supported integer range.',
            'INVALID_MOVEMENT_QUANTITY',
        );
    }
}

function mapUniqueConstraintError(error: unknown): unknown {
    if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== '23505') return error;
    const constraint = 'constraint' in error ? String(error.constraint) : '';
    if (constraint === 'Movement_tenantId_idempotencyKey_key') return new StockLedgerError('This idempotency key was already used for a different movement.', 'IDEMPOTENCY_KEY_REUSED');
    const messages: Record<string, string> = {
        Movement_purchase_receipt_source_unique: 'This purchase receipt line already has a stock movement.',
        Movement_opening_import_source_unique: 'This opening stock import row already has a stock movement.',
        Movement_transfer_line_type_unique: 'This transfer line already has a movement of this type.',
        Movement_count_line_unique: 'This stock count line already has an adjustment movement.',
        Movement_reversal_original_unique: 'This movement has already been reversed.',
    };
    return new StockLedgerError(messages[constraint] ?? 'A movement already exists for this source.', 'DUPLICATE_MOVEMENT_SOURCE');
}

function requiredReferenceId(
    value: number | null,
    field: string,
): string {
    if (value === null) {
        throw new Error(
            `Movement is missing its ${field} reference.`,
        );
    }

    return String(value);
}

function mapReference(row: MovementRow): MovementReference {
    switch (row.type) {
        case 'TRANSFER_DISPATCH':
            return {
                type: 'TRANSFER_DISPATCH',
                id: requiredReferenceId(
                    row.transferLineId,
                    'transfer line',
                ),
            };

        case 'TRANSFER_RECEIPT':
            return {
                type: 'TRANSFER_RECEIPT',
                id: requiredReferenceId(
                    row.transferLineId,
                    'transfer line',
                ),
            };

        case 'COUNT_ADJUSTMENT':
            return {
                type: 'COUNT_APPROVAL',
                id: requiredReferenceId(
                    row.countLineId,
                    'count line',
                ),
            };

        case 'OPENING_STOCK':
            return {
                type: 'OPENING_STOCK_IMPORT',
                id: requiredReferenceId(
                    row.sourceId,
                    'opening stock import row',
                ),
            };

        case 'PURCHASE_RECEIPT':
            return {
                type: 'PURCHASE_RECEIPT',
                id: requiredReferenceId(
                    row.sourceId,
                    'purchase receipt line',
                ),
            };

        case 'MANUAL_ADJUSTMENT':
            return {
                type: 'MANUAL_ADJUSTMENT',
                id: requiredReferenceId(
                    row.sourceId,
                    'manual adjustment',
                ),
            };

        case 'DAILY_SOLD_ENTRY':
            return {
                type: 'DAILY_SOLD_ENTRY',
                id: requiredReferenceId(
                    row.sourceId,
                    'daily sold entry',
                ),
            };

        case 'REVERSAL':
            return {
                type: 'REVERSAL',
                id: requiredReferenceId(
                    row.reversalOfId,
                    'reversal',
                ),
            };

        default:
            throw new Error(
                `Unsupported database movement type: ${row.type}`,
            );
    }
}



async function rejectDuplicateSource(client: PoolClient, input: AppendStockMovementInput): Promise<void> {
    const tenantId = toDatabaseId(input.tenantId, 'tenantId');
    const sourceId = toDatabaseId(input.reference.id, 'reference.id');
    let query: string;
    let values: (number | string)[];
    switch (input.reference.type) {
        case 'PURCHASE_RECEIPT':
            query = `SELECT EXISTS (SELECT 1 FROM "Movement" WHERE "tenantId" = $1 AND "sourceType" = 'PURCHASE_RECEIPT' AND "sourceId" = $2) AS exists`;
            values = [tenantId, sourceId];
            break;
        case 'OPENING_STOCK_IMPORT':
            query = `SELECT EXISTS (SELECT 1 FROM "Movement" WHERE "tenantId" = $1 AND "sourceType" = 'OPENING_STOCK_IMPORT' AND "sourceId" = $2) AS exists`;
            values = [tenantId, sourceId];
            break;
        case 'TRANSFER_DISPATCH':
        case 'TRANSFER_RECEIPT':
            query = `SELECT EXISTS (SELECT 1 FROM "Movement" WHERE "tenantId" = $1 AND "transferLineId" = $2 AND "type" = $3) AS exists`;
            values = [tenantId, sourceId, input.reference.type];
            break;
        case 'COUNT_APPROVAL':
            query = `SELECT EXISTS (SELECT 1 FROM "Movement" WHERE "tenantId" = $1 AND "countLineId" = $2 AND "type" = 'COUNT_ADJUSTMENT') AS exists`;
            values = [tenantId, sourceId];
            break;
        case 'REVERSAL':
            query = `SELECT EXISTS (SELECT 1 FROM "Movement" WHERE "tenantId" = $1 AND "reversalOfId" = $2 AND "type" = 'REVERSAL') AS exists`;
            values = [tenantId, sourceId];
            break;
        case 'MANUAL_ADJUSTMENT':
            query = `SELECT EXISTS (SELECT 1 FROM "Movement" WHERE "tenantId" = $1 AND "sourceType" = 'MANUAL_ADJUSTMENT' AND "sourceId" = $2) AS exists`;
            values = [tenantId, sourceId];
            break;
        case 'DAILY_SOLD_ENTRY':
            throw new UnsupportedMovementSourceError();
    }
    const result = await client.query<{ exists: boolean }>(query, values);
    if (result.rows[0]?.exists) {
        throw new StockLedgerError(
            'A movement already exists for this business source.',
            'DUPLICATE_MOVEMENT_SOURCE',
        );
    }
}
async function validateMovementSource(
    client: PoolClient,
    input: AppendStockMovementInput,
): Promise<void> {
    const tenantId = toDatabaseId(input.tenantId, 'tenantId');
    const skuId = toDatabaseId(input.skuId, 'skuId');
    const siteId = toDatabaseId(input.siteId, 'siteId');

    const referenceId = toDatabaseId(
        input.reference.id,
        'reference.id',
    );

    const invalidReference = (): never => {
        throw new StockLedgerError(
            'The movement source does not match the requested stock movement.',
            'INVALID_MOVEMENT_REFERENCE',
        );
    };

    // Enforce expected movement directions at the persistence boundary too.
    switch (input.reference.type) {
        case 'PURCHASE_RECEIPT':
        case 'OPENING_STOCK_IMPORT':
        case 'TRANSFER_RECEIPT':
            if (input.quantityDelta <= 0) invalidReference();
            break;
        case 'TRANSFER_DISPATCH':
            if (input.quantityDelta >= 0) invalidReference();
            break;
        case 'COUNT_APPROVAL':
        case 'REVERSAL':
        case 'MANUAL_ADJUSTMENT':
            break;
        case 'DAILY_SOLD_ENTRY':
            throw new UnsupportedMovementSourceError();
    }
    const requirePositiveQuantity = (): void => {
        if (input.quantityDelta <= 0) {
            invalidReference();
        }
    };

    switch (input.reference.type) {
        case 'PURCHASE_RECEIPT': {
            requirePositiveQuantity();

            const result = await client.query(
                `
                SELECT grl."id"
                FROM "GoodsReceiptLine" grl
                INNER JOIN "GoodsReceipt" gr
                    ON gr."tenantId" = grl."tenantId"
                    AND gr."id" = grl."receiptId"
                WHERE grl."tenantId" = $1
                    AND grl."id" = $2
                    AND grl."skuId" = $3
                    AND gr."siteId" = $4
                    AND gr."status" = 'POSTED'
                    AND grl."quantityPieces" = $5
                FOR UPDATE OF grl, gr
                `,
                [
                    tenantId,
                    referenceId,
                    skuId,
                    siteId,
                    input.quantityDelta,
                ],
            );

            if (result.rowCount !== 1) {
                invalidReference();
            }

            return;
        }

        case 'TRANSFER_DISPATCH':
        case 'TRANSFER_RECEIPT': {
            const isDispatch =
                input.reference.type === 'TRANSFER_DISPATCH';

            // Dispatch decreases the source site's stock.
            // Receipt increases the destination site's stock.
            if (isDispatch && input.quantityDelta >= 0) {
                invalidReference();
            }

            if (!isDispatch && input.quantityDelta <= 0) {
                invalidReference();
            }

            const expectedSiteColumn = isDispatch
                ? 'fromSiteId'
                : 'toSiteId';

            const result = await client.query(
                `
                SELECT stl."id"
                FROM "StockTransferLine" stl
                INNER JOIN "StockTransfer" st
                    ON st."tenantId" = stl."tenantId"
                    AND st."id" = stl."transferId"
                WHERE stl."tenantId" = $1
                    AND stl."id" = $2
                    AND stl."skuId" = $3
                    AND st."${expectedSiteColumn}" = $4
                    AND ${
                        isDispatch
                            ? 'stl."quantityDispatched"::bigint = ABS($5::bigint)'
                            : 'stl."quantityReceived" = $5'
                    }
                    ${
                        isDispatch
                            ? ''
                            : `AND EXISTS (
                                SELECT 1
                                FROM "Movement" dispatch
                                WHERE dispatch."tenantId" = stl."tenantId"
                                    AND dispatch."transferLineId" = stl."id"
                                    AND dispatch."type" = 'TRANSFER_DISPATCH'
                                    AND dispatch."skuId" = stl."skuId"
                                    AND dispatch."siteId" = st."fromSiteId"
                                    AND stl."quantityDispatched" IS NOT NULL
                                    AND dispatch."quantityDelta" = -stl."quantityDispatched"
                            )`
                    }
                FOR UPDATE OF stl, st
                `,
                [
                    tenantId,
                    referenceId,
                    skuId,
                    siteId,
                    input.quantityDelta,
                ],
            );

            if (result.rowCount !== 1) {
                invalidReference();
            }

            return;
        }

        case 'COUNT_APPROVAL': {
            const result = await client.query(
                `
                SELECT scl."id"
                FROM "StockCountLine" scl
                INNER JOIN "StockCount" sc
                    ON sc."tenantId" = scl."tenantId"
                    AND sc."id" = scl."countId"
                WHERE scl."tenantId" = $1
                    AND scl."id" = $2
                    AND scl."skuId" = $3
                    AND sc."siteId" = $4
                    AND sc."approvedAt" IS NOT NULL
                    AND scl."countedQuantity" IS NOT NULL
                    AND (
                        scl."countedQuantity"::bigint -
                        scl."systemQuantityAtStart"::bigint
                    ) = $5
                FOR UPDATE OF scl, sc
                `,
                [
                    tenantId,
                    referenceId,
                    skuId,
                    siteId,
                    input.quantityDelta,
                ],
            );

            if (result.rowCount !== 1) {
                invalidReference();
            }

            return;
        }

        case 'MANUAL_ADJUSTMENT': {
            const result = await client.query(
                `
                SELECT adjustment."id"
                FROM "StockAdjustment" adjustment
                INNER JOIN "StaffMembership" requester
                    ON requester."tenantId" = adjustment."tenantId"
                    AND requester."id" = adjustment."createdByMembershipId"
                INNER JOIN "StaffMembership" approver
                    ON approver."tenantId" = adjustment."tenantId"
                    AND approver."id" = adjustment."approvedByMembershipId"
                WHERE adjustment."tenantId" = $1
                    AND adjustment."id" = $2
                    AND adjustment."skuId" = $3
                    AND adjustment."siteId" = $4
                    AND adjustment."quantityDelta" = $5
                    AND adjustment."status" = 'APPROVED'
                    AND adjustment."approvedAt" IS NOT NULL
                    AND adjustment."approvedByMembershipId" IS NOT NULL
                    AND adjustment."postedAt" IS NULL
                    AND approver."userId" = $6
                    AND approver."isActive" = TRUE
                FOR UPDATE OF adjustment
                `,
                [tenantId, referenceId, skuId, siteId, input.quantityDelta, toDatabaseId(input.actorUserId, 'actorUserId')],
            );

            if (result.rowCount !== 1) {
                invalidReference();
            }

            return;
        }

        case 'OPENING_STOCK_IMPORT': {
            requirePositiveQuantity();

            const result = await client.query(
                `
                SELECT r."id"
                FROM "OpeningStockImportRow" r
                INNER JOIN "OpeningStockImport" i
                    ON i."tenantId" = r."tenantId"
                    AND i."id" = r."importId"
                WHERE r."tenantId" = $1
                    AND r."id" = $2
                    AND r."skuId" = $3
                    AND r."siteId" = $4
                    AND r."resolvedPieces" = $5
                    AND i."status" = 'POSTED'
                FOR UPDATE OF r, i
                `,
                [
                    tenantId,
                    referenceId,
                    skuId,
                    siteId,
                    input.quantityDelta,
                ],
            );

            if (result.rowCount !== 1) {
                invalidReference();
            }

            return;
        }

        case 'REVERSAL': {
            if (input.quantityDelta === 0) {
                invalidReference();
            }

            const result = await client.query(
                `
                SELECT original."id"
                FROM "Movement" original
                WHERE original."tenantId" = $1
                    AND original."type" <> 'REVERSAL'
                    AND original."id" = $2
                    AND original."skuId" = $3
                    AND original."siteId" = $4
                    AND original."quantityDelta"::bigint = -($5::bigint)
                FOR UPDATE
                `,
                [
                    tenantId,
                    referenceId,
                    skuId,
                    siteId,
                    input.quantityDelta,
                ],
            );

            if (result.rowCount !== 1) {
                invalidReference();
            }

            return;
        }

        default: {
            const unsupported: never = input.reference.type;

            throw new Error(
                `Unsupported movement reference: ${unsupported}`,
            );
        }
    }
}



function mapMovement(
    row: MovementRow,
    actorUserId?: string,
): StockMovement {
    return {
        id: String(row.id),
        tenantId: String(row.tenantId),
        skuId: String(row.skuId),
        siteId: String(row.siteId),
        quantityDelta: row.quantityDelta,
        reference: mapReference(row),
        reason: row.reason,
        actorId: actorUserId ?? String(row.actorUserId),
        idempotencyKey: row.idempotencyKey,
        requestFingerprint: row.requestFingerprint,
        createdAt: new Date(row.createdAt),
    };
}

function referenceToDatabase(reference: MovementReference) {
    const empty = {
        sourceId: null as number | null,
        transferLineId: null as number | null,
        countLineId: null as number | null,
        reversalOfId: null as number | null,
    };

    const referenceId = toDatabaseId(reference.id, 'reference.id');

    switch (reference.type) {
        case 'PURCHASE_RECEIPT':
            return {
                ...empty,
                type: 'PURCHASE_RECEIPT',
                sourceType: 'PURCHASE_RECEIPT',
                sourceId: referenceId,
            };

        case 'TRANSFER_DISPATCH':
            return {
                ...empty,
                type: 'TRANSFER_DISPATCH',
                sourceType: 'TRANSFER',
                transferLineId: referenceId,
            };

        case 'TRANSFER_RECEIPT':
            return {
                ...empty,
                type: 'TRANSFER_RECEIPT',
                sourceType: 'TRANSFER',
                transferLineId: referenceId,
            };

        case 'COUNT_APPROVAL':
            return {
                ...empty,
                type: 'COUNT_ADJUSTMENT',
                sourceType: 'STOCK_COUNT',
                countLineId: referenceId,
            };

        case 'MANUAL_ADJUSTMENT':
            return {
                ...empty,
                type: 'MANUAL_ADJUSTMENT',
                sourceType: 'MANUAL_ADJUSTMENT',
                sourceId: referenceId,
            };

        case 'DAILY_SOLD_ENTRY':
            throw new UnsupportedMovementSourceError();

        case 'OPENING_STOCK_IMPORT':
            return {
                ...empty,
                type: 'OPENING_STOCK',
                sourceType: 'OPENING_STOCK_IMPORT',
                sourceId: referenceId,
            };

        case 'REVERSAL':
            return {
                ...empty,
                type: 'REVERSAL',
                sourceType: 'REVERSAL',
                reversalOfId: referenceId,
            };
    }
}

export class ActorMembershipNotFoundError extends StockLedgerError {
    constructor() {
        super(
            'The authenticated user has no active staff membership in this organisation.',
            'ACTOR_MEMBERSHIP_NOT_FOUND',
        );
    }
}

export class PostgresStockLedgerRepository
implements StockLedgerRepository {
    constructor(private readonly pool: Pool) {}

    async transaction<T>(
        work: (tx: StockLedgerTransaction) => Promise<T>,
    ): Promise<T> {
        const client = await this.pool.connect();
        let transactionStarted = false;

        try {
            await client.query('BEGIN');
            transactionStarted = true;

            const tx = this.createTransaction(client);
            const result = await work(tx);

            await client.query('COMMIT');
            transactionStarted = false;

            return result;
        } catch (error) {
            if (transactionStarted) {
                try {
                    await client.query('ROLLBACK');
                } catch {
                    // Preserve the original transaction error.
                }
            }

            throw error;
        } finally {
            client.release();
        }
    }

    private createTransaction(
        client: PoolClient,
    ): StockLedgerTransaction {
        return {
            query: async <T extends Record<string, unknown> = Record<string, unknown>>(sql: string, values: readonly unknown[] = []) => {
                const result = await client.query<T>(sql, [...values]);
                return { rows: result.rows, rowCount: result.rowCount };
            },

            lockIdempotencyKey: async (tenantId, idempotencyKey) => {
                const tenant = toDatabaseId(tenantId, 'tenantId');
                const lockKey =
                    `stock-ledger:idempotency:${tenant}:${idempotencyKey}`;

                await client.query(
                    `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
                    [lockKey],
                );
            },

            findByIdempotencyKey: async (tenantId, idempotencyKey) => {
                const tenant = toDatabaseId(tenantId, 'tenantId');

                const result = await client.query<MovementRow>(
                    `
                    SELECT
                        m."id",
                        m."tenantId",
                        m."skuId",
                        m."siteId",
                        m."quantityDelta",
                        m."type"::text AS "type",
                        m."sourceType"::text AS "sourceType",
                        m."sourceId",
                        m."transferLineId",
                        m."countLineId",
                        m."reversalOfId",
                        m."reason",
                        sm."userId" AS "actorUserId",
                        m."idempotencyKey",
                        m."requestFingerprint",
                        m."createdAt"
                    FROM "Movement" m
                    INNER JOIN "StaffMembership" sm
                        ON sm."tenantId" = m."tenantId"
                        AND sm."id" = m."actorMembershipId"
                    WHERE m."tenantId" = $1
                      AND m."idempotencyKey" = $2
                    LIMIT 1
                    `,
                    [tenant, idempotencyKey],
                );

                const row = result.rows[0];

                return row ? mapMovement(row) : null;
            },

            lockBalance: async (scope: StockScope) => {
                const tenant = toDatabaseId(scope.tenantId, 'tenantId');
                const sku = toDatabaseId(scope.skuId, 'skuId');
                const site = toDatabaseId(scope.siteId, 'siteId');

                const lockKey =
                    `stock-ledger:balance:${tenant}:${sku}:${site}`;

                await client.query(
                    `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
                    [lockKey],
                );
            },

            sumMovements: async (scope: StockScope) => {
                const tenant = toDatabaseId(scope.tenantId, 'tenantId');
                const sku = toDatabaseId(scope.skuId, 'skuId');
                const site = toDatabaseId(scope.siteId, 'siteId');

                const result = await client.query<{ total: string }>(
                    `
                    SELECT COALESCE(SUM("quantityDelta"), 0)::text AS total
                    FROM "Movement"
                    WHERE "tenantId" = $1
                      AND "skuId" = $2
                      AND "siteId" = $3
                    `,
                    [tenant, sku, site],
                );

                const total = Number(result.rows[0]?.total ?? 0);

                if (!Number.isSafeInteger(total)) {
                    throw new Error(
                        'Stock balance exceeds the supported safe integer range.',
                    );
                }

                return total;
            },

            appendMovement: async (input: AppendStockMovementInput) => {
                validateQuantityDelta(input.quantityDelta);

                const tenant = toDatabaseId(input.tenantId, 'tenantId');
                const sku = toDatabaseId(input.skuId, 'skuId');
                const site = toDatabaseId(input.siteId, 'siteId');
                const user = toDatabaseId(
                    input.actorUserId,
                    'actorUserId',
                );

                // Resolve the authenticated user to the organisation's
                // active staff membership. Do not use userId as membershipId.
                const membershipResult = await client.query<MembershipRow>(
                    `
                    SELECT "id"
                    FROM "StaffMembership"
                    WHERE "tenantId" = $1
                      AND "userId" = $2
                      AND "isActive" = TRUE
                    LIMIT 1
                    `,
                    [tenant, user],
                );

                const membership = membershipResult.rows[0];

                if (!membership) {
                    throw new ActorMembershipNotFoundError();
                }

                const reference = referenceToDatabase(input.reference);

                await rejectDuplicateSource(client, input);
                await validateMovementSource(client, input);

                const result = await client.query<MovementRow>(
                    `
                    INSERT INTO "Movement" (
                        "tenantId",
                        "skuId",
                        "siteId",
                        "actorMembershipId",
                        "quantityDelta",
                        "type",
                        "sourceType",
                        "sourceId",
                        "transferLineId",
                        "countLineId",
                        "reversalOfId",
                        "reason",
                        "idempotencyKey",
                        "requestFingerprint"
                    )
                    VALUES (
                        $1, $2, $3, $4, $5,
                        $6, $7, $8, $9, $10,
                        $11, $12, $13, $14
                    )
                    RETURNING
                        "id",
                        "tenantId",
                        "skuId",
                        "siteId",
                        "quantityDelta",
                        "type"::text AS "type",
                        "sourceType"::text AS "sourceType",
                        "sourceId",
                        "transferLineId",
                        "countLineId",
                        "reversalOfId",
                        "reason",
                        "idempotencyKey",
                        "requestFingerprint",
                        "createdAt"
                    `,
                    [
                        tenant,
                        sku,
                        site,
                        membership.id,
                        input.quantityDelta,
                        reference.type,
                        reference.sourceType,
                        reference.sourceId,
                        reference.transferLineId,
                        reference.countLineId,
                        reference.reversalOfId,
                        input.reason,
                        input.idempotencyKey,
                        input.requestFingerprint,
                    ],
                ).catch((error: unknown) => {
                    throw mapUniqueConstraintError(error);
                });

                const row = result.rows[0];

                if (!row) {
                    throw new Error('Movement insert returned no row.');
                }

                if (input.reference.type === 'MANUAL_ADJUSTMENT') {
                    const postedAdjustment = await client.query(
                        `
                        UPDATE "StockAdjustment"
                        SET "status" = 'POSTED', "postedAt" = NOW()
                        WHERE "tenantId" = $1
                            AND "id" = $2
                            AND "status" = 'APPROVED'
                            AND "approvedAt" IS NOT NULL
                            AND "approvedByMembershipId" IS NOT NULL
                            AND "postedAt" IS NULL
                        RETURNING "id"
                        `,
                        [tenant, reference.sourceId],
                    );

                    if (postedAdjustment.rowCount !== 1) {
                        throw new StockLedgerError(
                            'The approved adjustment could not be posted with its stock movement.',
                            'INVALID_MOVEMENT_REFERENCE',
                        );
                    }
                }

                return mapMovement(row, input.actorUserId);
            },
        };
    }
}
