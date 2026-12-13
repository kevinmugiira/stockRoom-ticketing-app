
import type { Pool, PoolClient } from 'pg';

import type {
    AppendStockMovementInput,
    StockLedgerRepository,
    StockLedgerTransaction,
} from '../../modules/stock-movements/stock-ledger.port';

import type {
    StockMovement,
    StockScope,
} from '../../modules/stock-movements/stock-movement';

import type {
    MovementReference,
} from '../../contracts/movement-reference.contract';

import { StockLedgerError } from '../../modules/stock-movements/stock-ledger.errors';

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

    if (!Number.isSafeInteger(id) || id <= 0) {
        throw new Error(`${field} must be a positive integer ID.`);
    }

    return id;
}

function mapReference(row: MovementRow): MovementReference {
    switch (row.type) {
        case 'TRANSFER_DISPATCH':
            return {
                type: 'TRANSFER_DISPATCH',
                id: String(row.transferLineId),
            };

        case 'TRANSFER_RECEIPT':
            return {
                type: 'TRANSFER_RECEIPT',
                id: String(row.transferLineId),
            };

        case 'COUNT_ADJUSTMENT':
            return {
                type: 'COUNT_APPROVAL',
                id: String(row.countLineId),
            };

        case 'OPENING_STOCK':
            return {
                type: 'OPENING_STOCK_IMPORT',
                id: String(row.sourceId),
            };

        case 'PURCHASE_RECEIPT':
            return {
                type: 'PURCHASE_RECEIPT',
                id: String(row.sourceId),
            };

        case 'MANUAL_ADJUSTMENT':
            return {
                type: 'MANUAL_ADJUSTMENT',
                id: String(row.sourceId),
            };

        case 'DAILY_SOLD_ENTRY':
            return {
                type: 'DAILY_SOLD_ENTRY',
                id: String(row.sourceId),
            };

        case 'REVERSAL':
            return {
                type: 'REVERSAL',
                id: String(row.reversalOfId),
            };

        default:
            throw new Error(`Unsupported database movement type: ${row.type}`);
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
            return {
                ...empty,
                type: 'DAILY_SOLD_ENTRY',
                sourceType: 'DAILY_SOLD_ENTRY',
                sourceId: referenceId,
            };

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

        try {
            await client.query('BEGIN');

            const tx = this.createTransaction(client);
            const result = await work(tx);

            await client.query('COMMIT');

            return result;
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    }

    private createTransaction(
        client: PoolClient,
    ): StockLedgerTransaction {
        return {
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

                return Number(result.rows[0]?.total ?? 0);
            },

            appendMovement: async (input: AppendStockMovementInput) => {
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
                );

                const row = result.rows[0];

                if (!row) {
                    throw new Error('Movement insert returned no row.');
                }

                return mapMovement(row, input.actorUserId);
            },
        };
    }
}
