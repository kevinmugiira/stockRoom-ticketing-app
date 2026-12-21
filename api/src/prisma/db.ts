import 'dotenv/config';
import { Pool } from 'pg';
import postgres from '@prisma/orm-postgres/runtime';
import { contractFromJson } from '@prisma/orm-postgres/static';
import type { Contract } from './schema.d.js';
import contractJson from './schema.json' with { type: 'json' };

/**
 * Avoid creating two independent connection pools.
 */

if (!process.env['DATABASE_URL']) {
  throw new Error('DATABASE_URL is not configured.');
}

export const pool = new Pool({
  connectionString: process.env['DATABASE_URL'],
})


export const contract = contractFromJson<Contract>(contractJson);

export const db = postgres({
  contract,
  pg: pool,
});
