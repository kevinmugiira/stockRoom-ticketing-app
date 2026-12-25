import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import type { AuthenticatedActor } from './contracts/actor.contract.js';
import type { StockLedgerService } from './modules/stock-movements/stocke-ledger.service.js';
import { StockLedgerError } from './modules/stock-movements/stock-ledger.errors.js';
import type { PurchaseReceivingService, ReceivePurchaseOrderInput } from './modules/purchase-receiving/purchase-receiving.service.js';
import { PurchaseReceivingError } from './modules/purchase-receiving/purchase-receiving.errors.js';
import type { AuthenticationService } from './modules/auth/authentication.service.js';
import { AuthenticationError } from './modules/auth/authentication.service.js';
import swaggerUi from 'swagger-ui-express';
import { resolve } from 'node:path';

export interface ApiDependencies {
    readonly ledger: Pick<StockLedgerService, 'getOnHand' | 'getStockBySite'>;
    readonly receiving: Pick<PurchaseReceivingService, 'getPurchaseOrder' | 'receive'>;
    readonly authentication?: Pick<AuthenticationService, 'login'>;
    readonly corsOrigins?: readonly string[];
    /** Must return identity established by trusted authentication middleware. */
    readonly resolveActor: (request: Request) => AuthenticatedActor | null | Promise<AuthenticatedActor | null>;
}

export function createApiApp(dependencies: ApiDependencies) {
    const app = express();
    const allowedOrigins = new Set(dependencies.corsOrigins ?? []);
    app.use(cors({ origin: (origin, callback) => {
        if (!origin) { callback(null, false); return; }
        callback(null, allowedOrigins.has(origin));
    } }));
    app.use(express.json());

        // Serve the OpenAPI specification as a raw YAML document.
    const openApiFile = resolve(process.cwd(), 'docs', 'openapi.yaml');

    app.get('/api/docs/openapi.yaml', (_req, res, next) => {
        res.type('application/yaml');
        res.sendFile(openApiFile, (error) => {
            if (error) next(error);
        });
    });

    // Interactive API documentation.
    app.use(
        '/api/docs',
        swaggerUi.serve,
        swaggerUi.setup(undefined, {
            swaggerOptions: {
                url: '/api/docs/openapi.yaml',
            },
            customSiteTitle: 'StockRoom API Documentation',
        }),
    );

    app.post('/api/v1/auth/login', async (req, res, next) => {
        try {
            if (!dependencies.authentication) {
                res.status(503).json({
                    code: 'AUTH_NOT_CONFIGURED',
                    message: 'Authentication is unavailable.'
                });
                return;
            }
            res.json(await dependencies.authentication.login(req.body));
        } catch (error) {
            next(error);
        }
    });

    app.get('/api/stock/:skuId/sites/:siteId/on-hand', async (req, res, next) => {
        try {
            const actor = await dependencies.resolveActor(req);
            if (!actor) {
                res.status(401).json({
                    code: 'UNAUTHENTICATED',
                    message: 'Authentication is required.'
                });
                return;
            }
            res.json({
                onHand: await dependencies.ledger.getOnHand(actor, req.params.skuId!, req.params.siteId!) });
        } catch (error) {
            next(error);
        }
    });

    app.get('/api/v1/stock', async (req, res, next) => {
        try {
            const actor = await dependencies.resolveActor(req);
            if (!actor) {
                res.status(401).json({
                    code: 'UNAUTHENTICATED',
                    message: 'Authentication is required.'
                });
                return;
            }
            if (typeof req.query.productId !== 'string') {
                res.status(400).json({
                    code: 'INVALID_REQUEST',
                    message: 'productId is required.'
                });
                return;
            }
            res.json(await dependencies.ledger.getStockBySite(actor, req.query.productId));
        } catch (error) {
            next(error);
        }
    });

    app.get('/api/purchase-orders/:purchaseOrderId', async (req, res, next) => {
        try {
            const actor = await dependencies.resolveActor(req);
            if (!actor) {
                res.status(401).json({
                    code: 'UNAUTHENTICATED',
                    message: 'Authentication is required.'
                });
                return;
            }
            if (actor.role !== 'GODOWN_IN_CHARGE') {
                res.status(403).json({
                    code: 'FORBIDDEN',
                    message: 'This role cannot view purchase receiving records.'
                }); return;
            }
            res.json(await dependencies.receiving.getPurchaseOrder(actor, req.params.purchaseOrderId!));
        } catch (error) {
            next(error);
        }
    });

    app.post('/api/purchase-orders/:purchaseOrderId/receipts', async (req, res, next) => {
        try {
            const actor = await dependencies.resolveActor(req);
            if (!actor) {
                res.status(401).json({
                    code: 'UNAUTHENTICATED',
                    message: 'Authentication is required.'
                });
                return;
            }
            if (actor.role !== 'GODOWN_IN_CHARGE') {
                res.status(403).json({
                    code: 'FORBIDDEN',
                    message: 'Only the Godown In-charge may receive purchase orders.'
                });
                return;
            }
            const result = await dependencies.receiving.receive(actor, req.params.purchaseOrderId!, req.body);
            res.status(201).json(result);
        } catch (error) {
            next(error);
        }
    });

    app.post('/api/v1/receipts', async (req, res, next) => {
        try {
            const actor = await dependencies.resolveActor(req);
            if (!actor) {
                res.status(401).json({
                    code: 'UNAUTHENTICATED',
                    message: 'Authentication is required.'
                });
                return;
            }
            if (actor.role !== 'GODOWN_IN_CHARGE') {
                res.status(403).json({
                    code: 'FORBIDDEN',
                    message: 'Only the Godown In-charge may receive purchase orders.'
                });
                return;
            }
            if (typeof req.body?.purchaseOrderId !== 'string') {
                res.status(400).json({
                    code: 'INVALID_REQUEST',
                    message: 'purchaseOrderId is required.'
                });
                return;
            }
            const { purchaseOrderId, ...receiptInput } = req.body as { purchaseOrderId: string };
            res.status(201).json(await dependencies.receiving.receive(actor, purchaseOrderId, receiptInput as ReceivePurchaseOrderInput));
        } catch (error) {
            next(error);
        }
    });

    app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
        if (error instanceof PurchaseReceivingError) {
            res.status(error.status).json({
                code: error.code,
                message: error.message });
            return;
        }
        if (error instanceof AuthenticationError) {
            res.status(401).json({
                code: error.code,
                message: error.message });
            return;
        }
        if (error instanceof StockLedgerError) {
            const status = error.code === 'INSUFFICIENT_STOCK' ||
                error.code === 'DUPLICATE_MOVEMENT_SOURCE' ||
                error.code === 'IDEMPOTENCY_KEY_REUSED' ? 409
                : error.code === 'SITE_ACCESS_DENIED' ? 403
                : error.code === 'STOCK_REFERENCE_NOT_FOUND' ? 404 : 400;
            res.status(status).json({
                code: error.code,
                message: error.message
            });
            return;
        }
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') {
            res.status(409).json({
                code: 'DUPLICATE_RECEIPT',
                message: 'A receipt with this challan or idempotency key already exists.'
            });
            return;
        }
        res.status(500).json({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'An unexpected error occurred.'
        });
    });

    return app;
}
