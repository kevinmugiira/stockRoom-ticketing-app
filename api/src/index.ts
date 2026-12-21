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

import { StockLedgerService } from './modules/stock-movements/stocke-ledger.service.js';
import { PurchaseReceivingService } from './modules/purchase-receiving/purchase-receiving.service.js';
import { createApiApp } from './app.js';
import { AuthenticationService } from './modules/auth/authentication.service.js';

const stockLedgerRepository = new PostgresStockLedgerRepository(pool);

const productAdapter = new PostgresProductAdapter(pool);

const siteAdapter = new PostgresSiteAdapter(pool);


const stockLedgerService = new StockLedgerService(
    stockLedgerRepository,
    productAdapter,
    siteAdapter
);

const purchaseReceivingService = new PurchaseReceivingService(stockLedgerRepository, stockLedgerService);
const authenticationService = new AuthenticationService(pool, process.env.AUTH_TOKEN_SECRET ?? '');
const app = createApiApp({
  ledger: stockLedgerService,
  receiving: purchaseReceivingService,
  authentication: authenticationService,
  corsOrigins: (process.env.CORS_ORIGINS ?? '').split(',').map((origin) => origin.trim()).filter(Boolean),
  resolveActor: (request) => authenticationService.authenticateAuthorizationHeader(request.get('authorization')),
});
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: { origin: (process.env.CORS_ORIGINS ?? '').split(',').map((origin) => origin.trim()).filter(Boolean) },
});

const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379');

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
  } catch (err) {
    // Health responses must not leak connection strings or infrastructure errors.
    res.status(503).json({ status: 'unavailable' });
  }
});

io.on('connection', (socket) => {
  console.log('Client connected:', socket.id);
});

const port = process.env.PORT || 4000;
httpServer.listen(port, () => {
  console.log(`API & Socket.IO running on http://localhost:${port}`);
});
