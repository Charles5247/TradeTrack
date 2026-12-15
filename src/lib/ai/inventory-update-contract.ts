import { z } from 'zod';
import { stockReviewIdSchema } from '@/lib/ai/stock-review-contract';

export const uuidSchema = stockReviewIdSchema;
export const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

export const inventoryAdjustmentReasonSchema = z.enum([
  'damage',
  'expired',
  'stock_count',
  'shrinkage',
  'return',
  'other',
]);
export type InventoryAdjustmentReason = z.infer<typeof inventoryAdjustmentReasonSchema>;

export const inventoryUpdateItemSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('stock_adjustment'),
    productId: uuidSchema,
    warehouseId: uuidSchema,
    quantityDelta: z.number().int().min(-2_147_483_647).max(2_147_483_647).refine(n => n !== 0, 'Adjustment cannot be zero').optional(),
    countedQuantity: z.number().int().min(0).max(2_147_483_647).optional(),
    reasonCode: inventoryAdjustmentReasonSchema,
    note: z.string().trim().min(3).max(300),
  }).strict().refine(
    v => (v.quantityDelta !== undefined) !== (v.countedQuantity !== undefined),
    'Provide either quantityDelta or countedQuantity',
  ),
  z.object({
    kind: z.literal('reorder_level_update'),
    productId: uuidSchema,
    warehouseId: uuidSchema,
    newMinStockLevel: z.number().int().min(0).max(1_000_000),
  }).strict(),
  z.object({
    kind: z.literal('selling_price_update'),
    productId: uuidSchema,
    newSellingPriceMinor: z.number().int().min(1).max(999_999_999_999),
  }).strict(),
]);

export type InventoryUpdateRequestItem = z.infer<typeof inventoryUpdateItemSchema>;

export const inventoryUpdateActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('preview'),
    operationId: uuidSchema,
    items: z.array(inventoryUpdateItemSchema).min(1).max(50),
    conversationId: uuidSchema.optional(),
  }).strict(),
  z.object({
    action: z.literal('approve'),
    operationId: uuidSchema,
    reviewDigest: sha256Schema,
  }).strict(),
  z.object({
    action: z.literal('execute'),
    operationId: uuidSchema,
    reviewDigest: sha256Schema,
    confirm: z.literal(true),
  }).strict(),
  z.object({
    action: z.literal('status'),
    operationId: uuidSchema,
  }).strict(),
]);

export type InventoryUpdateAction = z.infer<typeof inventoryUpdateActionSchema>;

export const inventoryPreviewItemSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('stock_adjustment'),
    productId: uuidSchema,
    productName: z.string(),
    sku: z.string(),
    stockUnit: z.string(),
    warehouseId: uuidSchema,
    warehouseName: z.string(),
    inventoryId: uuidSchema.nullable(),
    inventoryVersion: z.string(),
    oldQuantity: z.number().int(),
    quantityDelta: z.number().int(),
    newQuantity: z.number().int().min(0),
    reasonCode: inventoryAdjustmentReasonSchema,
    note: z.string(),
  }).strict(),
  z.object({
    kind: z.literal('reorder_level_update'),
    productId: uuidSchema,
    productName: z.string(),
    sku: z.string(),
    stockUnit: z.string(),
    warehouseId: uuidSchema,
    warehouseName: z.string(),
    inventoryId: uuidSchema.nullable(),
    inventoryVersion: z.string(),
    oldMinStockLevel: z.number().int().nullable(),
    newMinStockLevel: z.number().int().min(0),
  }).strict(),
  z.object({
    kind: z.literal('selling_price_update'),
    productId: uuidSchema,
    productName: z.string(),
    sku: z.string(),
    stockUnit: z.string(),
    productVersion: z.string(),
    oldSellingPriceMinor: z.number().int().min(0),
    newSellingPriceMinor: z.number().int().min(1),
  }).strict(),
]);

export type InventoryPreviewItem = z.infer<typeof inventoryPreviewItemSchema>;

export const inventoryOperationConflictSchema = z.object({
  kind: z.string(),
  productId: uuidSchema,
  productName: z.string(),
  warehouseId: uuidSchema.nullable().optional(),
  reason: z.string(),
  expected: z.unknown().optional(),
  current: z.unknown().optional(),
}).strict();

export type InventoryOperationConflictItem = z.infer<typeof inventoryOperationConflictSchema>;

export const inventoryOperationResultSchema = z.object({
  appliedCount: z.number().int().nonnegative().optional(),
  applied: z.array(z.object({
    kind: z.string(),
    productId: uuidSchema,
    warehouseId: uuidSchema.nullable().optional(),
  }).strict()).optional(),
  conflicts: z.array(inventoryOperationConflictSchema).optional(),
}).strict();

export type InventoryOperationResult = z.infer<typeof inventoryOperationResultSchema>;

export const inventoryOperationRecordSchema = z.object({
  operationId: uuidSchema,
  organizationId: uuidSchema,
  ownerId: uuidSchema,
  conversationId: uuidSchema.nullable(),
  status: z.enum(['previewed', 'approved', 'executed', 'conflict', 'expired']),
  reviewDigest: sha256Schema,
  requestedItems: z.array(inventoryUpdateItemSchema),
  previewItems: z.array(inventoryPreviewItemSchema),
  result: inventoryOperationResultSchema.nullable(),
  expiresAt: z.string(),
  approvedAt: z.string().nullable(),
  executedAt: z.string().nullable(),
  createdAt: z.string(),
}).strict();

export type InventoryOperationRecord = z.infer<typeof inventoryOperationRecordSchema>;
