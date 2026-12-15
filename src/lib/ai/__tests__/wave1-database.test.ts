import { PGlite } from '@electric-sql/pglite';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { inventoryOperationRecordSchema } from '@/lib/ai/inventory-update-contract';
import { runWave1AiMigrations } from '@/lib/testing/pglite-migrations';

const org = '10000000-0000-0000-0000-000000000001';
const foreignOrg = '10000000-0000-0000-0000-000000000002';
const owner = '20000000-0000-0000-0000-000000000001';
const admin = '20000000-0000-0000-0000-000000000002';
const cashier = '20000000-0000-0000-0000-000000000003';
const foreignOwner = '20000000-0000-0000-0000-000000000004';
const product = '30000000-0000-0000-0000-000000000001';
const product2 = '30000000-0000-0000-0000-000000000002';
const warehouse = '40000000-0000-0000-0000-000000000001';
const annex = '40000000-0000-0000-0000-000000000002';

let db: PGlite;

async function asUser<T>(uid: string, fn: () => Promise<T>): Promise<T> {
  await db.query(`SELECT set_config('test.uid', $1, true)`, [uid]);
  try {
    return await fn();
  } finally {
    await db.query(`SELECT set_config('test.uid', $1, true)`, [owner]);
  }
}

async function rpc(name: string, args: unknown[] = [], uid = owner): Promise<unknown> {
  await db.exec('SAVEPOINT wave1_rpc;');
  await db.query(`SELECT set_config('test.uid', $1, true)`, [uid]);
  await db.exec('SET LOCAL ROLE authenticated;');
  try {
    const placeholders = args.map((_, i) => `$${i + 1}`).join(',');
    const res = await db.query<{ value: unknown }>(`SELECT public.${name}(${placeholders}) AS value`, args);
    await db.exec('RESET ROLE; RELEASE SAVEPOINT wave1_rpc;');
    return res.rows[0].value;
  } catch (err) {
    await db.exec('ROLLBACK TO SAVEPOINT wave1_rpc; RELEASE SAVEPOINT wave1_rpc; RESET ROLE;');
    throw err;
  }
}

async function execAsAuthenticated(sql: string, params: unknown[] = [], uid = owner) {
  await db.exec('SAVEPOINT wave1_sql;');
  await db.query(`SELECT set_config('test.uid', $1, true)`, [uid]);
  await db.exec('SET LOCAL ROLE authenticated;');
  try {
    const res = await db.query(sql, params);
    await db.exec('RESET ROLE; RELEASE SAVEPOINT wave1_sql;');
    return res;
  } catch (err) {
    await db.exec('ROLLBACK TO SAVEPOINT wave1_sql; RELEASE SAVEPOINT wave1_sql; RESET ROLE;');
    throw err;
  }
}

beforeAll(async () => {
  db = new PGlite({ extensions: { uuid_ossp } });
  await runWave1AiMigrations(db);
}, 240_000);

beforeEach(async () => {
  await db.exec(`BEGIN; SELECT set_config('test.uid', '${owner}', false);`);
});

afterEach(async () => {
  await db.exec('ROLLBACK; RESET ROLE;');
});

afterAll(async () => {
  await db?.close();
});

describe('Wave 1 AI schema, RLS, and inventory update RPCs', () => {
  it('enforces zero raw audio columns and strict owner-only RLS + revokes direct ledger writes', async () => {
    const cols = await db.query<{ column_name: string; data_type: string }>(
      `SELECT column_name, data_type FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'ai_messages'`,
    );
    const names = cols.rows.map(r => r.column_name);
    expect(names).not.toContain('audio_url');
    expect(names).not.toContain('audio_data');
    expect(cols.rows.every(r => r.data_type !== 'bytea')).toBe(true);

    const privs = await db.query<{ op_insert: boolean; op_update: boolean; run_insert: boolean }>(
      `SELECT
        has_table_privilege('authenticated', 'public.ai_inventory_operations', 'INSERT') AS op_insert,
        has_table_privilege('authenticated', 'public.ai_inventory_operations', 'UPDATE') AS op_update,
        has_table_privilege('authenticated', 'public.ai_agent_runs', 'INSERT') AS run_insert`,
    );
    expect(privs.rows[0]).toEqual({ op_insert: false, op_update: false, run_insert: false });

    const convId = '80000000-0000-0000-0000-000000000001';
    await execAsAuthenticated(
      `INSERT INTO public.ai_conversations(id, organization_id, user_id, title) VALUES ($1, $2, $3, 'Owner chat')`,
      [convId, org, owner],
      owner,
    );
    await execAsAuthenticated(
      `INSERT INTO public.ai_messages(conversation_id, organization_id, user_id, role, content) VALUES ($1, $2, $3, 'user', 'Check stock')`,
      [convId, org, owner],
      owner,
    );
    await execAsAuthenticated(
      `INSERT INTO public.ai_merchant_memory(organization_id, user_id, category, memory_key, memory_value) VALUES ($1, $2, 'warehouse_default', 'main', 'Main')`,
      [org, owner],
      owner,
    );

    // Foreign owner, admin, and cashier see zero rows
    for (const otherUid of [foreignOwner, admin, cashier]) {
      const convRead = await execAsAuthenticated(`SELECT id FROM public.ai_conversations WHERE id = $1`, [convId], otherUid);
      const msgRead = await execAsAuthenticated(`SELECT id FROM public.ai_messages WHERE conversation_id = $1`, [convId], otherUid);
      const memRead = await execAsAuthenticated(`SELECT id FROM public.ai_merchant_memory`, [], otherUid);
      expect(convRead.rows).toHaveLength(0);
      expect(msgRead.rows).toHaveLength(0);
      expect(memRead.rows).toHaveLength(0);

      await expect(
        execAsAuthenticated(
          `INSERT INTO public.ai_conversations(organization_id, user_id, title) VALUES ($1, $2, 'Blocked')`,
          [org, otherUid],
          otherUid,
        ),
      ).rejects.toThrow();

      if (otherUid === foreignOwner) {
        await expect(
          rpc('record_ai_agent_run', [convId, 'mock', 'mock', 'chat', 1], otherUid),
        ).rejects.toThrow('AI_RUN_INVALID');
      } else {
        await expect(
          rpc('record_ai_agent_run', [null, 'mock', 'mock', 'chat', 1], otherUid),
        ).rejects.toThrow('AI_RUN_FORBIDDEN');
      }
    }

    // Foreign org owner cannot access owner's inventory operations via RLS or RPC
    const opId = '81000000-0000-0000-0000-000000000001';
    await rpc('preview_ai_inventory_update', [
      opId,
      JSON.stringify([{ kind: 'reorder_level_update', productId: product, warehouseId: warehouse, newMinStockLevel: 12 }]),
      convId,
    ]);
    const foreignSelect = await execAsAuthenticated(`SELECT id FROM public.ai_inventory_operations WHERE id = $1`, [opId], foreignOwner);
    expect(foreignSelect.rows).toHaveLength(0);
    await expect(rpc('get_ai_inventory_operation', [opId], foreignOwner)).rejects.toThrow('INVENTORY_UPDATE_NOT_FOUND');
    await expect(rpc('get_ai_inventory_operation', [opId], admin)).rejects.toThrow('STOCK_REVIEW_FORBIDDEN');
  });

  it('executes stock_adjustment, reorder_level_update (absent row), and selling_price_update atomically with idempotent replay', async () => {
    const opId = '81000000-0000-0000-0000-000000000002';
    const items = [
      {
        kind: 'stock_adjustment',
        productId: product,
        warehouseId: warehouse,
        quantityDelta: -3,
        reasonCode: 'damage',
        note: 'Damaged bags from rain leak',
      },
      {
        kind: 'reorder_level_update',
        productId: product2,
        warehouseId: annex, // absent inventory row!
        newMinStockLevel: 15,
      },
      {
        kind: 'selling_price_update',
        productId: product,
        newSellingPriceMinor: 55000,
      },
    ];

    const previewed = inventoryOperationRecordSchema.parse(
      await rpc('preview_ai_inventory_update', [opId, JSON.stringify(items)]),
    );
    expect(previewed.status).toBe('previewed');
    expect(previewed.previewItems).toHaveLength(3);
    expect(previewed.previewItems[0]).toMatchObject({ kind: 'stock_adjustment', oldQuantity: 10, quantityDelta: -3, newQuantity: 7 });
    expect(previewed.previewItems[1]).toMatchObject({ kind: 'reorder_level_update', inventoryVersion: 'absent', oldMinStockLevel: null, newMinStockLevel: 15 });
    expect(previewed.previewItems[2]).toMatchObject({ kind: 'selling_price_update', oldSellingPriceMinor: 0, newSellingPriceMinor: 55000 });

    // Idempotent preview replay
    const previewReplay = inventoryOperationRecordSchema.parse(
      await rpc('preview_ai_inventory_update', [opId, JSON.stringify(items)]),
    );
    expect(previewReplay.reviewDigest).toBe(previewed.reviewDigest);

    // Execute before approve fails with APPROVAL_REQUIRED
    await expect(rpc('execute_ai_inventory_update', [opId, previewed.reviewDigest])).rejects.toThrow('APPROVAL_REQUIRED');

    const approved = inventoryOperationRecordSchema.parse(
      await rpc('approve_ai_inventory_update', [opId, previewed.reviewDigest]),
    );
    expect(approved.status).toBe('approved');
    expect(approved.approvedAt).not.toBeNull();

    const executed = inventoryOperationRecordSchema.parse(
      await rpc('execute_ai_inventory_update', [opId, previewed.reviewDigest]),
    );
    expect(executed.status).toBe('executed');
    expect(executed.result?.appliedCount).toBe(3);

    // Idempotent execute replay does NOT subtract -3 a second time
    const executedReplay = inventoryOperationRecordSchema.parse(
      await rpc('execute_ai_inventory_update', [opId, previewed.reviewDigest]),
    );
    expect(executedReplay.status).toBe('executed');

    const inv1 = await db.query<{ quantity: number }>(
      `SELECT quantity FROM public.inventory WHERE product_id = $1 AND warehouse_id = $2`,
      [product, warehouse],
    );
    expect(inv1.rows[0].quantity).toBe(7);

    const inv2 = await db.query<{ quantity: number; min_stock_level: number }>(
      `SELECT quantity, min_stock_level FROM public.inventory WHERE product_id = $1 AND warehouse_id = $2`,
      [product2, annex],
    );
    expect(inv2.rows[0]).toEqual({ quantity: 0, min_stock_level: 15 });

    const prod1 = await db.query<{ selling_price: string }>(`SELECT selling_price FROM public.products WHERE id = $1`, [product]);
    expect(Number(prod1.rows[0].selling_price)).toBe(550);

    const movements = await db.query<{ quantity: number; notes: string }>(
      `SELECT quantity, notes FROM public.inventory_movements WHERE product_id = $1 AND warehouse_id = $2`,
      [product, warehouse],
    );
    expect(movements.rows).toHaveLength(1);
    expect(movements.rows[0]).toEqual({ quantity: -3, notes: 'AI damage: Damaged bags from rain leak' });

    const audits = await db.query<{ action: string }>(
      `SELECT action FROM public.audit_logs WHERE correlation_id = $1 ORDER BY action`,
      [opId],
    );
    expect(audits.rows.map(r => r.action)).toEqual([
      'AI_REORDER_LEVEL_UPDATED',
      'AI_SELLING_PRICE_UPDATED',
      'AI_STOCK_ADJUSTED',
    ]);
  });

  it('rejects PAYLOAD_CHANGED and NEGATIVE_STOCK_NOT_ALLOWED', async () => {
    const opId = '81000000-0000-0000-0000-000000000003';
    await expect(
      rpc('preview_ai_inventory_update', [
        opId,
        JSON.stringify([{
          kind: 'stock_adjustment',
          productId: product,
          warehouseId: warehouse,
          quantityDelta: -11, // current is 10
          reasonCode: 'shrinkage',
          note: 'Missing stock',
        }]),
      ]),
    ).rejects.toThrow('NEGATIVE_STOCK_NOT_ALLOWED');

    const previewed = inventoryOperationRecordSchema.parse(
      await rpc('preview_ai_inventory_update', [
        opId,
        JSON.stringify([{
          kind: 'stock_adjustment',
          productId: product,
          warehouseId: warehouse,
          quantityDelta: -2,
          reasonCode: 'shrinkage',
          note: 'Missing stock',
        }]),
      ]),
    );

    // Same operationId with different payload -> PAYLOAD_CHANGED
    await expect(
      rpc('preview_ai_inventory_update', [
        opId,
        JSON.stringify([{
          kind: 'stock_adjustment',
          productId: product,
          warehouseId: warehouse,
          quantityDelta: -4,
          reasonCode: 'shrinkage',
          note: 'Missing stock',
        }]),
      ]),
    ).rejects.toThrow('PAYLOAD_CHANGED');

    // Wrong digest on approve -> PAYLOAD_CHANGED
    await expect(
      rpc('approve_ai_inventory_update', [opId, '0'.repeat(64)]),
    ).rejects.toThrow('PAYLOAD_CHANGED');

    expect(previewed.status).toBe('previewed');
  });

  it('records durable conflict (409 STALE_PREVIEW) when stock changes between preview and execute', async () => {
    const opId = '81000000-0000-0000-0000-000000000004';
    const previewed = inventoryOperationRecordSchema.parse(
      await rpc('preview_ai_inventory_update', [
        opId,
        JSON.stringify([{
          kind: 'stock_adjustment',
          productId: product,
          warehouseId: warehouse,
          quantityDelta: -8,
          reasonCode: 'stock_count',
          note: 'Physical count mismatch',
        }]),
      ]),
    );
    await rpc('approve_ai_inventory_update', [opId, previewed.reviewDigest]);

    // Concurrent stock change reduces quantity from 10 to 5
    await db.query(`UPDATE public.inventory SET quantity = 5 WHERE product_id = $1 AND warehouse_id = $2`, [product, warehouse]);

    const conflicted = inventoryOperationRecordSchema.parse(
      await rpc('execute_ai_inventory_update', [opId, previewed.reviewDigest]),
    );
    expect(conflicted.status).toBe('conflict');
    expect(conflicted.result?.conflicts).toHaveLength(1);

    // Live stock remained 5 (never went negative or mutated by stale operation)
    const inv = await db.query<{ quantity: number }>(
      `SELECT quantity FROM public.inventory WHERE product_id = $1 AND warehouse_id = $2`,
      [product, warehouse],
    );
    expect(inv.rows[0].quantity).toBe(5);
  });

  it('purges expired conversations while preserving agent run telemetry and inventory operations', async () => {
    const oldConv = '82000000-0000-0000-0000-000000000001';
    const freshConv = '82000000-0000-0000-0000-000000000002';
    const opId = '82000000-0000-0000-0000-000000000003';

    await db.query(
      `INSERT INTO public.ai_conversations(id, organization_id, user_id, title, last_message_at)
       VALUES
         ($1, $3, $4, 'Old', clock_timestamp() - interval '120 days'),
         ($2, $3, $4, 'Fresh', clock_timestamp())`,
      [oldConv, freshConv, org, owner],
    );
    await db.query(
      `INSERT INTO public.ai_messages(conversation_id, organization_id, user_id, role, content)
       VALUES ($1, $2, $3, 'user', 'Old message')`,
      [oldConv, org, owner],
    );
    const runId = await rpc('record_ai_agent_run', [oldConv, 'mock', 'mock', 'chat', 2, ['search_catalog'], 100, 50, 0, 0.001, 200, 'completed', null]);
    await rpc('preview_ai_inventory_update', [
      opId,
      JSON.stringify([{ kind: 'selling_price_update', productId: product, newSellingPriceMinor: 30000 }]),
      oldConv,
    ]);

    const purged = await db.query<{ purge_expired_ai_conversations: number }>(
      `SELECT public.purge_expired_ai_conversations(90)`,
    );
    expect(purged.rows[0].purge_expired_ai_conversations).toBe(1);

    expect((await db.query(`SELECT id FROM public.ai_conversations WHERE id = $1`, [oldConv])).rows).toHaveLength(0);
    expect((await db.query(`SELECT id FROM public.ai_conversations WHERE id = $1`, [freshConv])).rows).toHaveLength(1);
    expect((await db.query(`SELECT id FROM public.ai_messages WHERE conversation_id = $1`, [oldConv])).rows).toHaveLength(0);

    // Audit/telemetry & inventory operation preserved with conversation_id = NULL
    const runRow = await db.query<{ conversation_id: string | null }>(`SELECT conversation_id FROM public.ai_agent_runs WHERE id = $1`, [runId]);
    expect(runRow.rows[0].conversation_id).toBeNull();
    const opRow = await db.query<{ conversation_id: string | null }>(`SELECT conversation_id FROM public.ai_inventory_operations WHERE id = $1`, [opId]);
    expect(opRow.rows[0].conversation_id).toBeNull();
  });

  // Keep foreignOrg reference alive for TypeScript strict unused-var checks
  it('ensures foreignOrg fixture exists', async () => {
    const res = await asUser(foreignOwner, () =>
      db.query<{ id: string }>(`SELECT id FROM public.organizations WHERE id = $1`, [foreignOrg]),
    );
    expect(res.rows).toHaveLength(1);
  });
});
