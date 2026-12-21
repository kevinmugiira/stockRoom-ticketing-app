
import type { Pool } from 'pg';

import type {
    ProductContract,
    productSkuReference,
} from '../../contracts/product.contract.js';

import type {
    SiteContract,
    SiteReference,
} from '../../contracts/site.contract.js';

function toDatabaseId(value: string, field: string): number {
    const id = Number(value);

    if (!Number.isSafeInteger(id) || id <= 0) {
        throw new Error(`${field} must be a positive integer ID.`);
    }

    return id;
}

export class PostgresProductAdapter implements ProductContract {
    constructor(private readonly pool: Pool) {}

    async findSku(
        tenantId: string,
        skuId: string,
    ): Promise<productSkuReference | null> {
        const result = await this.pool.query<{
            id: number;
            tenantId: number;
        }>(
            `
            SELECT "id", "tenantId"
            FROM "Sku"
            WHERE "tenantId" = $1
              AND "id" = $2
            LIMIT 1
            `,
            [
                toDatabaseId(tenantId, 'tenantId'),
                toDatabaseId(skuId, 'skuId'),
            ],
        );

        const row = result.rows[0];

        return row
            ? {
                id: String(row.id),
                tenantId: String(row.tenantId),
            }
            : null;
    }
}

export class PostgresSiteAdapter implements SiteContract {
    constructor(private readonly pool: Pool) {}

    async findSite(
        tenantId: string,
        siteId: string,
    ): Promise<SiteReference | null> {
        const result = await this.pool.query<{
            id: number;
            tenantId: number;
        }>(
            `
            SELECT "id", "tenantId"
            FROM "Site"
            WHERE "tenantId" = $1
              AND "id" = $2
            LIMIT 1
            `,
            [
                toDatabaseId(tenantId, 'tenantId'),
                toDatabaseId(siteId, 'siteId'),
            ],
        );

        const row = result.rows[0];

        return row
            ? {
                id: String(row.id),
                tenantId: String(row.tenantId),
            }
            : null;
    }
}
