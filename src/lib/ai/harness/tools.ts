import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { mapAIRpcError } from '@/lib/ai/api-error';
import { retrySupabaseRpc } from '@/lib/ai/transient-retry';
import { analyticsQuerySchema } from '@/lib/ai/analytics-contract';
import { getBusinessAnalytics, type BusinessAnalyticsResponse } from '@/lib/ai/analytics-engine';
import {
  inventoryAdjustmentReasonSchema,
  inventoryOperationRecordSchema,
  inventoryUpdateItemSchema,
  uuidSchema,
  type InventoryOperationRecord,
  type InventoryUpdateRequestItem,
} from '@/lib/ai/inventory-update-contract';
import type { LocalPriceArea } from '@/lib/ai/local-price-contract';
import { NIGERIAN_STATES, localPriceCitySchema } from '@/lib/ai/local-price-contract';
import {
  publicProductDescriptorSchema,
  type MarketPriceItemResult,
  type PublicProductDescriptor,
} from '@/lib/ai/market-price-contract';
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
  get_pending_transfers: 'Checking pending warehouse transfers...',
  get_recent_memos: 'Checking recent warehouse memos...',
  get_business_expenses: 'Checking recorded business expenses...',
  search_market_price: 'Checking public Nigerian market prices...',
  get_operation_status: 'Checking inventory update status...',
  simulate_math_and_margin: 'Calculating quantities & margins...',
  propose_stock_intake: 'Preparing stock intake draft for review...',
  patch_active_stock_draft: 'Updating open stock review draft...',
  propose_inventory_update: 'Preparing inventory update preview...',
  update_canvas_view: 'Updating workspace canvas...',
  save_merchant_memory: 'Saving business preference...',
  forget_merchant_memory: 'Removing saved preference...',
};

export const READ_ONLY_AGENT_TOOLS = new Set<AgentToolName>([
  'search_catalog',
  'list_warehouses',
  'get_inventory_snapshot',
  'get_sales_analytics',
  'get_product_velocity',
  'get_open_purchase_orders',
  'get_pending_transfers',
  'get_recent_memos',
  'get_business_expenses',
  'search_market_price',
  'get_operation_status',
  'simulate_math_and_margin',
]);

export interface ToolMutableState {
  activeCanvas: CanvasViewState;
  createdStockJob?: { jobId: string; rows: ImportRow[]; append?: boolean };
  draftPatch?: PendingDraftPatchBundle;
  inventoryOperation?: InventoryOperationRecord;
  analyticsData?: BusinessAnalyticsResponse;
  marketPrices?: MarketPriceItemResult[];
  memoriesChanged: boolean;
  intent: string;
}

export interface ToolExecutionContext {
  run: AgentRunContext;
  provider: AIProvider;
  workingMemory: WorkingMemoryState;
  userMessage?: string;
  attachment?: {
    kind: 'csv' | 'xlsx' | 'pdf' | 'image';
    text?: string;
    imageDataUrl?: string;
    pdfDataUrl?: string;
    fileName?: string;
  };
  liveHaulSegment?: boolean;
  abortSignal?: AbortSignal;
  onStagingRows?: (event: { jobId?: string; rows: ImportRow[]; mode?: 'replace' | 'append' }) => void;
  state: ToolMutableState;
}

export const GEMINI_TOOL_DECLARATIONS: GeminiToolDeclaration[] = [
  {
    name: 'search_catalog',
    description: 'Search active products in this business by name, SKU, or barcode (fuzzy & ranked).',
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
    description: 'Compute deterministic revenue, transactions, payment mix, gross profit, expenses, net profit, cost coverage, and stock alerts for a period.',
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
    description: 'List open purchase orders in this business awaiting delivery or completion, with supplier and product names.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'get_pending_transfers',
    description: 'List warehouse stock transfers in this business (pending in-transit transfers by default).',
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['pending', 'all'], description: 'Filter by pending transfers or all recent transfers.' },
        limit: { type: 'integer', description: 'Max records to return (1-50).' },
      },
    },
  },
  {
    name: 'get_recent_memos',
    description: 'List recent warehouse memos (stock in/out instructions and staff verification counts).',
    parameters: {
      type: 'object',
      properties: {
        warehouseId: { type: 'string', description: 'Optional warehouse UUID filter.' },
        status: { type: 'string', enum: ['draft', 'sent', 'submitted', 'approved', 'all'] },
        limit: { type: 'integer', description: 'Max memos to return (1-50).' },
      },
    },
  },
  {
    name: 'get_business_expenses',
    description: 'List non-voided business expenses (transport, loading, rent, utilities, wages, supplies) and category totals.',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Optional YYYY-MM-DD start date.' },
        to: { type: 'string', description: 'Optional YYYY-MM-DD end date.' },
        category: { type: 'string', enum: ['transport', 'loading', 'supplies', 'utilities', 'rent', 'wages', 'other', 'all'] },
        limit: { type: 'integer', description: 'Max expenses to return (1-50).' },
      },
    },
  },
  {
    name: 'search_market_price',
    description: 'Look up public Nigerian retail asking prices for products using ONLY public product descriptors (name, brand, pack size, unit, state/city). NEVER pass buying cost, supplier names, or org IDs.',
    parameters: {
      type: 'object',
      properties: {
        state: { type: 'string', description: 'Nigerian state (e.g. Lagos, Kano, Federal Capital Territory).' },
        city: { type: 'string', description: 'Optional city or market area (e.g. Ikeja, Wuse).' },
        items: {
          type: 'array',
          description: '1 to 20 public product descriptors.',
          items: {
            type: 'object',
            properties: {
              clientKey: { type: 'string', description: 'Optional item key.' },
              name: { type: 'string', description: 'Public product name.' },
              brand: { type: 'string', description: 'Optional brand or manufacturer.' },
              packSize: { type: 'string', description: 'Optional pack size (e.g. 50kg, 500ml, 12 pcs).' },
              stockUnit: { type: 'string', description: 'Stock unit (e.g. bag, carton, piece, bottle).' },
              unitsPerPack: { type: 'integer', description: 'Optional units per pack.' },
            },
            required: ['name'],
          },
        },
      },
      required: ['items'],
    },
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
    description: 'Create or append a server-owned stock intake draft job from supplied text, structured items, CSV/XLSX attachment, PDF attachment, or photo attachment for Owner review. Call this IMMEDIATELY on the first turn whenever the user lists purchased or received stock — never ask for warehouse or selling prices first, because the Owner picks warehouse and selling prices on the Stock Staging Board.',
    parameters: {
      type: 'object',
      properties: {
        sourceKind: { type: 'string', enum: ['text', 'csv', 'xlsx', 'pdf', 'image'] },
        text: { type: 'string', description: 'Product list text or spreadsheet content when not using attachment.' },
        items: {
          type: 'array',
          description: 'Optional structured stock items extracted from the user message.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              quantity: { type: 'number' },
              unitCost: { type: 'number', description: 'Unit buying cost in Naira.' },
              sellingPrice: { type: 'number', description: 'Optional unit selling price in Naira.' },
              stockUnit: { type: 'string', description: 'Unit (bag, carton, tin, piece, pack, etc.).' },
              sku: { type: 'string' },
              barcode: { type: 'string' },
            },
          },
        },
        append: { type: 'boolean', description: 'Set true to append rows to an existing open draft during Live Haul.' },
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
          description: '1 to 25 draft patch operations.',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['update_row', 'deselect_row', 'select_row', 'set_warehouse_all'] },
              rowIndex: { type: 'integer', description: '0-based row index.' },
              matchQuery: { type: 'string', description: 'Product name or SKU substring when rowIndex is omitted.' },
              warehouseId: { type: 'string', description: 'Target warehouse UUID for set_warehouse_all.' },
              patch: {
                type: 'object',
                properties: {
                  quantity: { type: 'string', description: 'Unsigned integer quantity string.' },
                  unitCost: { type: 'string', description: 'Unit buying cost in Naira (e.g. "45000.00").' },
                  sellingPrice: { type: 'string', description: 'Selling price in Naira (e.g. "52000.00").' },
                  newName: { type: 'string' },
                  stockUnit: { type: 'string' },
                  warehouseId: { type: 'string' },
                },
              },
            },
            required: ['op'],
          },
        },
      },
      required: ['operations'],
    },
  },
  {
    name: 'propose_inventory_update',
    description: 'Generate a server-verified preview and SHA-256 review digest for stock adjustments, reorder levels, or selling price updates. For selling_price_update, provide newSellingPriceNgn in Naira (e.g. 1500 for ₦1,500). Does not execute changes until the Owner approves.',
    parameters: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          description: '1 to 50 inventory update items.',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['stock_adjustment', 'reorder_level_update', 'selling_price_update'] },
              productId: { type: 'string', description: 'Product UUID from search_catalog.' },
              warehouseId: { type: 'string', description: 'Warehouse UUID (required for stock_adjustment and reorder_level_update).' },
              quantityDelta: { type: 'integer', description: 'Signed integer delta for stock_adjustment (omit if using countedQuantity).' },
              countedQuantity: { type: 'integer', description: 'Absolute counted stock integer >= 0 (omit if using quantityDelta).' },
              reasonCode: { type: 'string', enum: ['damage', 'expired', 'stock_count', 'shrinkage', 'return', 'other'] },
              note: { type: 'string', description: 'Short explanation (3-300 chars) for stock_adjustment.' },
              newMinStockLevel: { type: 'integer', description: 'New reorder threshold >= 0 for reorder_level_update.' },
              newSellingPriceNgn: { type: 'number', description: 'New selling price in Naira (e.g. 1500 for ₦1,500) for selling_price_update.' },
              newSellingPriceMinor: { type: 'integer', description: 'Optional selling price in kobo (only if newSellingPriceNgn is omitted).' },
            },
            required: ['kind', 'productId'],
          },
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
        canvas: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['empty', 'stock_review', 'inventory_update', 'analytics', 'invoice_compare'] },
            jobId: { type: 'string', description: 'Required when type is stock_review.' },
            label: { type: 'string' },
            operationId: { type: 'string', description: 'Required when type is inventory_update.' },
            preset: { type: 'string', enum: ['7d', '30d', '90d', 'this_month', 'custom'] },
            from: { type: 'string', description: 'YYYY-MM-DD when preset is custom.' },
            to: { type: 'string', description: 'YYYY-MM-DD when preset is custom.' },
            warehouseId: { type: 'string', description: '"all" or warehouse UUID.' },
            activeTab: { type: 'string', enum: ['top', 'slow', 'low_stock'] },
          },
          required: ['type'],
        },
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

const pendingTransfersArgsSchema = z.object({
  status: z.enum(['pending', 'all']).default('pending'),
  limit: z.number().int().min(1).max(50).default(20),
}).strict();

const recentMemosArgsSchema = z.object({
  warehouseId: uuidSchema.optional(),
  status: z.enum(['draft', 'sent', 'submitted', 'approved', 'all']).default('all'),
  limit: z.number().int().min(1).max(50).default(20),
}).strict();

const businessExpensesArgsSchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  category: z.enum(['transport', 'loading', 'supplies', 'utilities', 'rent', 'wages', 'other', 'all']).default('all'),
  limit: z.number().int().min(1).max(50).default(25),
}).strict();

const searchMarketPriceArgsSchema = z.object({
  state: z.string().trim().max(80).optional(),
  city: z.string().trim().max(64).optional(),
  items: z.array(z.object({
    clientKey: z.string().trim().max(120).optional(),
    name: z.string().trim().min(1).max(160),
    brand: z.string().trim().max(80).optional(),
    packSize: z.string().trim().max(60).optional(),
    stockUnit: z.string().trim().min(1).max(48).default('piece'),
    unitsPerPack: z.number().int().positive().max(10_000).optional(),
  }).strict()).min(1).max(20),
}).strict();

const operationStatusArgsSchema = z.object({
  operationId: uuidSchema,
}).strict();

const stockIntakeItemArgSchema = z.object({
  name: z.string().max(255).optional(),
  sku: z.string().max(100).optional(),
  barcode: z.string().max(100).optional(),
  quantity: z.union([z.string().max(40), z.number().finite().nonnegative()]).optional(),
  opening_stock: z.union([z.string().max(40), z.number().finite().nonnegative()]).optional(),
  unitCost: z.union([z.string().max(40), z.number().finite().nonnegative()]).optional(),
  cost_price: z.union([z.string().max(40), z.number().finite().nonnegative()]).optional(),
  sellingPrice: z.union([z.string().max(40), z.number().finite().nonnegative()]).optional(),
  selling_price: z.union([z.string().max(40), z.number().finite().nonnegative()]).optional(),
  stockUnit: z.string().max(48).optional(),
  source_unit: z.string().max(48).optional(),
});

const proposeStockIntakeArgsSchema = z.object({
  sourceKind: z.enum(['text', 'csv', 'xlsx', 'pdf', 'image']).optional(),
  text: z.string().max(200_000).optional(),
  items: z.array(stockIntakeItemArgSchema).max(1000).optional(),
  append: z.boolean().optional(),
});

const patchDraftArgsSchema = z.object({
  operations: z.array(draftPatchOperationSchema).min(1).max(25),
}).strict();

const rawInventoryUpdateItemSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('stock_adjustment'),
    productId: uuidSchema,
    warehouseId: uuidSchema,
    quantityDelta: z.number().int().min(-2_147_483_647).max(2_147_483_647).optional(),
    countedQuantity: z.number().int().min(0).max(2_147_483_647).optional(),
    reasonCode: inventoryAdjustmentReasonSchema,
    note: z.string().trim().min(3).max(300),
  }).strict(),
  z.object({
    kind: z.literal('reorder_level_update'),
    productId: uuidSchema,
    warehouseId: uuidSchema,
    newMinStockLevel: z.number().int().min(0).max(1_000_000),
  }).strict(),
  z.object({
    kind: z.literal('selling_price_update'),
    productId: uuidSchema,
    newSellingPriceNgn: z.number().finite().positive().max(9_999_999_999).optional(),
    newSellingPriceMinor: z.number().int().min(1).max(999_999_999_999).optional(),
  }).strict(),
]);

const proposeInventoryUpdateArgsSchema = z.object({
  items: z.array(rawInventoryUpdateItemSchema).min(1).max(50),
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

function isMissingRpcError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  return err.code === 'PGRST202' || /function .* does not exist|Could not find the function/i.test(err.message ?? '');
}

function normalizeInventoryUpdateItems(
  rawItems: z.infer<typeof rawInventoryUpdateItemSchema>[],
): InventoryUpdateRequestItem[] {
  return rawItems.map((item, idx) => {
    if (item.kind === 'selling_price_update') {
      const minor =
        item.newSellingPriceMinor !== undefined
          ? item.newSellingPriceMinor
          : item.newSellingPriceNgn !== undefined
            ? Math.round(item.newSellingPriceNgn * 100)
            : 0;
      if (!Number.isInteger(minor) || minor < 1 || minor > 999_999_999_999) {
        throw new Error(
          `Item ${idx + 1} (selling_price_update): provide newSellingPriceNgn in Naira (e.g. 1500 for ₦1,500).`,
        );
      }
      return inventoryUpdateItemSchema.parse({
        kind: 'selling_price_update',
        productId: item.productId,
        newSellingPriceMinor: minor,
      });
    }
    return inventoryUpdateItemSchema.parse(item);
  });
}

function parseNigerianArea(state?: string | null, city?: string | null): LocalPriceArea | null {
  const normalized = (value?: string | null) =>
    (value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
  const key = normalized(state).replace(/\s+state$/, '');
  const canonical = ['abuja', 'fct', 'f.c.t.', 'abuja (fct)', 'federal capital territory (fct)'].includes(key)
    ? ('Federal Capital Territory' as const)
    : NIGERIAN_STATES.find(name => normalized(name) === key);
  if (!canonical) return null;
  const locality = localPriceCitySchema.safeParse(city);
  return { state: canonical, ...(locality.success ? { city: locality.data } : {}) };
}

async function resolveDefaultAreaForOrg(
  ctx: ToolExecutionContext,
  state?: string,
  city?: string,
): Promise<LocalPriceArea> {
  if (state) {
    const parsed = parseNigerianArea(state, city);
    if (!parsed) {
      throw new Error(`State "${state}" is not a recognized Nigerian state. Pass e.g. "Lagos", "Kano", or "Federal Capital Territory".`);
    }
    return parsed;
  }

  const { data: merchant } = await ctx.run.db
    .from('merchants')
    .select('state,city,country')
    .eq('organization_id', ctx.run.organizationId)
    .maybeSingle();

  const area = parseNigerianArea(merchant?.state, city ?? merchant?.city);
  return area ?? { state: 'Lagos' };
}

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
        const limit = args.limit ?? 15;

        // Try Postgres pg_trgm ranked RPC first
        const rpcRes = await db.rpc('search_ai_catalog', {
          p_query: args.query,
          p_limit: limit,
        });
        if (!rpcRes.error && rpcRes.data && typeof rpcRes.data === 'object' && Array.isArray((rpcRes.data as { products?: unknown }).products)) {
          return { ok: true, data: rpcRes.data };
        }
        if (rpcRes.error && !isMissingRpcError(rpcRes.error)) {
          return { ok: false, error: 'Failed to search catalog.' };
        }

        const q = args.query.toLowerCase();
        const { data: products, error } = await db
          .from('products')
          .select('id,name,sku,barcode,selling_price,cost_price,stock_unit,status,medical_stock_managed')
          .eq('organization_id', organizationId)
          .eq('status', 'active')
          .order('name')
          .limit(500);

        if (error) return { ok: false, error: 'Failed to search catalog.' };

        const tokens = q.split(/\s+/).filter(Boolean);
        const matched = (products ?? [])
          .filter(p => !p.medical_stock_managed)
          .map(p => {
            const nameL = p.name.toLowerCase();
            const skuL = p.sku.toLowerCase();
            const barL = (p.barcode ?? '').toLowerCase();
            let score = 0;
            if (skuL === q || barL === q) score += 100;
            else if (nameL === q) score += 90;
            else if (nameL.includes(q) || skuL.includes(q) || barL.includes(q)) score += 50;
            else if (tokens.length > 1 && tokens.every(t => nameL.includes(t) || skuL.includes(t))) score += 30;
            return { p, score };
          })
          .filter(entry => entry.score > 0)
          .sort((a, b) => b.score - a.score || a.p.name.localeCompare(b.p.name))
          .slice(0, limit)
          .map(entry => entry.p);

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

        const { data: invRows, error: invErr } = await query;
        if (invErr) return { ok: false, error: 'Failed to load inventory snapshot.' };
        if (!invRows?.length) return { ok: true, data: [] };

        const productIds = [...new Set(invRows.map(r => r.product_id))];
        const [{ data: prodRows }, { data: whRows }] = await Promise.all([
          db
            .from('products')
            .select('id,name,sku,stock_unit,selling_price,cost_price,status,medical_stock_managed')
            .eq('organization_id', organizationId)
            .in('id', productIds),
          db.from('warehouses').select('id,name').eq('organization_id', organizationId),
        ]);

        const prodMap = new Map(
          (prodRows ?? [])
            .filter(p => !p.medical_stock_managed && (!p.status || p.status === 'active'))
            .map(p => [p.id, p]),
        );
        const whMap = new Map((whRows ?? []).map(w => [w.id, w.name]));

        return {
          ok: true,
          data: invRows
            .filter(row => prodMap.has(row.product_id))
            .map(row => {
              const p = prodMap.get(row.product_id)!;
              return {
                productId: row.product_id,
                productName: p.name,
                sku: p.sku ?? '',
                stockUnit: p.stock_unit ?? 'piece',
                warehouseId: row.warehouse_id,
                warehouseName: whMap.get(row.warehouse_id) ?? 'Unknown',
                quantity: Number(row.quantity),
                minStockLevel: Number(row.min_stock_level ?? 5),
                sellingPriceNgn: Number(p.selling_price),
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
            expensesByCategory: analytics.expensesByCategory ?? [],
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
            transferSuggestions: analytics.transferSuggestions?.slice(0, 10) ?? [],
          },
        };
      }

      case 'get_open_purchase_orders': {
        const { data, error } = await db
          .from('purchase_orders')
          .select('id,supplier_id,status,expected_date,total_value,notes,created_at,purchase_order_items(product_id,quantity_ordered,quantity_received,unit_cost)')
          .eq('organization_id', organizationId)
          .not('status', 'in', '(received,cancelled)')
          .order('created_at', { ascending: false })
          .limit(25);
        if (error) return { ok: false, error: 'Failed to load open purchase orders.' };

        const orders = (data ?? []) as Array<{
          id: string;
          supplier_id: string | null;
          status: string;
          expected_date: string | null;
          total_value?: number | null;
          total_amount?: number | null;
          notes?: string | null;
          created_at: string;
          purchase_order_items?: Array<{
            product_id: string;
            quantity_ordered: number;
            quantity_received: number;
            unit_cost: number;
          }>;
        }>;

        const supplierIds = [...new Set(orders.map(o => o.supplier_id).filter((id): id is string => Boolean(id)))];
        const productIds = [
          ...new Set(
            orders.flatMap(o => (o.purchase_order_items ?? []).map(i => i.product_id)).filter(Boolean),
          ),
        ];

        const [supplierRes, productRes] = await Promise.all([
          supplierIds.length
            ? db.from('suppliers').select('id,name').eq('organization_id', organizationId).in('id', supplierIds)
            : Promise.resolve({ data: [] as Array<{ id: string; name: string }> }),
          productIds.length
            ? db.from('products').select('id,name,sku,stock_unit').eq('organization_id', organizationId).in('id', productIds)
            : Promise.resolve({ data: [] as Array<{ id: string; name: string; sku: string; stock_unit: string }> }),
        ]);

        const supplierMap = new Map((supplierRes.data ?? []).map(s => [s.id, s.name]));
        const productMap = new Map((productRes.data ?? []).map(p => [p.id, p]));

        return {
          ok: true,
          data: orders.map(po => ({
            id: po.id,
            supplierId: po.supplier_id,
            supplierName: (po.supplier_id && supplierMap.get(po.supplier_id)) || 'Unknown supplier',
            status: po.status,
            expectedDate: po.expected_date,
            totalValueNgn: Number(po.total_value ?? po.total_amount ?? 0),
            notes: po.notes ?? null,
            createdAt: po.created_at,
            items: (po.purchase_order_items ?? []).map(item => {
              const prod = productMap.get(item.product_id);
              return {
                productId: item.product_id,
                productName: prod?.name ?? 'Unknown product',
                sku: prod?.sku ?? '',
                stockUnit: prod?.stock_unit ?? 'piece',
                quantityOrdered: Number(item.quantity_ordered),
                quantityReceived: Number(item.quantity_received),
                unitCostNgn: Number(item.unit_cost),
              };
            }),
          })),
        };
      }

      case 'get_pending_transfers': {
        const args = pendingTransfersArgsSchema.parse(rawArgs);
        let query = db
          .from('warehouse_transfers')
          .select('id,from_warehouse_id,to_warehouse_id,product_id,quantity,status,notes,date_sent,date_received,created_at')
          .eq('organization_id', organizationId)
          .order('created_at', { ascending: false })
          .limit(args.limit);

        if (args.status === 'pending') {
          query = query.eq('status', 'pending');
        }

        const { data: transfers, error } = await query;
        if (error) return { ok: false, error: 'Failed to load warehouse transfers.' };
        if (!transfers?.length) return { ok: true, data: [] };

        const productIds = [...new Set(transfers.map(t => t.product_id).filter(Boolean))];
        const [whRes, prodRes] = await Promise.all([
          db.from('warehouses').select('id,name').eq('organization_id', organizationId),
          productIds.length
            ? db.from('products').select('id,name,sku,stock_unit').eq('organization_id', organizationId).in('id', productIds)
            : Promise.resolve({ data: [] as Array<{ id: string; name: string; sku: string; stock_unit: string }> }),
        ]);

        const whMap = new Map((whRes.data ?? []).map(w => [w.id, w.name]));
        const prodMap = new Map((prodRes.data ?? []).map(p => [p.id, p]));

        return {
          ok: true,
          data: transfers.map(t => {
            const prod = prodMap.get(t.product_id);
            return {
              id: t.id,
              status: t.status,
              fromWarehouseId: t.from_warehouse_id,
              fromWarehouseName: whMap.get(t.from_warehouse_id) ?? 'Unknown',
              toWarehouseId: t.to_warehouse_id,
              toWarehouseName: whMap.get(t.to_warehouse_id) ?? 'Unknown',
              productId: t.product_id,
              productName: prod?.name ?? 'Unknown product',
              sku: prod?.sku ?? '',
              stockUnit: prod?.stock_unit ?? 'piece',
              quantity: Number(t.quantity),
              notes: t.notes ?? null,
              dateSent: t.date_sent,
              dateReceived: t.date_received ?? null,
            };
          }),
        };
      }

      case 'get_recent_memos': {
        const args = recentMemosArgsSchema.parse(rawArgs);
        let query = db
          .from('warehouse_memos')
          .select('id,warehouse_id,direction,reference,status,expected_items,actual_items,approved_items,review_reason,created_at,sent_at,submitted_at,reviewed_at')
          .eq('organization_id', organizationId)
          .order('created_at', { ascending: false })
          .limit(args.limit);

        if (args.warehouseId) query = query.eq('warehouse_id', args.warehouseId);
        if (args.status !== 'all') query = query.eq('status', args.status);

        const { data: memos, error } = await query;
        if (error) return { ok: false, error: 'Failed to load warehouse memos.' };
        if (!memos?.length) return { ok: true, data: [] };

        type MemoItem = { product_id?: string; quantity?: number };
        const productIds = [
          ...new Set(
            memos.flatMap(m => [
              ...((Array.isArray(m.expected_items) ? m.expected_items : []) as MemoItem[]),
              ...((Array.isArray(m.actual_items) ? m.actual_items : []) as MemoItem[]),
              ...((Array.isArray(m.approved_items) ? m.approved_items : []) as MemoItem[]),
            ].map(i => i.product_id).filter((id): id is string => typeof id === 'string')),
          ),
        ];

        const [whRes, prodRes] = await Promise.all([
          db.from('warehouses').select('id,name').eq('organization_id', organizationId),
          productIds.length
            ? db.from('products').select('id,name,sku').eq('organization_id', organizationId).in('id', productIds)
            : Promise.resolve({ data: [] as Array<{ id: string; name: string; sku: string }> }),
        ]);

        const whMap = new Map((whRes.data ?? []).map(w => [w.id, w.name]));
        const prodMap = new Map((prodRes.data ?? []).map(p => [p.id, p]));
        const formatItems = (raw: unknown) =>
          (Array.isArray(raw) ? (raw as MemoItem[]) : []).map(item => ({
            productId: item.product_id ?? '',
            productName: (item.product_id && prodMap.get(item.product_id)?.name) || 'Unknown product',
            sku: (item.product_id && prodMap.get(item.product_id)?.sku) || '',
            quantity: Number(item.quantity ?? 0),
          }));

        return {
          ok: true,
          data: memos.map(m => ({
            id: m.id,
            warehouseId: m.warehouse_id,
            warehouseName: whMap.get(m.warehouse_id) ?? 'Unknown',
            direction: m.direction,
            reference: m.reference,
            status: m.status,
            expectedItems: formatItems(m.expected_items),
            actualItems: m.actual_items ? formatItems(m.actual_items) : null,
            approvedItems: m.approved_items ? formatItems(m.approved_items) : null,
            reviewReason: m.review_reason ?? null,
            createdAt: m.created_at,
            submittedAt: m.submitted_at ?? null,
            reviewedAt: m.reviewed_at ?? null,
          })),
        };
      }

      case 'get_business_expenses': {
        const args = businessExpensesArgsSchema.parse(rawArgs);
        let expQuery = db
          .from('business_expenses')
          .select('id,incurred_at,amount,payment_source,category,description,created_at')
          .eq('organization_id', organizationId)
          .order('incurred_at', { ascending: false })
          .limit(args.limit);

        if (args.category !== 'all') expQuery = expQuery.eq('category', args.category);
        if (args.from) expQuery = expQuery.gte('incurred_at', `${args.from}T00:00:00+01:00`);
        if (args.to) expQuery = expQuery.lte('incurred_at', `${args.to}T23:59:59.999+01:00`);

        const [expRes, voidRes] = await Promise.all([
          expQuery,
          db.from('business_expense_voids').select('expense_id').eq('organization_id', organizationId),
        ]);

        if (expRes.error) return { ok: false, error: 'Failed to load business expenses.' };

        const voidedIds = new Set((voidRes.data ?? []).map(v => v.expense_id));
        const active = (expRes.data ?? []).filter(e => !voidedIds.has(e.id));

        const byCategoryMap = new Map<string, { category: string; amountNgn: number; count: number }>();
        let totalAmountNgn = 0;

        for (const row of active) {
          const amount = Number(row.amount);
          totalAmountNgn += amount;
          const cur = byCategoryMap.get(row.category) ?? { category: row.category, amountNgn: 0, count: 0 };
          cur.amountNgn = Math.round((cur.amountNgn + amount) * 100) / 100;
          cur.count += 1;
          byCategoryMap.set(row.category, cur);
        }

        return {
          ok: true,
          data: {
            count: active.length,
            totalAmountNgn: Math.round(totalAmountNgn * 100) / 100,
            byCategory: [...byCategoryMap.values()].sort((a, b) => b.amountNgn - a.amountNgn),
            expenses: active.map(e => ({
              id: e.id,
              incurredAt: e.incurred_at,
              amountNgn: Number(e.amount),
              paymentSource: e.payment_source,
              category: e.category,
              description: e.description,
            })),
          },
        };
      }

      case 'search_market_price': {
        const args = searchMarketPriceArgsSchema.parse(rawArgs);
        const area = await resolveDefaultAreaForOrg(ctx, args.state, args.city);
        const publicItems: PublicProductDescriptor[] = args.items.map((item, index) =>
          publicProductDescriptorSchema.parse({
            clientKey: item.clientKey || `item-${index + 1}`,
            name: item.name,
            ...(item.brand ? { brand: item.brand } : {}),
            ...(item.packSize ? { packSize: item.packSize } : {}),
            stockUnit: item.stockUnit || 'piece',
            ...(item.unitsPerPack ? { unitsPerPack: item.unitsPerPack } : {}),
          }),
        );

        const { searchMarketPricesBatch } = await import('@/lib/ai/market-price-search');
        const results = await searchMarketPricesBatch({
          db,
          organizationId,
          area,
          items: publicItems,
          abortSignal: ctx.abortSignal,
        });
        ctx.state.marketPrices = results;
        return { ok: true, data: { area, results } };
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
        const append = Boolean((args.append || ctx.liveHaulSegment) && ctx.workingMemory.openStockDraft?.jobId);

        let rows: ImportRow[];
        let attachKind: 'text' | 'csv' | 'xlsx' | 'image';
        let attachContent: string;
        const attachMetadata: Record<string, unknown> = { purpose: 'stock_intake' };

        if (kind === 'pdf' || attachment?.kind === 'pdf') {
          if (!attachment?.pdfDataUrl) {
            return { ok: false, error: 'Attach a PDF document under 4 MB to extract rows.' };
          }
          if (!ctx.provider.mapInventoryPdf) {
            return { ok: false, error: 'PDF extraction requires a configured Gemini provider.' };
          }
          rows = await ctx.provider.mapInventoryPdf(attachment.pdfDataUrl);
          attachKind = 'text';
          attachContent = scrubStockIntakePii(
            rows
              .map(r => `${r.name} | qty=${r.opening_stock || '0'} | cost=${r.cost_price || '0'}`)
              .join('\n') || 'PDF stock intake',
          ).slice(0, 200_000);
          if (attachment.fileName) attachMetadata.file_name = attachment.fileName;
        } else if (kind === 'image' || attachment?.kind === 'image') {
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
        } else if (args.items && args.items.length > 0) {
          const csvCell = (val: string | number | undefined) => {
            const s = String(val ?? '').replace(/[\r\n]+/g, ' ').trim();
            return `"${s.replaceAll('"', '""')}"`;
          };
          const csvLines = [
            'Product name,SKU,Barcode,Quantity,Cost price,Selling price,Unit',
            ...args.items.map(item =>
              [
                csvCell(item.name),
                csvCell(item.sku),
                csvCell(item.barcode),
                csvCell(item.quantity ?? item.opening_stock),
                csvCell(item.unitCost ?? item.cost_price),
                csvCell(item.sellingPrice ?? item.selling_price),
                csvCell(item.stockUnit ?? item.source_unit),
              ].join(','),
            ),
          ].join('\n');
          const scrubbedCsv = scrubStockIntakePii(csvLines);
          const prepared = prepareStockSpreadsheet('csv', scrubbedCsv);
          if ('rows' in prepared) {
            rows = prepared.rows;
          } else {
            rows = await ctx.provider.mapInventory(scrubStockIntakePii(args.text ?? ctx.userMessage ?? scrubbedCsv));
          }
          attachKind = 'text';
          attachContent = scrubStockIntakePii(args.text ?? ctx.userMessage ?? scrubbedCsv).slice(0, 200_000);
        } else {
          const rawText = scrubStockIntakePii(args.text ?? ctx.userMessage ?? '');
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

        if (append && ctx.workingMemory.openStockDraft?.jobId) {
          const existingJobId = ctx.workingMemory.openStockDraft.jobId;
          ctx.state.createdStockJob = { jobId: existingJobId, rows, append: true };
          ctx.state.activeCanvas = {
            type: 'stock_review',
            jobId: existingJobId,
            label: `${ctx.workingMemory.openStockDraft.rowCount + rows.length} item(s)`,
          };
          ctx.state.intent = 'stock_intake';
          ctx.onStagingRows?.({ jobId: existingJobId, rows, mode: 'append' });
          return {
            ok: true,
            data: {
              jobId: existingJobId,
              append: true,
              rowCount: rows.length,
              rowsPreview: rows.slice(0, 15),
            },
          };
        }

        const { data: jobId, error: reserveErr } = await retrySupabaseRpc(async () => db.rpc('reserve_ai_job', { job_kind: 'inventory' }));
        if (reserveErr || typeof jobId !== 'string') {
          return { ok: false, error: reserveErr ? mapAIRpcError(reserveErr.message).message : 'Could not reserve stock draft.' };
        }

        try {
          const { error: attachErr } = await retrySupabaseRpc(async () => db.rpc('attach_ai_stock_source', {
            p_job_id: jobId,
            p_kind: attachKind,
            p_content: attachContent,
            p_metadata: attachMetadata,
          }));
          if (attachErr) {
            throw mapAIRpcError(attachErr.message);
          }

          const { error: finishErr } = await retrySupabaseRpc(async () => db.rpc('finish_ai_job', {
            job: jobId,
            output: { rows, stub: ctx.provider.stub },
            failed: false,
          }));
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

        ctx.state.createdStockJob = { jobId, rows, append: false };
        ctx.state.activeCanvas = { type: 'stock_review', jobId, label: `${rows.length} item(s)` };
        ctx.state.intent = 'stock_intake';
        ctx.onStagingRows?.({ jobId, rows, mode: 'replace' });

        return {
          ok: true,
          data: {
            jobId,
            append: false,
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
        const parsed = proposeInventoryUpdateArgsSchema.parse(rawArgs);
        const normalizedItems = normalizeInventoryUpdateItems(parsed.items);
        const operationId = randomUUID();
        const op = await runInventoryUpdateDryRun(ctx.run, operationId, normalizedItems);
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
