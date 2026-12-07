
/**
 * Boundary owned by the Product / Item Master module.
 *
 * The ledger works at SKU level: one style + colour + size (BRD).
 * Implementations must scope lookups to tenantId and must not reveal
 * whether an unknown SKU belongs to another tenant.
 */

export interface productSkuReference {
    readonly id: string;
    readonly tenantId: string;
}

export interface ProductContract {
    findSku(
        tenantId: string,
        skuId: string,
    ): Promise<productSkuReference | null>;
}