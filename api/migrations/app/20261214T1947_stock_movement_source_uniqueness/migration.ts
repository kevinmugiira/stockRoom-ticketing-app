#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/3c519c8fb23b3eb378d587d10a410d521ea9993a4373f14b3b5afd73b002e3a5/contract';
import startContract from '../../snapshots/3c519c8fb23b3eb378d587d10a410d521ea9993a4373f14b3b5afd73b002e3a5/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/3c53b10de160e89d210fdc60f1e7cbc9b0a0e730431312c18f356e8ea5618c8f/contract';
import endContract from '../../snapshots/3c53b10de160e89d210fdc60f1e7cbc9b0a0e730431312c18f356e8ea5618c8f/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, sql } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createIndex({
        schema: 'public',
        table: 'Movement',
        index: 'Movement_count_line_unique',
        columns: ['tenantId', 'countLineId'],
        extras: {
          where: sql`((type = 'COUNT_ADJUSTMENT'::text) AND ("countLineId" IS NOT NULL))`,
          unique: true,
        },
      }),
      this.createIndex({
        schema: 'public',
        table: 'Movement',
        index: 'Movement_opening_import_source_unique',
        columns: ['tenantId', 'sourceId'],
        extras: {
          where: sql`(("sourceType" = 'OPENING_STOCK_IMPORT'::text) AND ("sourceId" IS NOT NULL))`,
          unique: true,
        },
      }),
      this.createIndex({
        schema: 'public',
        table: 'Movement',
        index: 'Movement_purchase_receipt_source_unique',
        columns: ['tenantId', 'sourceId'],
        extras: {
          where: sql`(("sourceType" = 'PURCHASE_RECEIPT'::text) AND ("sourceId" IS NOT NULL))`,
          unique: true,
        },
      }),
      this.createIndex({
        schema: 'public',
        table: 'Movement',
        index: 'Movement_reversal_original_unique',
        columns: ['tenantId', 'reversalOfId'],
        extras: {
          where: sql`((type = 'REVERSAL'::text) AND ("reversalOfId" IS NOT NULL))`,
          unique: true,
        },
      }),
      this.createIndex({
        schema: 'public',
        table: 'Movement',
        index: 'Movement_transfer_line_type_unique',
        columns: ['tenantId', 'transferLineId', 'type'],
        extras: {
          where: sql`((type = ANY (ARRAY['TRANSFER_DISPATCH'::text, 'TRANSFER_RECEIPT'::text])) AND ("transferLineId" IS NOT NULL))`,
          unique: true,
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
