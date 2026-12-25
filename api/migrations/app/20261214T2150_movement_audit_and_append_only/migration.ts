#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/0c4339325207c586884d8c72fad078b6dc1fc3946659ec202b74658d9c776e49/contract';
import startContract from '../../snapshots/0c4339325207c586884d8c72fad078b6dc1fc3946659ec202b74658d9c776e49/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/80369fc381023802662615407f93d4e3baf0f038d9bc21c2d794b49b828e0552/contract';
import endContract from '../../snapshots/80369fc381023802662615407f93d4e3baf0f038d9bc21c2d794b49b828e0552/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, rawSql } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createIndex({
        schema: 'public',
        table: 'Movement',
        index: 'Movement_tenantId_actorMembershipId_createdAt_idx_14b8b45d',
        columns: ['tenantId', 'actorMembershipId', 'createdAt'],
      }),
      // The BRD requires immutable movement history. The contract language
      // has no trigger primitive; this DDL-only safeguard was explicitly
      // requested after inspecting the connected database owner/grants.
      rawSql({
        id: 'function.public.stockroom_reject_movement_mutation',
        label: 'Create append-only Movement guard function',
        operationClass: 'additive',
        target: { id: 'postgres', details: { schema: 'public', objectType: 'dependency', name: 'Movement append-only guard' } },
        precheck: [{
          description: 'ensure the Movement guard function is absent',
          sql: "SELECT to_regprocedure('public.stockroom_reject_movement_mutation()') IS NULL AS result",
          expectation: { expects: 'absent', object: 'function public.stockroom_reject_movement_mutation()' },
        }],
        execute: [{
          description: 'create the Movement guard function',
          sql: `CREATE FUNCTION public.stockroom_reject_movement_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Stock movement ledger is append-only; record a reversal instead.' USING ERRCODE = '55000';
END;
$$`,
        }],
        postcheck: [{
          description: 'verify the Movement guard function exists',
          sql: "SELECT to_regprocedure('public.stockroom_reject_movement_mutation()') IS NOT NULL AS result",
          expectation: { expects: 'present', object: 'function public.stockroom_reject_movement_mutation()' },
        }],
      }),
      rawSql({
        id: 'trigger.public.Movement.append_only_rows',
        label: 'Prevent Movement updates and deletes',
        operationClass: 'additive',
        target: { id: 'postgres', details: { schema: 'public', objectType: 'dependency', name: 'Movement append-only row trigger', table: 'Movement' } },
        precheck: [{
          description: 'ensure the Movement row trigger is absent',
          sql: `SELECT NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public."Movement"'::regclass AND tgname = 'Movement_append_only_rows' AND NOT tgisinternal) AS result`,
          expectation: { expects: 'absent', object: 'trigger Movement_append_only_rows' },
        }],
        execute: [{
          description: 'create the Movement update/delete guard',
          sql: `CREATE TRIGGER "Movement_append_only_rows" BEFORE UPDATE OR DELETE ON public."Movement" FOR EACH ROW EXECUTE FUNCTION public.stockroom_reject_movement_mutation()`,
        }],
        postcheck: [{
          description: 'verify the Movement row trigger exists',
          sql: `SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public."Movement"'::regclass AND tgname = 'Movement_append_only_rows' AND NOT tgisinternal) AS result`,
          expectation: { expects: 'present', object: 'trigger Movement_append_only_rows' },
        }],
      }),
      rawSql({
        id: 'trigger.public.Movement.append_only_truncate',
        label: 'Prevent Movement truncation',
        operationClass: 'additive',
        target: { id: 'postgres', details: { schema: 'public', objectType: 'dependency', name: 'Movement append-only truncate trigger', table: 'Movement' } },
        precheck: [{
          description: 'ensure the Movement truncate trigger is absent',
          sql: `SELECT NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public."Movement"'::regclass AND tgname = 'Movement_append_only_truncate' AND NOT tgisinternal) AS result`,
          expectation: { expects: 'absent', object: 'trigger Movement_append_only_truncate' },
        }],
        execute: [{
          description: 'create the Movement truncate guard',
          sql: `CREATE TRIGGER "Movement_append_only_truncate" BEFORE TRUNCATE ON public."Movement" FOR EACH STATEMENT EXECUTE FUNCTION public.stockroom_reject_movement_mutation()`,
        }],
        postcheck: [{
          description: 'verify the Movement truncate trigger exists',
          sql: `SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public."Movement"'::regclass AND tgname = 'Movement_append_only_truncate' AND NOT tgisinternal) AS result`,
          expectation: { expects: 'present', object: 'trigger Movement_append_only_truncate' },
        }],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
