import type { ProductContract } from '../../contracts/product.contract.js';
import type { SiteContract } from '../../contracts/site.contract.js';

/**
 * Safe placeholders until the owning modules provide real implementations.
 *
 * These adapters fail closed. They do not fabricate products, sites, users,
 * or tenant records, and cannot accidentally authorize a stock posting.
 */

export class DependencyNotConfiguredError extends Error {
    constructor(dependency: 'ProductContract' | 'SiteContract') {
        super(`${dependency} has not been configured yet.`);
        this.name = "DependencyNotConfiguredError";
    }
}

export class UnconfiguredProductAdapter implements ProductContract {
    async findSku(): Promise<null> {
        throw new DependencyNotConfiguredError('ProductContract');
    }
}

export class UnconfiguredSiteAdapter implements SiteContract {
    async findSite(): Promise<null> {
        throw new DependencyNotConfiguredError('SiteContract');
    }
}