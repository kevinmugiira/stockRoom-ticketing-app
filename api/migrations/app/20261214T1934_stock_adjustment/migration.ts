#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/3c519c8fb23b3eb378d587d10a410d521ea9993a4373f14b3b5afd73b002e3a5/contract';
import endContract from '../../snapshots/3c519c8fb23b3eb378d587d10a410d521ea9993a4373f14b3b5afd73b002e3a5/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/d32d3fe14e05895cb742a5c2a983fdf60c78d513a78b32b9e12c409341d17778/contract';
import startContract from '../../snapshots/d32d3fe14e05895cb742a5c2a983fdf60c78d513a78b32b9e12c409341d17778/contract.json' with { type: 'json' };
import {
  Migration,
  MigrationCLI,
  checkExpression,
  col,
  fn,
  lit,
  primaryKey,
  sql,
} from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'StockAdjustment',
        columns: [
          col('approvedAt', 'timestamptz(3)', {
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('approvedByMembershipId', 'int4', { codecRef: { codecId: 'pg/int4@1' } }),
          col('createdAt', 'timestamptz(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('createdByMembershipId', 'int4', {
            notNull: true,
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('id', 'SERIAL', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('note', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('postedAt', 'timestamptz(3)', {
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('quantityDelta', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('reason', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('siteId', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('skuId', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('status', 'text', {
            notNull: true,
            default: lit('PENDING'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('tenantId', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression(
            'StockAdjustment_reason_check_db20338f',
            sql`"reason" IN ('DAMAGED', 'STAINED', 'THEFT_SUSPECTED', 'MISCOUNT', 'FOUND', 'SAMPLE', 'OTHER')`,
          ),
          checkExpression(
            'StockAdjustment_status_check_2ee21dc8',
            sql`"status" IN ('PENDING', 'APPROVED', 'REJECTED', 'POSTED')`,
          ),
        ],
      }),
      this.addUnique({
        schema: 'public',
        table: 'StockAdjustment',
        constraint: 'StockAdjustment_tenantId_id_key',
        columns: ['tenantId', 'id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'StockAdjustment',
        index: 'StockAdjustment_tenantId_approvedByMembershipId_idx_10bcfc15',
        columns: ['tenantId', 'approvedByMembershipId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'StockAdjustment',
        index: 'StockAdjustment_tenantId_createdByMembershipId_idx_a4d81e85',
        columns: ['tenantId', 'createdByMembershipId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'StockAdjustment',
        index: 'StockAdjustment_tenantId_idx_c93ed4f1',
        columns: ['tenantId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'StockAdjustment',
        index: 'StockAdjustment_tenantId_siteId_idx_92612eaf',
        columns: ['tenantId', 'siteId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'StockAdjustment',
        index: 'StockAdjustment_tenantId_siteId_status_idx_35fb9b90',
        columns: ['tenantId', 'siteId', 'status'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'StockAdjustment',
        index: 'StockAdjustment_tenantId_skuId_idx_a3ff408f',
        columns: ['tenantId', 'skuId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'StockAdjustment',
        index: 'StockAdjustment_tenantId_skuId_siteId_idx_ccf83ee3',
        columns: ['tenantId', 'skuId', 'siteId'],
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'StockAdjustment',
        foreignKey: {
          name: 'StockAdjustment_tenantId_fkey',
          columns: ['tenantId'],
          references: { schema: 'public', table: 'Tenant', columns: ['id'] },
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'StockAdjustment',
        foreignKey: {
          name: 'StockAdjustment_tenantId_skuId_fkey',
          columns: ['tenantId', 'skuId'],
          references: { schema: 'public', table: 'Sku', columns: ['tenantId', 'id'] },
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'StockAdjustment',
        foreignKey: {
          name: 'StockAdjustment_tenantId_siteId_fkey',
          columns: ['tenantId', 'siteId'],
          references: { schema: 'public', table: 'Site', columns: ['tenantId', 'id'] },
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'StockAdjustment',
        foreignKey: {
          name: 'StockAdjustment_tenantId_createdByMembershipId_fkey',
          columns: ['tenantId', 'createdByMembershipId'],
          references: { schema: 'public', table: 'StaffMembership', columns: ['tenantId', 'id'] },
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'StockAdjustment',
        foreignKey: {
          name: 'StockAdjustment_tenantId_approvedByMembershipId_fkey',
          columns: ['tenantId', 'approvedByMembershipId'],
          references: { schema: 'public', table: 'StaffMembership', columns: ['tenantId', 'id'] },
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
