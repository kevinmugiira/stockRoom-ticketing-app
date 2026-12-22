
import 'dotenv/config';
import { createServer } from 'http';
import { Server } from 'socket.io';
import Redis from 'ioredis';

import { pool } from './prisma/db.js';

import {
    PostgresStockLedgerRepository,
} from './adapters/postgres/postgres-stock-ledger.repository.js';

import {
    PostgresProductAdapter,
    PostgresSiteAdapter,
} from './adapters/postgres/postgres-stock-reference.adapters.js';

import { SocketIoStockChangePublisher } from './adapters/socket-io/socket-io-stock-change.publisher.js';
import { StockLedgerService } from './modules/stock-movements/stocke-ledger.service.js';
import { PurchaseReceivingService } from './modules/purchase-receiving/purchase-receiving.service.js';
import { createApiApp } from './app.js';
import { AuthenticationService } from './modules/auth/authentication.service.js';

const corsOrigins = (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

// Infrastructure and authentication
const stockLedgerRepository = new PostgresStockLedgerRepository(pool);
const productAdapter = new PostgresProductAdapter(pool);
const siteAdapter = new PostgresSiteAdapter(pool);

const authenticationService = new AuthenticationService(
    pool,
    process.env.AUTH_TOKEN_SECRET ?? '',
);

// Create Socket.IO before the services so it can be injected as a publisher.
const io = new Server({
    cors: {
        origin: corsOrigins,
    },
});

const stockChangePublisher = new SocketIoStockChangePublisher(io);

// Application services
const stockLedgerService = new StockLedgerService(
    stockLedgerRepository,
    productAdapter,
    siteAdapter,
    stockChangePublisher,
);

const purchaseReceivingService = new PurchaseReceivingService(
    stockLedgerRepository,
    stockLedgerService,
    stockChangePublisher,
);

const app = createApiApp({
    ledger: stockLedgerService,
    receiving: purchaseReceivingService,
    authentication: authenticationService,
    corsOrigins,
    resolveActor: (request) =>
        authenticationService.authenticateAuthorizationHeader(
            request.get('authorization'),
        ),
});

// Attach Socket.IO to the same HTTP server as Express.
const httpServer = createServer(app);
io.attach(httpServer);

// Authenticate every Socket.IO connection using the existing authentication service.
io.use(async (socket, next) => {
    const token = socket.handshake.auth?.token;

    const authorizationHeader =
        typeof token === 'string' && token.trim()
            ? `Bearer ${token}`
            : undefined;

    try {
        const actor =
            await authenticationService.authenticateAuthorizationHeader(
                authorizationHeader,
            );

        if (!actor) {
            return next(new Error('unauthorized'));
        }

        socket.data.actor = actor;
        next();
    } catch {
        next(new Error('unauthorized'));
    }
});

// Only authenticated sockets can join their verified tenant room.
io.on('connection', (socket) => {
    const actor = socket.data.actor;

    socket.join(`tenant:${actor.tenantId}`);

    console.log('Authenticated Socket.IO client connected:', socket.id);
});

const redis = new Redis(
    process.env.REDIS_URL || 'redis://localhost:6379',
);

app.get(['/api/health', '/api/v1/health'], async (_req, res) => {
    try {
        await pool.query('SELECT 1');
        await redis.set('last_health_check', new Date().toISOString());

        const cached = await redis.get('last_health_check');

        res.json({
            status: 'ok',
            nodeVersion: process.version,
            redisCheck: cached,
        });
    } catch {
        // Health responses must not leak connection strings or infrastructure errors.
        res.status(503).json({ status: 'unavailable' });
    }
});

const port = process.env.PORT || 4000;

httpServer.listen(port, () => {
    console.log(`API & Socket.IO running on http://localhost:${port}`);
});
