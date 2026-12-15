import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { mapAIRpcError } from '@/lib/ai/api-error';
import { analyticsQuerySchema } from '@/lib/ai/analytics-contract';
import { getBusinessAnalytics, type BusinessAnalyticsResponse } from '@/lib/ai/analytics-engine';
import {
  inventoryOperationRecordSchema,
  inventoryUpdateItemSchema,
  uuidSchema,
  type InventoryOperationRecord,
} from '@/lib/ai/inventory-update-contract';
import { scrubStockIntakePii } from '@/lib/ai/pii-scrub';
import { prepareStockSpreadsheet } from '@/lib/ai/stock-spreadsheet';
import type { AIProvider, GeminiToolDeclaration } from '@/lib/ai/types';
import type { ImportRow } from '@/lib/imports/preview';
import { deleteMerchantMemory, deleteMerchantMemoryByKey, upsertMerchantMemory } from '@/lib/ai/harness/memory';
import { fenceUntrustedData } from '@/lib/ai/harness/prompt-fence';
import { mathAndMarginInputSchema, runInventoryUpdateDryRun, simulateMathAndMargin } from '@/lib/ai/harness/sandbox';
import {
  canvasViewSchema,
  draftPatchOperationSchema,
  memoryCategorySchema,
  type AgentRunContext,
  type AgentToolName,
  type CanvasViewState,
  type PendingDraftPatchBundle,
  type WorkingMemoryState,
} from '@/lib/ai/harness/types';

export const TOOL_PROGRESS_LABELS: Record<AgentToolName, string> = {
  search_catalog: 'Checking product catalog...',
  list_warehouses: 'Checking warehouse locations...',
  get_inventory_snapshot: 'Checking current stock levels...',
  get_sales_analytics: 'Calculating sales & profit analytics...',
  get_product_velocity: 'Checking product sales velocity...',
  get_open_purchase_orders: 'Checking open purchase orders...',
  get_operation_status: 'Checking inventory update status...',
  simulate_math_and_margin: 'Calculating quantities & margins...',
  propose_stock_intake: 'Preparing stock intake draft for review...',
  patch_active_stock_draft: 'Updating open stock review draft...',
  propose_inventory_update: 'Preparing inventory update preview...',
  update_canvas_view: 'Updating workspace canvas...',
  save_merchant_memory: 'Saving business preference...',
  forget_merchant_memory: 'Removing saved preference...',
};

export interface ToolMutableState {
  activeCanvas: CanvasViewState;
  createdStockJob?: { jobId: string; rows: ImportRow[] };
  draftPatch?: PendingDraftPatchBundle;
  inventoryOperation?: InventoryOperationRecord;
  analyticsData?: BusinessAnalyticsResponse;
  memoriesChanged: boolean;
  intent: string;
}

export interface ToolExecutionContext {
  run: AgentRunContext;
  provider: AIProvider;
  workingMemory: WorkingMemoryState;
  attachment?: {
    kind: 'csv' | 'xlsx' | 'image';
    text?: string;
    imageDataUrl?: string;
    fileName?: string;
  };
  state: ToolMutableState;
}

export const GEMINI_TOOL_DECLARATIONS: GeminiToolDeclaration[] = [
  {
    name: 'search_catalog',
    description: 'Search active products in this business by name, SKU, or barcode.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search keyword (product name, SKU, or barcode).' },
        limit: { type: 'integer', description: 'Max items to return (1-25).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_warehouses',
    description: 'List all warehouses/locations in this business.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'get_inventory_snapshot',
    description: 'Fetch current inventory stock quantities and reorder levels for this business.',
    parameters: {
      type: 'object',
      properties: {
        warehouseId: { type: 'string', description: 'Optional warehouse UUID filter.' },
        productIds: { type: 'array', items: { type: 'string' }, description: 'Optional product UUID list.' },
      },
    },
  },
  {
    name: 'get_sales_analytics',
    description: 'Compute deterministic revenue, transactions, payment mix, gross profit, cost coverage, and stock alerts for a period.',
    parameters: {
      type: 'object',
      properties: {
        preset: { type: 'string', enum: ['7d', '30d', '90d', 'this_month', 'custom'] },
        from: { type: 'string', description: 'YYYY-MM-DD start date when preset is custom.' },
        to: { type: 'string', description: 'YYYY-MM-DD end date when preset is custom.' },
        warehouseId: { type: 'string', description: '"all" or warehouse UUID.' },
        openCanvas: { type: 'boolean', description: 'Whether to switch the workspace canvas to analytics.' },
        activeTab: { type: 'string', enum: ['top', 'slow', 'low_stock'] },
      },
    },
  },
  {
    name: 'get_product_velocity',
    description: 'Inspect top sellers, slow/dead stock, and low-stock products with estimated days left.',
    parameters: {
      type: 'object',
      properties: {
        preset: { type: 'string', enum: ['7d', '30d', '90d', 'this_month'] },
        warehouseId: { type: 'string' },
        query: { type: 'string', description: 'Optional filter substring for product name or SKU.' },
      },
    },
  },
  {
    name: 'get_open_purchase_orders',
    description: 'List open purchase orders in this business awaiting delivery or completion.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'get_operation_status',
    description: 'Look up the status of an inventory update operation by operationId.',
    parameters: {
      type: 'object',
      properties: { operationId: { type: 'string' } },
      required: ['operationId'],
    },
  },
  {
    name: 'simulate_math_and_margin',
    description: 'Safely evaluate arithmetic, pack-to-unit conversions, and gross margin or markup scenarios.',
    parameters: {
      type: 'object',
      properties: {
        expression: { type: 'string' },
        packs: { type: 'number' },
        unitsPerPack: { type: 'number' },
        totalCost: { type: 'number' },
        unitCost: { type: 'number' },
        proposedSellingPrice: { type: 'number' },
        quantity: { type: 'number' },
      },
    },
  },
  {
    name: 'propose_stock_intake',
    description: 'Create a server-owned stock intake draft job from supplied text, CSV/XLSX attachment, or photo attachment for Owner review.',
    parameters: {
      type: 'object',
      properties: {
        sourceKind: { type: 'string', enum: ['text', 'csv', 'xlsx', 'image'] },
        text: { type: 'string', description: 'Product list text or spreadsheet content when not using attachment.' },
      },
    },
  },
  {
    name: 'patch_active_stock_draft',
    description: 'Prepare an undoable edit bundle for the currently open stock review draft (without mutating saved rows).',
    parameters: {
      type: 'object',
      properties: {
        operations: {
          type: 'array',
          items: { type: 'object' },
          description: 'Draft patch operations (update_row, deselect_row, select_row, set_warehouse_all).',
        },
      },
      required: ['operations'],
    },
  },
  {
    name: 'propose_inventory_update',
    description: 'Generate a server-verified preview and SHA-256 review digest for stock adjustments, reorder levels, or selling price updates. Does not execute changes until the Owner approves.',
    parameters: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: { type: 'object' },
          description: '1 to 50 inventory update items.',
        },
      },
      required: ['items'],
    },
  },
  {
    name: 'update_canvas_view',
    description: 'Switch the active workspace canvas view.',
    parameters: {
      type: 'object',
      properties: {
        canvas: { type: 'object' },
      },
      required: ['canvas'],
    },
  },
  {
    name: 'save_merchant_memory',
    description: 'Save a merchant preference (default warehouse, product alias, language preference, analytics default, or workflow note). Never store secrets or PII.',
    parameters: {
      type: 'object',
      properties: {
        category: { type: 'string', enum: ['warehouse_default', 'product_alias', 'language_pref', 'analytics_pref', 'workflow_note'] },
        memoryKey: { type: 'string' },
        memoryValue: { type: 'string' },
      },
      required: ['category', 'memoryKey', 'memoryValue'],
    },
  },
  {
    name: 'forget_merchant_memory',
    description: 'Delete a saved merchant preference by id or by category + memoryKey.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        category: { type: 'string', enum: ['warehouse_default', 'product_alias', 'language_pref', 'analytics_pref', 'workflow_note'] },
        memoryKey: { type: 'string' },
      },
    },
  },
];

const searchCatalogArgsSchema = z.object({
  query: z.string().trim().min(1).max(120),
  limit: z.number().int().min(1).max(25).optional(),
}).strict();

const inventorySnapshotArgsSchema = z.object({
  warehouseId: uuidSchema.optional(),
  productIds: z.array(uuidSchema).max(50).optional(),
}).strict();

const salesAnalyticsArgsSchema = z.object({
  preset: z.enum(['7d', '30d', '90d', 'this_month', 'custom']).default('30d'),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  warehouseId: z.union([z.literal('all'), uuidSchema]).default('all'),
  openCanvas: z.boolean().optional(),
  activeTab: z.enum(['top', 'slow', 'low_stock']).optional(),
}).strict();

const productVelocityArgsSchema = z.object({
  preset: z.enum(['7d', '30d', '90d', 'this_month']).default('30d'),
  warehouseId: z.union([z.literal('all'), uuidSchema]).default('all'),
  query: z.string().trim().max(120).optional(),
}).strict();

const operationStatusArgsSchema = z.object({
  operationId: uuidSchema,
}).strict();

const proposeStockIntakeArgsSchema = z.object({
  sourceKind: z.enum(['text', 'csv', 'xlsx', 'image']).optional(),
  text: z.string().max(200_000).optional(),
}).strict();

const patchDraftArgsSchema = z.object({
  operations: z.array(draftPatchOperationSchema).min(1).max(25),
}).strict();

const proposeInventoryUpdateArgsSchema = z.object({
  items: z.array(inventoryUpdateItemSchema).min(1).max(50),
}).strict();

const updateCanvasArgsSchema = z.object({
  canvas: canvasViewSchema,
}).strict();

const saveMemoryArgsSchema = z.object({
  category: memoryCategorySchema,
  memoryKey: z.string().trim().min(1).max(120),
  memoryValue: z.string().trim().min(1).max(500),
}).strict();

const forgetMemoryArgsSchema = z.object({
  id: uuidSchema.optional(),
  category: memoryCategorySchema.optional(),
  memoryKey: z.string().trim().min(1).max(120).optional(),
}).strict();

export async function executeAgentTool(
  toolName: AgentToolName,
  rawArgs: Record<string, unknown>,
  ctx: ToolExecutionContext,
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  const { db, organizationId } = ctx.run;

  try {
    switch (toolName) {
      case 'search_catalog': {
        const args = searchCatalogArgsSchema.parse(rawArgs);
        const q = args.query.toLowerCase();
        const limit = args.limit ?? 15;
        const { data: products, error } = await db
          .from('products')
          .select('id,name,sku,barcode,selling_price,cost_price,stock_unit,status,medical_stock_managed')
          .eq('organization_id', organizationId)
          .eq('status', 'active')
          .order('name')
          .limit(500);

        if (error) return { ok: false, error: 'Failed to search catalog.' };

        const matched = (products ?? [])
          .filter(p => !p.medical_stock_managed)
          .filter(p =>
            p.name.toLowerCase().includes(q)
            || p.sku.toLowerCase().includes(q)
            || (p.barcode && p.barcode.toLowerCase().includes(q)),
          )
          .slice(0, limit);

        const ids = matched.map(p => p.id);
        const inventoryByProduct = new Map<string, Array<{ warehouseId: string; quantity: number; minStockLevel: number }>>();
        if (ids.length > 0) {
          const { data: invRows } = await db
            .from('inventory')
            .select('product_id,warehouse_id,quantity,min_stock_level')
            .eq('organization_id', organizationId)
            .in('product_id', ids);
          for (const row of invRows ?? []) {
            const list = inventoryByProduct.get(row.product_id) ?? [];
            list.push({
              warehouseId: row.warehouse_id,
              quantity: Number(row.quantity),
              minStockLevel: Number(row.min_stock_level ?? 5),
            });
            inventoryByProduct.set(row.product_id, list);
          }
        }

        return {
          ok: true,
          data: {
            count: matched.length,
            products: matched.map(p => ({
              id: p.id,
              name: p.name,
              sku: p.sku,
              barcode: p.barcode,
              stockUnit: p.stock_unit,
              sellingPriceNgn: Number(p.selling_price),
              costPriceNgn: Number(p.cost_price),
              warehouses: inventoryByProduct.get(p.id) ?? [],
            })),
          },
        };
      }

      case 'list_warehouses': {
        const { data, error } = await db
          .from('warehouses')
          .select('id,name,is_main,address')
          .eq('organization_id', organizationId)
          .order('is_main', { ascending: false })
          .order('name');
        if (error) return { ok: false, error: 'Failed to load warehouses.' };
        return {
          ok: true,
          data: (data ?? []).map(w => ({
            id: w.id,
            name: w.name,
            isMain: Boolean(w.is_main),
            address: w.address ?? null,
          })),
        };
      }

      case 'get_inventory_snapshot': {
        const args = inventorySnapshotArgsSchema.parse(rawArgs);
        let query = db
          .from('inventory')
          .select('id,product_id,warehouse_id,quantity,min_stock_level')
          .eq('organization_id', organizationId)
          .order('product_id')
          .limit(100);
        if (args.warehouseId) query = query.eq('warehouse_id', args.warehouseId);
        if (args.productIds?.length) query = query.in('product_id', args.productIds);

        const [{ data: invRows, error: invErr }, { data: prodRows }, { data: whRows }] = await Promise.all([
          query,
          db.from('products').select('id,name,sku,stock_unit,selling_price,cost_price').eq('organization_id', organizationId),
          db.from('warehouses').select('id,name').eq('organization_id', organizationId),
        ]);
        if (invErr) return { ok: false, error: 'Failed to load inventory snapshot.' };

        const prodMap = new Map((prodRows ?? []).map(p => [p.id, p]));
        const whMap = new Map((whRows ?? []).map(w => [w.id, w.name]));

        return {
          ok: true,
          data: (invRows ?? []).map(row => {
            const p = prodMap.get(row.product_id);
            return {
              productId: row.product_id,
              productName: p?.name ?? 'Unknown',
              sku: p?.sku ?? '',
              stockUnit: p?.stock_unit ?? 'piece',
              warehouseId: row.warehouse_id,
              warehouseName: whMap.get(row.warehouse_id) ?? 'Unknown',
              quantity: Number(row.quantity),
              minStockLevel: Number(row.min_stock_level ?? 5),
              sellingPriceNgn: p ? Number(p.selling_price) : null,
            };
          }),
        };
      }

      case 'get_sales_analytics': {
        const args = salesAnalyticsArgsSchema.parse(rawArgs);
        const query = analyticsQuerySchema.parse({
          preset: args.preset,
          from: args.from,
          to: args.to,
          warehouseId: args.warehouseId,
          compare: true,
        });
        const analytics = await getBusinessAnalytics(db, organizationId, query);
        ctx.state.analyticsData = analytics;
        ctx.state.intent = 'analytics';
        if (args.openCanvas !== false) {
          ctx.state.activeCanvas = {
            type: 'analytics',
            preset: query.preset,
            ...(query.from ? { from: query.from } : {}),
            ...(query.to ? { to: query.to } : {}),
            warehouseId: query.warehouseId,
            ...(args.activeTab ? { activeTab: args.activeTab } : {}),
          };
        }
        return {
          ok: true,
          data: {
            period: analytics.period,
            kpis: analytics.kpis,
            paymentMix: analytics.paymentMix,
            topProducts: analytics.topProducts.slice(0, 5),
            lowStockCount: analytics.lowStockItems.length,
            limitations: analytics.limitations,
          },
        };
      }

      case 'get_product_velocity': {
        const args = productVelocityArgsSchema.parse(rawArgs);
        const analytics = await getBusinessAnalytics(db, organizationId, {
          preset: args.preset,
          warehouseId: args.warehouseId,
          compare: false,
        });
        ctx.state.analyticsData = analytics;
        ctx.state.intent = 'analytics';
        const q = args.query?.toLowerCase();
        const filterName = <T extends { name: string; sku: string }>(list: T[]) =>
          q ? list.filter(i => i.name.toLowerCase().includes(q) || i.sku.toLowerCase().includes(q)) : list;

        return {
          ok: true,
          data: {
            period: analytics.period,
            topProducts: filterName(analytics.topProducts).slice(0, 10),
            slowProducts: filterName(analytics.slowProducts).slice(0, 10),
            lowStockItems: filterName(analytics.lowStockItems).slice(0, 10),
          },
        };
      }

      case 'get_open_purchase_orders': {
        const { data, error } = await db
          .from('purchase_orders')
          .select('id,po_number,status,expected_date,total_amount,created_at,purchase_order_items(product_id,quantity_ordered,quantity_received,unit_cost)')
          .eq('organization_id', organizationId)
          .not('status', 'in', '(received,cancelled)')
          .order('created_at', { ascending: false })
          .limit(25);
        if (error) return { ok: false, error: 'Failed to load open purchase orders.' };
        return { ok: true, data: data ?? [] };
      }

      case 'get_operation_status': {
        const args = operationStatusArgsSchema.parse(rawArgs);
        const { data, error } = await db.rpc('get_ai_inventory_operation', {
          p_operation_id: args.operationId,
        });
        if (error) {
          const mapped = mapAIRpcError(error.message);
          return { ok: false, error: mapped.message };
        }
        const op = inventoryOperationRecordSchema.parse(data);
        ctx.state.inventoryOperation = op;
        return { ok: true, data: op };
      }

      case 'simulate_math_and_margin': {
        const input = mathAndMarginInputSchema.parse(rawArgs);
        const result = simulateMathAndMargin(input);
        return { ok: true, data: result };
      }

      case 'propose_stock_intake': {
        const args = proposeStockIntakeArgsSchema.parse(rawArgs);
        const attachment = ctx.attachment;
        const kind = args.sourceKind ?? attachment?.kind ?? 'text';

        let rows: ImportRow[];
        let attachKind: 'text' | 'csv' | 'xlsx' | 'image';
        let attachContent: string;
        const attachMetadata: Record<string, unknown> = { purpose: 'stock_intake' };

        if (kind === 'image' || attachment?.kind === 'image') {
          if (!attachment?.imageDataUrl) {
            return { ok: false, error: 'Attach a stock list photo to extract rows.' };
          }
          if (!ctx.provider.mapInventoryImage) {
            return { ok: false, error: 'Photo extraction requires a configured Gemini provider.' };
          }
          attachKind = 'image';
          attachContent = attachment.imageDataUrl;
          if (attachment.fileName) attachMetadata.file_name = attachment.fileName;
          rows = await ctx.provider.mapInventoryImage(attachment.imageDataUrl);
        } else if (kind === 'csv' || kind === 'xlsx' || attachment?.kind === 'csv' || attachment?.kind === 'xlsx') {
          const sheetKind = kind === 'xlsx' || attachment?.kind === 'xlsx' ? 'xlsx' : 'csv';
          const rawText = scrubStockIntakePii(args.text ?? attachment?.text ?? '');
          if (!rawText.trim()) {
            return { ok: false, error: 'Provide CSV or spreadsheet text to create a stock intake draft.' };
          }
          attachKind = sheetKind;
          attachContent = rawText;
          if (attachment?.fileName) attachMetadata.file_name = attachment.fileName;
          const prepared = prepareStockSpreadsheet(sheetKind, rawText);
          if ('rows' in prepared) {
            rows = prepared.rows;
          } else {
            const mapped = await ctx.provider.mapInventory(fenceUntrustedData('spreadsheet', prepared.providerText));
            rows = prepared.validateProviderRows(mapped);
          }
        } else {
          const rawText = scrubStockIntakePii(args.text ?? '');
          if (!rawText.trim()) {
            return { ok: false, error: 'Provide the product list text to draft stock intake.' };
          }
          attachKind = 'text';
          attachContent = rawText;
          rows = await ctx.provider.mapInventory(rawText);
        }

        if (!rows.length) {
          return { ok: false, error: 'No product rows could be extracted from that input.' };
        }

        const { data: jobId, error: reserveErr } = await db.rpc('reserve_ai_job', { job_kind: 'inventory' });
        if (reserveErr || typeof jobId !== 'string') {
          return { ok: false, error: reserveErr ? mapAIRpcError(reserveErr.message).message : 'Could not reserve stock draft.' };
        }

        try {
          const { error: attachErr } = await db.rpc('attach_ai_stock_source', {
            p_job_id: jobId,
            p_kind: attachKind,
            p_content: attachContent,
            p_metadata: attachMetadata,
          });
          if (attachErr) {
            throw mapAIRpcError(attachErr.message);
          }

          const { error: finishErr } = await db.rpc('finish_ai_job', {
            job: jobId,
            output: { rows, stub: ctx.provider.stub },
            failed: false,
          });
          if (finishErr) {
            throw mapAIRpcError(finishErr.message);
          }
        } catch (err) {
          await db.rpc('finish_ai_job', {
            job: jobId,
            output: { error: 'Draft creation failed' },
            failed: true,
          });
          return { ok: false, error: err instanceof Error ? err.message : 'Could not prepare stock intake draft.' };
        }

        ctx.state.createdStockJob = { jobId, rows };
        ctx.state.activeCanvas = { type: 'stock_review', jobId, label: `${rows.length} item(s)` };
        ctx.state.intent = 'stock_intake';

        return {
          ok: true,
          data: {
            jobId,
            rowCount: rows.length,
            rowsPreview: rows.slice(0, 15),
          },
        };
      }

      case 'patch_active_stock_draft': {
        const args = patchDraftArgsSchema.parse(rawArgs);
        const openDraft = ctx.workingMemory.openStockDraft;
        if (!openDraft) {
          return { ok: false, error: 'No stock review draft is currently open. Open a draft or use propose_inventory_update instead.' };
        }

        const summary: string[] = [];
        for (const op of args.operations) {
          if (op.op === 'set_warehouse_all') {
            summary.push('Update warehouse for all editable draft rows');
          } else if (op.op === 'update_row') {
            const target = op.rowIndex !== undefined ? `row ${op.rowIndex + 1}` : `"${op.matchQuery ?? 'item'}"`;
            const targetRow = op.rowIndex !== undefined
              ? openDraft.rows[op.rowIndex]
              : openDraft.rows.find(r =>
                  [r.name, r.sku, r.productId].filter(Boolean).join(' ').toLowerCase().includes((op.matchQuery ?? '').toLowerCase()),
                );
            if (targetRow && targetRow.state !== 'draft') {
              return { ok: false, error: `Row ${targetRow.rowIndex + 1} (${targetRow.name}) is already ${targetRow.state} and immutable.` };
            }
            summary.push(`Edit ${target}`);
          } else if (op.op === 'deselect_row') {
            summary.push(`Exclude ${op.rowIndex !== undefined ? `row ${op.rowIndex + 1}` : `"${op.matchQuery ?? 'item'}"`}`);
          } else if (op.op === 'select_row') {
            summary.push(`Include ${op.rowIndex !== undefined ? `row ${op.rowIndex + 1}` : `"${op.matchQuery ?? 'item'}"`}`);
          }
        }

        const bundle: PendingDraftPatchBundle = {
          patchId: randomUUID(),
          jobId: openDraft.jobId,
          operations: args.operations,
          summary,
        };
        ctx.state.draftPatch = bundle;
        ctx.state.activeCanvas = { type: 'stock_review', jobId: openDraft.jobId };
        ctx.state.intent = 'patch_stock_draft';
        return { ok: true, data: bundle };
      }

      case 'propose_inventory_update': {
        const args = proposeInventoryUpdateArgsSchema.parse(rawArgs);
        const operationId = randomUUID();
        const op = await runInventoryUpdateDryRun(ctx.run, operationId, args.items);
        ctx.state.inventoryOperation = op;
        ctx.state.activeCanvas = { type: 'inventory_update', operationId: op.operationId };
        ctx.state.intent = 'inventory_update';
        return { ok: true, data: op };
      }

      case 'update_canvas_view': {
        const args = updateCanvasArgsSchema.parse(rawArgs);
        ctx.state.activeCanvas = args.canvas;
        return { ok: true, data: { activeCanvas: args.canvas } };
      }

      case 'save_merchant_memory': {
        const args = saveMemoryArgsSchema.parse(rawArgs);
        const saved = await upsertMerchantMemory(db, organizationId, ctx.run.ownerId, {
          category: args.category,
          memoryKey: args.memoryKey,
          memoryValue: args.memoryValue,
          source: 'agent_confirmed',
        });
        ctx.state.memoriesChanged = true;
        return { ok: true, data: saved };
      }

      case 'forget_merchant_memory': {
        const args = forgetMemoryArgsSchema.parse(rawArgs);
        let deleted = false;
        if (args.id) {
          deleted = await deleteMerchantMemory(db, organizationId, ctx.run.ownerId, args.id);
        } else if (args.category && args.memoryKey) {
          deleted = await deleteMerchantMemoryByKey(db, organizationId, ctx.run.ownerId, args.category, args.memoryKey);
        } else {
          return { ok: false, error: 'Provide either id or category + memoryKey to forget a preference.' };
        }
        if (deleted) ctx.state.memoriesChanged = true;
        return { ok: true, data: { deleted } };
      }
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Tool execution failed.',
    };
  }
}
