#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/0c4339325207c586884d8c72fad078b6dc1fc3946659ec202b74658d9c776e49/contract';
import endContract from '../../snapshots/0c4339325207c586884d8c72fad078b6dc1fc3946659ec202b74658d9c776e49/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/3c53b10de160e89d210fdc60f1e7cbc9b0a0e730431312c18f356e8ea5618c8f/contract';
import startContract from '../../snapshots/3c53b10de160e89d210fdc60f1e7cbc9b0a0e730431312c18f356e8ea5618c8f/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, sql } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.addColumn({
        schema: 'public',
        table: 'GoodsReceipt',
        column: col('idempotencyKey', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'GoodsReceipt',
        column: col('requestFingerprint', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'GoodsReceiptLine',
        column: col('season', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
      this.createIndex({
        schema: 'public',
        table: 'GoodsReceipt',
        index: 'GoodsReceipt_tenant_idempotency_unique',
        columns: ['tenantId', 'idempotencyKey'],
        extras: { where: sql`("idempotencyKey" IS NOT NULL)`, unique: true },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
