import { apiContext } from '@/lib/auth/api-context';
import { assertExpectedAccount } from '@/lib/auth/expected-account';
import { sameRequestOrigin } from '@/lib/auth/same-origin';
import { AIApiError, toAIApiErrorResponse } from '@/lib/ai/api-error';
import { hasAIEntitlement } from '@/lib/ai/entitlement';
import { uuidSchema } from '@/lib/ai/inventory-update-contract';
import {
  deleteMerchantMemory,
  listMerchantMemory,
  memoryUpsertInputSchema,
  upsertMerchantMemory,
} from '@/lib/ai/harness/memory';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

function errorResponse(cause: unknown, unavailableMessage: string) {
  const res = toAIApiErrorResponse(cause, unavailableMessage);
  res.headers.set('Cache-Control', 'private, no-store');
  return res;
}

async function authorizeMemoryContext(request: Request) {
  if (!sameRequestOrigin(request)) {
    throw new AIApiError(403, 'FORBIDDEN', 'Open the assistant from this application.');
  }
  const ctx = await apiContext(['business_owner']);
  assertExpectedAccount(request, ctx.profile);

  const { data: sub, error: subErr } = await ctx.db.rpc('verify_business_subscription');
  if (subErr) {
    throw new AIApiError(503, 'AI_UNAVAILABLE', 'Assistant service is unavailable right now.');
  }
  if (!sub || !hasAIEntitlement(sub)) {
    throw new AIApiError(403, 'AI_ENTITLEMENT_REQUIRED', 'AI requires an active introductory period or Growth plan and above.');
  }
  return ctx;
}

export async function GET(request: Request) {
  try {
    const { db, org, profile } = await authorizeMemoryContext(request);
    const memories = await listMerchantMemory(db, org, profile.id);
    return Response.json({ memories }, { headers: NO_STORE });
  } catch (cause) {
    return errorResponse(cause, 'Could not load assistant memory right now.');
  }
}

export async function POST(request: Request) {
  try {
    const { db, org, profile } = await authorizeMemoryContext(request);
    const body = memoryUpsertInputSchema.parse(await request.json());
    const memory = await upsertMerchantMemory(db, org, profile.id, {
      ...body,
      source: 'user_explicit',
    });
    return Response.json({ memory }, { headers: NO_STORE });
  } catch (cause) {
    return errorResponse(cause, 'Could not save assistant memory right now.');
  }
}

export async function DELETE(request: Request) {
  try {
    if (!sameRequestOrigin(request)) {
      throw new AIApiError(403, 'FORBIDDEN', 'Open the assistant from this application.');
    }
    const { db, org, profile } = await apiContext(['business_owner']);
    assertExpectedAccount(request, profile);
    const id = new URL(request.url).searchParams.get('id');
    if (!id || !uuidSchema.safeParse(id).success) {
      throw new AIApiError(400, 'INVALID_REQUEST', 'Provide a valid memory entry ID.');
    }
    const deleted = await deleteMerchantMemory(db, org, profile.id, id);
    if (!deleted) {
      throw new AIApiError(404, 'MEMORY_NOT_FOUND', 'Memory entry not found.');
    }
    return Response.json({ deleted: true }, { headers: NO_STORE });
  } catch (cause) {
    return errorResponse(cause, 'Could not delete assistant memory right now.');
  }
}
