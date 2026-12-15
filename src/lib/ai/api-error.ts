import { z } from 'zod';
import { GeminiRequestError } from '@/lib/ai/gemini-error';
import { StockSpreadsheetError } from '@/lib/ai/stock-spreadsheet';

export class AIApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AIApiError';
  }
}

export function mapAIRpcError(message: string): AIApiError {
  if (/limit reached|RATE_LIMITED/i.test(message)) {
    return new AIApiError(429, 'RATE_LIMITED', 'Assistant usage limit reached. Please try again later.');
  }
  if (/Business owner required|AI requires|Owner or manager required|STOCK_REVIEW_FORBIDDEN|AI_RUN_FORBIDDEN/i.test(message)) {
    return new AIApiError(403, 'FORBIDDEN', 'Only an entitled business owner can use the assistant.');
  }
  if (/PAYLOAD_CHANGED/i.test(message)) {
    return new AIApiError(409, 'PAYLOAD_CHANGED', 'This operation ID was already used with different details. Check its original result.');
  }
  if (/APPROVAL_EXPIRED/i.test(message)) {
    return new AIApiError(409, 'APPROVAL_EXPIRED', 'This review expired. Prepare a fresh preview.');
  }
  if (/STALE_PREVIEW/i.test(message)) {
    return new AIApiError(409, 'STALE_PREVIEW', 'Stock or price changed since preview. Refresh and review again.');
  }
  if (/STOCK_REVIEW_CONFLICT|REVISION_CONFLICT/i.test(message)) {
    return new AIApiError(409, 'STOCK_REVIEW_CONFLICT', 'This assistant draft is already in conflict. Reload and try again.');
  }
  if (/NEGATIVE_STOCK_NOT_ALLOWED/i.test(message)) {
    return new AIApiError(400, 'NEGATIVE_STOCK_NOT_ALLOWED', 'Stock cannot be reduced below zero.');
  }
  if (/REASON_REQUIRED/i.test(message)) {
    return new AIApiError(400, 'REASON_REQUIRED', 'Enter a valid reason code and note (3-300 characters).');
  }
  if (/INVENTORY_UPDATE_UNCHANGED/i.test(message)) {
    return new AIApiError(400, 'INVENTORY_UPDATE_UNCHANGED', 'The proposed value already matches the current record.');
  }
  if (/APPROVAL_REQUIRED/i.test(message)) {
    return new AIApiError(400, 'APPROVAL_REQUIRED', 'Approve the reviewed changes before applying.');
  }
  if (/INVENTORY_UPDATE_INVALID|AI_RUN_INVALID/i.test(message)) {
    return new AIApiError(400, 'INVENTORY_UPDATE_INVALID', 'Check the update details and try again.');
  }
  if (/INVENTORY_UPDATE_NOT_FOUND/i.test(message)) {
    return new AIApiError(404, 'INVENTORY_UPDATE_NOT_FOUND', 'Inventory update operation not found.');
  }
  if (/CONVERSATION_NOT_FOUND/i.test(message)) {
    return new AIApiError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found.');
  }
  if (/STOCK_REVIEW_INVALID/i.test(message)) {
    return new AIApiError(400, 'INVALID_REQUEST', 'Check the assistant source details and try again.');
  }
  if (/STOCK_REVIEW_NOT_FOUND|Ready suggestion not found|Pending AI request not found|not found/i.test(message)) {
    return new AIApiError(400, 'INVALID_REQUEST', 'Assistant task not found.');
  }
  return new AIApiError(503, 'AI_UNAVAILABLE', 'Assistant service is temporarily unavailable. Try again shortly.');
}

export function toAIApiErrorResponse(cause: unknown, unavailableMessage: string) {
  if (cause instanceof AIApiError) {
    return Response.json({ code: cause.code, error: cause.message }, { status: cause.status });
  }
  if (cause instanceof StockSpreadsheetError) {
    return Response.json({ code: 'INVALID_SPREADSHEET', error: cause.message }, { status: 400 });
  }
  if (cause instanceof GeminiRequestError) {
    const status = cause.code === 'busy' ? 429
      : ['configuration', 'timeout', 'network'].includes(cause.code) ? 503 : 400;
    const code = cause.code === 'busy' ? 'RATE_LIMITED' : status === 503 ? 'AI_UNAVAILABLE' : 'AI_DRAFT_FAILED';
    return Response.json({ code, error: cause.message }, { status });
  }
  if (cause instanceof SyntaxError || cause instanceof z.ZodError) {
    return Response.json({ code: 'INVALID_REQUEST', error: 'Check your assistant request details and try again.' }, { status: 400 });
  }
  const message = cause instanceof Error ? cause.message : '';
  if (message === 'Sign in required') {
    return Response.json({ code: 'UNAUTHENTICATED', error: 'Sign in to use the assistant.' }, { status: 401 });
  }
  if (message === 'Permission denied') {
    return Response.json({ code: 'FORBIDDEN', error: 'Only an active business owner can use the assistant.' }, { status: 403 });
  }
  if (message.startsWith('ACCOUNT_CHANGED:')) {
    return Response.json({
      code: 'ACCOUNT_CHANGED',
      error: 'Your account changed. Reopen this task in its original account.',
    }, { status: 409 });
  }
  return Response.json({ code: 'AI_UNAVAILABLE', error: unavailableMessage }, { status: 503 });
}
