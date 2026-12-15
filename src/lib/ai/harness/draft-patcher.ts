import { STOCK_UNITS } from '@/lib/industries';
import type { StockReviewDraft, StockReviewRow } from '@/lib/ai/stock-review-draft';
import type { DraftPatchOperation, PendingDraftPatchBundle } from '@/lib/ai/harness/types';

export interface DraftPatchUndoSnapshot {
  patchId: string;
  jobId: string;
  rows: StockReviewRow[];
  selectedIndices: number[];
}

export interface ApplyDraftPatchResult {
  nextRows: StockReviewRow[];
  nextSelectedIndices: number[];
  undoSnapshot: DraftPatchUndoSnapshot;
  appliedLabels: string[];
  clarifications: string[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_QTY_RE = /^\d{1,10}$/;
const VALID_MONEY_RE = /^\d{1,10}(?:\.\d{1,2})?$/;

function cloneRows(rows: StockReviewRow[]): StockReviewRow[] {
  return rows.map(row => ({
    ...row,
    ...(row.resolution ? { resolution: { ...row.resolution } } : {}),
    ...(row.attempt ? { attempt: { ...row.attempt } } : {}),
    ...(row.operation ? { operation: { ...row.operation } } : {}),
    ...(row.changes ? { changes: row.changes.map(c => ({ ...c })) } : {}),
  }));
}

function resolveTargetRowIndex(
  rows: StockReviewRow[],
  op: { rowIndex?: number; matchQuery?: string },
  requireDraft: boolean,
): { index: number } | { clarification: string } {
  if (op.rowIndex !== undefined) {
    if (!Number.isInteger(op.rowIndex) || op.rowIndex < 0 || op.rowIndex >= rows.length) {
      return { clarification: `Row ${op.rowIndex + 1} is outside the current draft.` };
    }
    const target = rows[op.rowIndex];
    if (requireDraft && target.state !== 'draft') {
      return { clarification: `Row ${op.rowIndex + 1} (${target.newName || target.source || 'item'}) is already ${target.state} and cannot be edited.` };
    }
    return { index: op.rowIndex };
  }

  const query = op.matchQuery?.trim().toLowerCase() ?? '';
  if (!query) {
    return { clarification: 'Specify which draft row to update.' };
  }

  const matches: number[] = [];
  rows.forEach((row, index) => {
    if (requireDraft && row.state !== 'draft') return;
    const haystack = [row.newName, row.source, row.newSku, row.productId]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    if (haystack.includes(query)) matches.push(index);
  });

  if (matches.length === 0) {
    return { clarification: `No editable draft row matched "${op.matchQuery?.trim()}".` };
  }
  if (matches.length > 1) {
    return { clarification: `Multiple draft rows matched "${op.matchQuery?.trim()}". Specify the exact row or item name.` };
  }
  return { index: matches[0] };
}

function applyRowFieldPatch(
  row: StockReviewRow,
  patch: NonNullable<Extract<DraftPatchOperation, { op: 'update_row' }>['patch']>,
): { updated: StockReviewRow; changedFields: string[]; error?: string } {
  const next: StockReviewRow = { ...row };
  const changedFields: string[] = [];

  if (patch.quantity !== undefined) {
    const qty = patch.quantity.trim();
    const numeric = Number(qty);
    if (!VALID_QTY_RE.test(qty) || !Number.isSafeInteger(numeric) || numeric <= 0 || numeric > 2_147_483_647) {
      return { updated: row, changedFields: [], error: `Quantity "${patch.quantity}" must be a positive whole number.` };
    }
    next.quantity = qty;
    changedFields.push(`qty -> ${qty}`);
  }

  if (patch.unitCost !== undefined) {
    const cost = patch.unitCost.trim();
    if (!VALID_MONEY_RE.test(cost) || Number(cost) > 9_999_999_999.99) {
      return { updated: row, changedFields: [], error: `Unit cost "${patch.unitCost}" must be a valid non-negative amount.` };
    }
    next.unitCost = cost;
    if (Number(cost) > 0) next.zeroConfirmed = false;
    changedFields.push(`cost -> ${cost}`);
  }

  if (patch.sellingPrice !== undefined) {
    const price = patch.sellingPrice.trim();
    if (!VALID_MONEY_RE.test(price) || Number(price) > 9_999_999_999.99) {
      return { updated: row, changedFields: [], error: `Selling price "${patch.sellingPrice}" must be a valid non-negative amount.` };
    }
    next.sellingPrice = price;
    changedFields.push(`price -> ${price}`);
  }

  if (patch.newName !== undefined) {
    const clean = patch.newName.trim();
    if (clean.length < 1 || clean.length > 255) {
      return { updated: row, changedFields: [], error: 'Product name must be between 1 and 255 characters.' };
    }
    if (next.mode === 'new') {
      next.newName = clean;
      changedFields.push(`name -> ${clean}`);
    }
  }

  if (patch.stockUnit !== undefined) {
    const unit = patch.stockUnit.trim();
    if (!STOCK_UNITS.some(allowed => allowed === unit)) {
      return { updated: row, changedFields: [], error: `Unit "${patch.stockUnit}" is not a supported stock unit.` };
    }
    if (next.mode === 'new') {
      next.stockUnit = unit;
      changedFields.push(`unit -> ${unit}`);
    }
  }

  if (patch.warehouseId !== undefined) {
    if (!UUID_RE.test(patch.warehouseId)) {
      return { updated: row, changedFields: [], error: 'Warehouse identifier must be a valid UUID.' };
    }
    next.warehouseId = patch.warehouseId;
    changedFields.push('warehouse updated');
  }

  return { updated: next, changedFields };
}

/**
 * Pure, deterministic draft patcher preserving `save_ai_stock_review` invariants:
 * - Never deletes or inserts rows (keeps source row length & indices intact)
 * - Never mutates rows whose state !== 'draft' (saved/queued/pending rows remain immutable)
 * - Emits an explicit undo snapshot for 1-tap rollback in the UI
 */
export function applyDraftPatchBundle(
  draft: Pick<StockReviewDraft, 'job' | 'rows'>,
  selectedIndices: number[],
  bundle: PendingDraftPatchBundle,
): ApplyDraftPatchResult {
  const sourceRows = draft.rows ?? [];
  const undoSnapshot: DraftPatchUndoSnapshot = {
    patchId: bundle.patchId,
    jobId: draft.job,
    rows: cloneRows(sourceRows),
    selectedIndices: [...selectedIndices],
  };

  if (bundle.jobId !== draft.job) {
    return {
      nextRows: cloneRows(sourceRows),
      nextSelectedIndices: [...selectedIndices],
      undoSnapshot,
      appliedLabels: [],
      clarifications: ['This draft edit belongs to a different stock review job.'],
    };
  }

  const nextRows = cloneRows(sourceRows);
  const selectedSet = new Set<number>(
    selectedIndices.filter(idx => Number.isInteger(idx) && idx >= 0 && idx < nextRows.length),
  );
  const appliedLabels: string[] = [];
  const clarifications: string[] = [];

  for (const op of bundle.operations) {
    if (op.op === 'set_warehouse_all') {
      if (!UUID_RE.test(op.warehouseId)) {
        clarifications.push('Choose a valid warehouse before updating all draft rows.');
        continue;
      }
      let updatedCount = 0;
      for (let i = 0; i < nextRows.length; i++) {
        if (nextRows[i].state === 'draft') {
          nextRows[i] = { ...nextRows[i], warehouseId: op.warehouseId, error: undefined, changes: undefined };
          updatedCount++;
        }
      }
      if (updatedCount > 0) {
        appliedLabels.push(`Assigned warehouse on ${updatedCount} draft row(s)`);
      } else {
        clarifications.push('No editable draft rows remain to update.');
      }
      continue;
    }

    if (op.op === 'update_row') {
      const resolved = resolveTargetRowIndex(nextRows, op, true);
      if ('clarification' in resolved) {
        clarifications.push(resolved.clarification);
        continue;
      }
      const current = nextRows[resolved.index];
      const patched = applyRowFieldPatch(current, op.patch);
      if (patched.error) {
        clarifications.push(patched.error);
        continue;
      }
      if (patched.changedFields.length > 0) {
        nextRows[resolved.index] = {
          ...patched.updated,
          error: undefined,
          changes: undefined,
        };
        const rowName = patched.updated.newName || patched.updated.source || `Row ${resolved.index + 1}`;
        appliedLabels.push(`Updated ${rowName}: ${patched.changedFields.join(', ')}`);
      }
      continue;
    }

    if (op.op === 'deselect_row') {
      const resolved = resolveTargetRowIndex(nextRows, op, false);
      if ('clarification' in resolved) {
        clarifications.push(resolved.clarification);
        continue;
      }
      selectedSet.delete(resolved.index);
      const rowName = nextRows[resolved.index].newName || nextRows[resolved.index].source || `Row ${resolved.index + 1}`;
      appliedLabels.push(`Excluded ${rowName} from this batch`);
      continue;
    }

    if (op.op === 'select_row') {
      const resolved = resolveTargetRowIndex(nextRows, op, true);
      if ('clarification' in resolved) {
        clarifications.push(resolved.clarification);
        continue;
      }
      selectedSet.add(resolved.index);
      const rowName = nextRows[resolved.index].newName || nextRows[resolved.index].source || `Row ${resolved.index + 1}`;
      appliedLabels.push(`Included ${rowName} in this batch`);
    }
  }

  return {
    nextRows,
    nextSelectedIndices: [...selectedSet].sort((a, b) => a - b),
    undoSnapshot,
    appliedLabels,
    clarifications,
  };
}

export function restoreDraftPatchUndo(undoSnapshot: DraftPatchUndoSnapshot): {
  rows: StockReviewRow[];
  selectedIndices: number[];
} {
  return {
    rows: cloneRows(undoSnapshot.rows),
    selectedIndices: [...undoSnapshot.selectedIndices],
  };
}
