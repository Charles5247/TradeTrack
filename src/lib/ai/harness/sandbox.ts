import { z } from 'zod';
import { mapAIRpcError } from '@/lib/ai/api-error';
import {
  inventoryOperationRecordSchema,
  inventoryUpdateItemSchema,
  type InventoryOperationRecord,
  type InventoryUpdateRequestItem,
} from '@/lib/ai/inventory-update-contract';
import type { AgentRunContext } from '@/lib/ai/harness/types';

type Token =
  | { type: 'number'; value: number }
  | { type: 'op'; value: '+' | '-' | '*' | '/' }
  | { type: 'lparen' }
  | { type: 'rparen' };

const MAX_EXPRESSION_LENGTH = 256;
const MAX_PAREN_DEPTH = 16;

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function tokenizeArithmetic(expression: string): { ok: true; tokens: Token[] } | { ok: false; error: string } {
  const trimmed = expression.trim();
  if (!trimmed || trimmed.length > MAX_EXPRESSION_LENGTH) {
    return { ok: false, error: 'Expression must be between 1 and 256 characters.' };
  }

  const tokens: Token[] = [];
  let depth = 0;
  let i = 0;

  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '(') {
      depth++;
      if (depth > MAX_PAREN_DEPTH) {
        return { ok: false, error: 'Parentheses nesting exceeds limit.' };
      }
      tokens.push({ type: 'lparen' });
      i++;
      continue;
    }
    if (ch === ')') {
      depth--;
      if (depth < 0) {
        return { ok: false, error: 'Unbalanced closing parenthesis.' };
      }
      tokens.push({ type: 'rparen' });
      i++;
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/') {
      tokens.push({ type: 'op', value: ch });
      i++;
      continue;
    }
    if ((ch >= '0' && ch <= '9') || ch === '.') {
      let end = i;
      let dots = 0;
      while (end < trimmed.length && ((trimmed[end] >= '0' && trimmed[end] <= '9') || trimmed[end] === '.')) {
        if (trimmed[end] === '.') dots++;
        end++;
      }
      const raw = trimmed.slice(i, end);
      if (dots > 1 || raw === '.') {
        return { ok: false, error: `Invalid number "${raw}".` };
      }
      const num = Number(raw);
      if (!Number.isFinite(num)) {
        return { ok: false, error: `Number "${raw}" is out of range.` };
      }
      tokens.push({ type: 'number', value: num });
      i = end;
      continue;
    }
    return { ok: false, error: `Unsupported character "${ch}" in arithmetic expression.` };
  }

  if (depth !== 0) {
    return { ok: false, error: 'Unclosed parenthesis in arithmetic expression.' };
  }
  if (tokens.length === 0) {
    return { ok: false, error: 'Empty arithmetic expression.' };
  }
  return { ok: true, tokens };
}

/**
 * Deterministic recursive-descent arithmetic evaluator.
 * Strictly zero dynamic code execution, zero shell, zero raw SQL.
 */
export function evaluateSafeArithmetic(expression: string): { ok: true; value: number } | { ok: false; error: string } {
  const lexed = tokenizeArithmetic(expression);
  if (!lexed.ok) return lexed;

  const { tokens } = lexed;
  let cursor = 0;

  const peek = () => tokens[cursor];
  const consume = () => tokens[cursor++];

  function parseExpression(): number {
    let left = parseTerm();
    while (true) {
      const next = peek();
      if (next?.type === 'op' && (next.value === '+' || next.value === '-')) {
        consume();
        const right = parseTerm();
        left = next.value === '+' ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  }

  function parseTerm(): number {
    let left = parseFactor();
    while (true) {
      const next = peek();
      if (next?.type === 'op' && (next.value === '*' || next.value === '/')) {
        consume();
        const right = parseFactor();
        if (next.value === '/') {
          if (right === 0) throw new Error('Division by zero is not allowed.');
          left = left / right;
        } else {
          left = left * right;
        }
      } else {
        break;
      }
    }
    return left;
  }

  function parseFactor(): number {
    const next = peek();
    if (!next) throw new Error('Unexpected end of expression.');

    if (next.type === 'op' && (next.value === '+' || next.value === '-')) {
      consume();
      const val = parseFactor();
      return next.value === '-' ? -val : val;
    }
    if (next.type === 'number') {
      consume();
      return next.value;
    }
    if (next.type === 'lparen') {
      consume();
      const inner = parseExpression();
      const close = consume();
      if (close?.type !== 'rparen') {
        throw new Error('Expected closing parenthesis.');
      }
      return inner;
    }
    throw new Error('Unexpected token in arithmetic expression.');
  }

  try {
    const value = parseExpression();
    if (cursor !== tokens.length) {
      return { ok: false, error: 'Unexpected trailing tokens in expression.' };
    }
    if (!Number.isFinite(value)) {
      return { ok: false, error: 'Calculation resulted in a non-finite value.' };
    }
    return { ok: true, value };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid arithmetic expression.' };
  }
}

export const mathAndMarginInputSchema = z.object({
  expression: z.string().max(256).optional(),
  packs: z.number().finite().positive().max(1_000_000).optional(),
  unitsPerPack: z.number().finite().positive().max(1_000_000).optional(),
  totalCost: z.number().finite().min(0).max(999_999_999_999).optional(),
  unitCost: z.number().finite().min(0).max(999_999_999_999).optional(),
  proposedSellingPrice: z.number().finite().min(0).max(999_999_999_999).optional(),
  quantity: z.number().finite().positive().max(2_147_483_647).optional(),
}).strict();

export type MathAndMarginInput = z.infer<typeof mathAndMarginInputSchema>;

export interface MathAndMarginResult {
  expressionResult?: number;
  totalUnits?: number;
  computedUnitCost?: number;
  unitCost?: number;
  proposedSellingPrice?: number;
  profitPerUnit?: number;
  grossMarginPercent?: number;
  markupPercent?: number;
  totalRevenue?: number;
  totalCost?: number;
  totalProfit?: number;
  warnings: string[];
}

export function simulateMathAndMargin(rawInput: MathAndMarginInput): MathAndMarginResult {
  const input = mathAndMarginInputSchema.parse(rawInput);
  const warnings: string[] = [];
  const result: MathAndMarginResult = { warnings };

  if (input.expression !== undefined) {
    const evaluated = evaluateSafeArithmetic(input.expression);
    if (!evaluated.ok) {
      throw new Error(evaluated.error);
    }
    result.expressionResult = round2(evaluated.value);
  }

  let effectiveUnitCost = input.unitCost;
  let effectiveQuantity = input.quantity;

  if (input.packs !== undefined && input.unitsPerPack !== undefined) {
    const totalUnits = input.packs * input.unitsPerPack;
    result.totalUnits = round2(totalUnits);
    if (effectiveQuantity === undefined) {
      effectiveQuantity = totalUnits;
    }
    if (input.totalCost !== undefined && totalUnits > 0) {
      const unitCostFromPack = round2(input.totalCost / totalUnits);
      result.computedUnitCost = unitCostFromPack;
      if (effectiveUnitCost === undefined) {
        effectiveUnitCost = unitCostFromPack;
      }
    }
  } else if (input.totalCost !== undefined && effectiveQuantity !== undefined && effectiveQuantity > 0) {
    const unitCostFromTotal = round2(input.totalCost / effectiveQuantity);
    result.computedUnitCost = unitCostFromTotal;
    if (effectiveUnitCost === undefined) {
      effectiveUnitCost = unitCostFromTotal;
    }
  }

  if (effectiveUnitCost !== undefined) {
    result.unitCost = round2(effectiveUnitCost);
    if (effectiveUnitCost === 0) {
      warnings.push('Unit cost is zero. Margin reflects 100% gross profit only if stock was genuinely free.');
    }
  }

  if (input.proposedSellingPrice !== undefined) {
    result.proposedSellingPrice = round2(input.proposedSellingPrice);
  }

  if (effectiveUnitCost !== undefined && input.proposedSellingPrice !== undefined) {
    const profitPerUnit = round2(input.proposedSellingPrice - effectiveUnitCost);
    result.profitPerUnit = profitPerUnit;

    if (input.proposedSellingPrice < effectiveUnitCost) {
      warnings.push('Selling price is below unit cost — this sale would lose money per unit.');
    }

    if (input.proposedSellingPrice > 0) {
      result.grossMarginPercent = round2((profitPerUnit / input.proposedSellingPrice) * 100);
    } else {
      result.grossMarginPercent = null as unknown as undefined;
      warnings.push('Selling price is zero; gross margin percentage is undefined.');
    }

    if (effectiveUnitCost > 0) {
      result.markupPercent = round2((profitPerUnit / effectiveUnitCost) * 100);
    }

    if (effectiveQuantity !== undefined) {
      result.totalRevenue = round2(input.proposedSellingPrice * effectiveQuantity);
      result.totalCost = round2(effectiveUnitCost * effectiveQuantity);
      result.totalProfit = round2(profitPerUnit * effectiveQuantity);
    }
  }

  return result;
}

function toRpcItem(item: InventoryUpdateRequestItem): Record<string, unknown> {
  if (item.kind === 'stock_adjustment') {
    return {
      kind: item.kind,
      product_id: item.productId,
      warehouse_id: item.warehouseId,
      ...(item.quantityDelta !== undefined ? { quantity_delta: item.quantityDelta } : {}),
      ...(item.countedQuantity !== undefined ? { counted_quantity: item.countedQuantity } : {}),
      reason_code: item.reasonCode,
      note: item.note,
    };
  }
  if (item.kind === 'reorder_level_update') {
    return {
      kind: item.kind,
      product_id: item.productId,
      warehouse_id: item.warehouseId,
      new_min_stock_level: item.newMinStockLevel,
    };
  }
  return {
    kind: item.kind,
    product_id: item.productId,
    new_selling_price_minor: item.newSellingPriceMinor,
  };
}

export async function runInventoryUpdateDryRun(
  ctx: AgentRunContext,
  operationId: string,
  items: InventoryUpdateRequestItem[],
): Promise<InventoryOperationRecord> {
  const validated = z.array(inventoryUpdateItemSchema).min(1).max(50).parse(items);
  const { data, error } = await ctx.db.rpc('preview_ai_inventory_update', {
    p_operation_id: operationId,
    p_items: validated.map(toRpcItem),
    p_conversation_id: ctx.conversationId,
  });

  if (error) {
    throw mapAIRpcError(error.message);
  }
  return inventoryOperationRecordSchema.parse(data);
}
