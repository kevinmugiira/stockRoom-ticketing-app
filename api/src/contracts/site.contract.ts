
/**
 * Boundary owned by the Site / Location module.
 *
 * Implementations must scope lookups to tenantId and must not reveal
 * whether an unknown site belongs to another tenant.
 */

export interface SiteReference {
  readonly id: string;
  readonly tenantId: string;
}

export interface SiteContract {
  findSite(
    tenantId: string,
    siteId: string,
  ): Promise<SiteReference | null>;
}