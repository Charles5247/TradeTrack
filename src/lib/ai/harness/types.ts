import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { BusinessAnalyticsResponse } from '@/lib/ai/analytics-contract';
import type { InventoryOperationRecord } from '@/lib/ai/inventory-update-contract';
import { uuidSchema } from '@/lib/ai/inventory-update-contract';
import type { MarketPriceItemResult } from '@/lib/ai/market-price-contract';
import type { AISpeedMode } from '@/lib/ai/types';
import type { ImportRow } from '@/lib/imports/preview';

export type LanguageCode = 'en' | 'pcm' | 'ha' | 'auto';

export const canvasViewSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('empty') }).strict(),
  z.object({
    type: z.literal('stock_review'),
    jobId: uuidSchema,
    label: z.string().max(160).optional(),
  }).strict(),
  z.object({
    type: z.literal('inventory_update'),
    operationId: uuidSchema,
  }).strict(),
  z.object({
    type: z.literal('analytics'),
    preset: z.enum(['7d', '30d', '90d', 'this_month', 'custom']),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    warehouseId: z.union([z.literal('all'), uuidSchema]),
    activeTab: z.enum(['top', 'slow', 'low_stock']).optional(),
  }).strict(),
  z.object({ type: z.literal('invoice_compare') }).strict(),
]);

export type CanvasViewState = z.infer<typeof canvasViewSchema>;

export type ChatAttachmentKind = 'csv' | 'xlsx' | 'pdf' | 'image';

export type AgentToolName =
  | 'search_catalog'
  | 'list_warehouses'
  | 'get_inventory_snapshot'
  | 'get_sales_analytics'
  | 'get_product_velocity'
  | 'get_open_purchase_orders'
  | 'get_pending_transfers'
  | 'get_recent_memos'
  | 'get_business_expenses'
  | 'search_market_price'
  | 'get_operation_status'
  | 'simulate_math_and_margin'
  | 'propose_stock_intake'
  | 'patch_active_stock_draft'
  | 'propose_inventory_update'
  | 'update_canvas_view'
  | 'save_merchant_memory'
  | 'forget_merchant_memory';

export interface AgentStepEvent {
  step: number; // 1..6
  maxSteps: 6;
  toolName: AgentToolName | 'model_reasoning';
  label: string;
  status: 'running' | 'completed' | 'failed';
  durationMs?: number;
}

export const memoryCategorySchema = z.enum([
  'warehouse_default',
  'product_alias',
  'language_pref',
  'analytics_pref',
  'workflow_note',
]);
export type MerchantMemoryCategory = z.infer<typeof memoryCategorySchema>;

export interface MerchantMemoryEntry {
  id: string;
  category: MerchantMemoryCategory;
  memoryKey: string;
  memoryValue: string;
  metadata: Record<string, unknown>;
  source: 'user_explicit' | 'agent_confirmed';
  updatedAt: string;
}

export const openStockDraftRowSummarySchema = z.object({
  rowIndex: z.number().int().nonnegative(),
  name: z.string().max(255),
  sku: z.string().max(100),
  mode: z.enum(['existing', 'new']),
  productId: uuidSchema.nullable(),
  warehouseId: uuidSchema.nullable(),
  quantity: z.string().max(40).nullable(),
  unitCost: z.string().max(40).nullable(),
  sellingPrice: z.string().max(40).nullable(),
  stockUnit: z.string().max(48),
  state: z.enum(['draft', 'confirmation_pending', 'queued', 'saved']),
  excluded: z.boolean().optional(),
}).strict();

export type OpenStockDraftRowSummary = z.infer<typeof openStockDraftRowSummarySchema>;

export const openStockDraftSummarySchema = z.object({
  jobId: uuidSchema,
  rowCount: z.number().int().nonnegative().max(1000),
  rows: z.array(openStockDraftRowSummarySchema).max(200),
}).strict();

export type OpenStockDraftSummary = z.infer<typeof openStockDraftSummarySchema>;

export interface WorkingMemoryState {
  pageContext?: { route: string; entityId?: string };
  activeCanvas: CanvasViewState;
  openStockDraft?: OpenStockDraftSummary;
  recentTurns: Array<{ role: 'user' | 'assistant' | 'system'; content: string; createdAt: string }>;
  compactedSummary: string | null;
  merchantMemories: MerchantMemoryEntry[];
}

export interface AgentRunContext {
  db: SupabaseClient;
  organizationId: string;
  ownerId: string;
  conversationId: string;
  providerName: 'gemini' | 'mock';
  model: string;
}

const stringOrNumberField = z.union([z.string(), z.number().finite()]).transform(v => String(v));

export const draftPatchOperationSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('update_row'),
    rowIndex: z.number().int().nonnegative().optional(),
    matchQuery: z.string().trim().min(1).max(160).optional(),
    patch: z.object({
      quantity: stringOrNumberField.refine(s => s.length <= 40).optional(),
      unitCost: stringOrNumberField.refine(s => s.length <= 40).optional(),
      sellingPrice: stringOrNumberField.refine(s => s.length <= 40).optional(),
      newName: z.string().max(255).optional(),
      stockUnit: z.string().max(48).optional(),
      warehouseId: uuidSchema.optional(),
    }),
  }),
  z.object({
    op: z.literal('deselect_row'),
    rowIndex: z.number().int().nonnegative().optional(),
    matchQuery: z.string().trim().min(1).max(160).optional(),
  }),
  z.object({
    op: z.literal('select_row'),
    rowIndex: z.number().int().nonnegative().optional(),
    matchQuery: z.string().trim().min(1).max(160).optional(),
  }),
  z.object({
    op: z.literal('set_warehouse_all'),
    warehouseId: uuidSchema,
  }),
]);

export type DraftPatchOperation = z.infer<typeof draftPatchOperationSchema>;

export interface PendingDraftPatchBundle {
  patchId: string;
  jobId: string;
  operations: DraftPatchOperation[];
  summary: string[];
}

export interface ConversationSummary {
  id: string;
  title: string;
  activeCanvas: CanvasViewState;
  summary: string | null;
  archivedAt: string | null;
  lastMessageAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationMessage {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant' | 'system';
  inputMode: 'text' | 'voice' | 'file';
  content: string;
  structuredPayload: {
    intent?: string;
    activeCanvas?: CanvasViewState;
    steps?: AgentStepEvent[];
    createdStockJob?: { jobId: string; rowCount?: number };
    draftPatch?: PendingDraftPatchBundle;
    inventoryOperationId?: string;
    inventoryOperation?: InventoryOperationRecord;
    attachmentMeta?: { kind: ChatAttachmentKind; fileName?: string; byteLength: number };
    marketPrices?: MarketPriceItemResult[];
    speedMode?: AISpeedMode;
    [key: string]: unknown;
  };
  createdAt: string;
}

export interface AgentTurnResult {
  conversationId: string;
  assistantMessageId: string;
  reply: string;
  intent: string;
  activeCanvas: CanvasViewState;
  steps: AgentStepEvent[];
  aborted?: boolean;
  createdStockJob?: { jobId: string; rows: ImportRow[]; append?: boolean };
  draftPatch?: PendingDraftPatchBundle;
  inventoryOperation?: InventoryOperationRecord;
  analyticsData?: BusinessAnalyticsResponse;
  marketPrices?: MarketPriceItemResult[];
  memoriesChanged?: boolean;
  telemetry: {
    stepCount: number;
    toolsCalled: string[];
    inputTokens: number;
    outputTokens: number;
    thoughtTokens: number;
    estimatedCostUsd: number;
    latencyMs: number;
    ttftMs?: number;
    firstToolMs?: number;
    speedMode?: AISpeedMode;
    model?: string;
    outcome: 'completed' | 'clarify' | 'rate_limited' | 'timeout' | 'failed' | 'aborted';
  };
}

export type ChatStreamEvent =
  | { type: 'step'; step: AgentStepEvent }
  | { type: 'delta'; text: string }
  | { type: 'staging_rows'; jobId?: string; rows: ImportRow[]; mode?: 'replace' | 'append' }
  | { type: 'final'; data: AgentTurnResult }
  | { type: 'aborted'; partialReply: string; conversationId?: string }
  | { type: 'error'; code?: string; error: string };
