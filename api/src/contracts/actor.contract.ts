
/**
 * Verified identity supplied by the authentication/authorization layer.
 *
 * Construct this from a verified session/token. Never accept tenantId,
 * userId, role, or siteIds as authoritative values from a request body.
 */

export interface AuthenticatedActor {
    readonly userId: string;
    readonly tenantId: string;
    readonly role: string;
    readonly siteIds: readonly string[];
}