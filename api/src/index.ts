import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import dotenv from 'dotenv';
import Redis from 'ioredis';

dotenv.config();

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: { origin: 'http://localhost:5173' },
});

app.use(cors());
app.use(express.json());

const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379');

app.get('/api/health', async (_req, res) => {
  try {
    await redis.set('last_health_check', new Date().toISOString());
    const cached = await redis.get('last_health_check');

    res.json({
      status: 'ok',
      nodeVersion: process.version,
      redisCheck: cached,
    });
  } catch (err) {
    res.status(500).json({ status: 'error', error: (err as Error).message });
  }
});

io.on('connection', (socket) => {
  console.log('Client connected:', socket.id);
});

const port = process.env.PORT || 4000;
httpServer.listen(port, () => {
  console.log(`API & Socket.IO running on http://localhost:${port}`);
});
