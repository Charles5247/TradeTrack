import { z } from 'zod';
import { apiContext } from '@/lib/auth/api-context';
import type { Database } from '@/lib/supabase/types';
import { assertExpectedAccount } from '@/lib/auth/expected-account';
import { sameRequestOrigin } from '@/lib/auth/same-origin';
import {
  reviewActionSchema, reviewSnapshotSchema, serverReviewSchema,
  selectionSchema, approvalSchema, executionSchema, batchExecutionSchema, stockReviewIdSchema,
} from '@/lib/ai/stock-review-contract';
import { retrySupabaseRpc } from '@/lib/ai/transient-retry';

type ReviewFunction = 'get_ai_stock_review' | 'save_ai_stock_review' | 'preview_ai_stock_selection'
  | 'approve_ai_stock_selection' | 'execute_ai_stock_selection_row' | 'close_ai_stock_review';

class StockReviewApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'StockReviewApiError';
  }
}

const UNAVAILABLE_MESSAGE = 'Could not confirm this stock review right now. Keep your draft and try again.';

const ALLOWED_REVIEW_RPC_ERRORS: Record<string, { status: number; message: string }> = {
  STOCK_REVIEW_FORBIDDEN: {
    status: 403,
    message: 'Only an entitled business owner can review or apply stock.',
  },
  REVISION_CONFLICT: {
    status: 409,
    message: 'This stock review changed on your account. Reload the saved review before continuing.',
  },
  STOCK_REVIEW_CONFLICT: {
    status: 409,
    message: 'This stock review is already in conflict. Reload and try again.',
  },
  DELIVERY_ALREADY_RECEIVED: {
    status: 409,
    message: 'This delivery reference is already in use. Check the original review or receipt before receiving stock.',
  },
  DELIVERY_REFERENCE_REQUIRED: {
    status: 409,
    message: 'These source contents match another review with an approval or receipt. Check the original before continuing. If this is a different delivery, enter its own delivery reference.',
  },
  DELIVERY_DISTINCT_CONFIRMATION_REQUIRED: {
    status: 409,
    message: 'These source contents match another review with an approval or receipt. Confirm this is a different physical delivery before using its own delivery reference.',
  },
  DELIVERY_REFERENCE_CHANGED: {
    status: 409,
    message: 'Use the original delivery reference to receive the remaining items in this review.',
  },
  STOCK_REVIEW_NOT_FOUND: {
    status: 400,
    message: 'Stock review or selection not found. Reload to check its current status.',
  },
  STOCK_REVIEW_INVALID: {
    status: 400,
    message: 'Check the stock review rows and duplicate resolutions before saving.',
  },
  REVIEW_NOT_READY: {
    status: 400,
    message: 'Resolve product, destination, whole quantity, and buying cost before continuing.',
  },
  REVIEW_NOT_CONFIRMED: {
    status: 400,
    message: 'Stock review was not confirmed. Keep the original review and check its status.',
  },
  SOURCE_EVIDENCE_REQUIRED: {
    status: 400,
    message: 'Resubmit the source before saving a new reviewed receipt.',
  },
  COMPLETED_ROW_IMMUTABLE: {
    status: 400,
    message: 'A saved receipt cannot be edited.',
  },
  DUPLICATE_PRODUCT_ROWS: {
    status: 400,
    message: 'Clarify repeated product lines before receiving stock.',
  },
  DUPLICATE_RESOLUTION_REQUIRED: {
    status: 400,
    message: 'Resolve duplicate product rows before continuing.',
  },
  DELIVERY_REFERENCE_INVALID: {
    status: 400,
    message: 'Enter the delivery reference on one line using up to 120 characters.',
  },
  APPROVAL_POLICY_NOT_CONFIGURED: {
    status: 400,
    message: 'Configure an approved review expiry before applying stock.',
  },
  SELECTION_MISMATCH: {
    status: 400,
    message: 'Review the exact server selection before approving.',
  },
  APPROVAL_EXPIRED: {
    status: 400,
    message: 'This approval expired. Prepare a fresh review.',
  },
  ALREADY_COMPLETED: {
    status: 400,
    message: 'This source row already has a receipt.',
  },
  UNRESOLVED_OPERATIONS: {
    status: 400,
    message: 'Check or resolve approved receipts before closing this review.',
  },
  EXISTING_VALUATION_REVIEW_REQUIRED: {
    status: 400,
    message: 'Review the existing zero-cost stock valuation before receiving.',
  },
  IDEMPOTENCY_CONFLICT: {
    status: 400,
    message: 'This row has different saved effects. Reload the review to check its status.',
  },
  APPROVAL_REQUIRED: {
    status: 400,
    message: 'Review and approve a server selection first.',
  },
  STOCK_APPROVAL_EXPIRED_DURING_EXECUTION: {
    status: 400,
    message: 'This approval expired before the receipt completed. Reload to check its status.',
  },
  ROW_INVALID: {
    status: 400,
    message: 'Check the stock review row details before continuing.',
  },
  LOCATION_REQUIRED: {
    status: 400,
    message: 'Choose a warehouse in your business before continuing.',
  },
};

function mapStockReviewRpcError(error: { code?: string; message?: string }): StockReviewApiError {
  if (error.code === 'PGRST202' || error.code === '42883') {
    return new StockReviewApiError(
      503,
      'STOCK_REVIEW_SETUP_REQUIRED',
      'The server review update is not available yet. Keep your draft and contact support.',
    );
  }
  if (!error.code || error.code === 'P0001') {
    const raw = typeof error.message === 'string' ? error.message.trim() : '';
    const match = /^([A-Z][A-Z0-9_]+)(?::[\s\S]*)?$/.exec(raw);
    const code = match?.[1];
    if (code && Object.hasOwn(ALLOWED_REVIEW_RPC_ERRORS, code)) {
      const mapped = ALLOWED_REVIEW_RPC_ERRORS[code];
      return new StockReviewApiError(mapped.status, code, mapped.message);
    }
  }
  return new StockReviewApiError(503, 'STOCK_REVIEW_UNAVAILABLE', UNAVAILABLE_MESSAGE);
}

async function context(request: Request) {
  if (!sameRequestOrigin(request)) {
    throw new StockReviewApiError(403, 'FORBIDDEN', 'Open the review from this application before applying stock.');
  }
  const ctx = await apiContext(['business_owner']);
  assertExpectedAccount(request, ctx.profile);
  const rpc = async <Name extends ReviewFunction>(name: Name, args: Database['public']['Functions'][Name]['Args']) => {
    const idempotent = name === 'get_ai_stock_review'
      || name === 'execute_ai_stock_selection_row'
      || name === 'close_ai_stock_review'
      || name === 'save_ai_stock_review';
    const { data, error } = idempotent
      ? await retrySupabaseRpc(async () => ctx.db.rpc(name, args), { maxRetries: 1, delayMs: 350 })
      : await ctx.db.rpc(name, args);
    if (error) throw mapStockReviewRpcError(error);
    return data;
  };
  return { ...ctx, rpc };
}

export async function GET(request: Request) {
  try {
    const { rpc } = await context(request);
    const job = new URL(request.url).searchParams.get('job');
    if (job !== null && !stockReviewIdSchema.safeParse(job).success) {
      throw new StockReviewApiError(400, 'INVALID_JOB', 'Choose a valid stock review.');
    }
    const data = await rpc('get_ai_stock_review', { p_job_id: job });
    return Response.json(data === null ? null : reviewSnapshotSchema.parse(data));
  } catch (cause) { return failure(cause); }
}

export async function POST(request: Request) {
  try {
    const { rpc } = await context(request);
    const body = reviewActionSchema.parse(await request.json());
    switch (body.action) {
      case 'save_review':
        return Response.json(serverReviewSchema.parse(await rpc('save_ai_stock_review', {
          p_job_id: body.job, p_expected_revision: body.expected_revision, p_rows: body.rows,
        })));
      case 'preview_selection':
        return Response.json(selectionSchema.parse(await rpc('preview_ai_stock_selection', {
          p_job_id: body.job, p_revision: body.revision, p_row_indices: body.row_indices, p_physical_received: body.physical_received,
          p_delivery_reference: body.delivery_reference ?? null, p_distinct_delivery: body.distinct_delivery === true,
        })));
      case 'approve_selection':
        return Response.json(approvalSchema.parse(await rpc('approve_ai_stock_selection', {
          p_job_id: body.job, p_selection_id: body.selection_id, p_revision: body.revision, p_review_digest: body.review_digest,
        })));
      case 'execute_reviewed':
        return Response.json(executionSchema.parse(await rpc('execute_ai_stock_selection_row', {
          p_job_id: body.job, p_approval_id: body.approval_id, p_row_index: body.row_index,
        })));
      case 'execute_reviewed_batch': {
        const uniqueIndices = [...new Set(body.row_indices)];
        const results: Array<z.infer<typeof executionSchema>> = [];
        const concurrency = 4;
        for (let i = 0; i < uniqueIndices.length; i += concurrency) {
          const slice = uniqueIndices.slice(i, i + concurrency);
          const chunk = await Promise.all(
            slice.map(async rowIndex =>
              executionSchema.parse(await rpc('execute_ai_stock_selection_row', {
                p_job_id: body.job, p_approval_id: body.approval_id, p_row_index: rowIndex,
              })),
            ),
          );
          results.push(...chunk);
        }
        return Response.json(batchExecutionSchema.parse({ results }));
      }
      case 'close_review':
        await rpc('close_ai_stock_review', { p_job_id: body.job, p_expected_revision: body.expected_revision });
        return Response.json({ closed: true });
    }
  } catch (cause) { return failure(cause); }
}

function failure(cause: unknown) {
  if (cause instanceof StockReviewApiError) {
    return Response.json({ code: cause.code, error: cause.message }, { status: cause.status });
  }
  if (cause instanceof SyntaxError) {
    return Response.json({ code: 'INVALID_REVIEW_REQUEST', error: 'Invalid request body.' }, { status: 400 });
  }
  if (cause instanceof z.ZodError) {
    return Response.json({
      code: 'INVALID_REVIEW_REQUEST',
      error: 'The stock review could not be validated. Reload it before continuing.',
    }, { status: 400 });
  }
  const message = cause instanceof Error ? cause.message : '';
  if (message === 'Sign in required') {
    return Response.json({ code: 'UNAUTHENTICATED', error: 'Sign in required.' }, { status: 401 });
  }
  if (message === 'Permission denied') {
    return Response.json({ code: 'FORBIDDEN', error: 'Only an active business owner can review stock receipts.' }, { status: 403 });
  }
  if (message.startsWith('ACCOUNT_CHANGED:')) {
    return Response.json({
      code: 'ACCOUNT_CHANGED',
      error: 'Your account changed. Reopen this task in its original account.',
    }, { status: 409 });
  }
  return Response.json({ code: 'STOCK_REVIEW_UNAVAILABLE', error: UNAVAILABLE_MESSAGE }, { status: 503 });
}
