import type { SupabaseClient } from '@supabase/supabase-js';
import { apiContext } from '@/lib/auth/api-context';
import { assertExpectedAccount } from '@/lib/auth/expected-account';
import { sameRequestOrigin } from '@/lib/auth/same-origin';
import { AIApiError, toAIApiErrorResponse } from '@/lib/ai/api-error';
import { hasAIEntitlement } from '@/lib/ai/entitlement';
import {
  marketPriceBatchRequestSchema,
  marketPriceBatchResponseSchema,
} from '@/lib/ai/market-price-contract';
import { searchMarketPricesBatch } from '@/lib/ai/market-price-search';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const MAX_MARKET_PRICE_CHECKS_PER_HOUR = 30;
const UNAVAILABLE_MESSAGE = 'Market price lookup is temporarily unavailable. Use a quick markup preset or enter your price manually.';

function isMissingRpcError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  return err.code === 'PGRST202' || /function .* does not exist|Could not find the function/i.test(err.message ?? '');
}

async function checkMarketPriceQuota(
  db: SupabaseClient,
  organizationId: string,
  ownerId: string,
): Promise<void> {
  const { data, error } = await db.rpc('check_ai_usage_quota', {
    p_bucket: 'market_price',
    p_hourly_limit: MAX_MARKET_PRICE_CHECKS_PER_HOUR,
  });

  if (error && !isMissingRpcError(error)) {
    throw new AIApiError(503, 'AI_UNAVAILABLE', UNAVAILABLE_MESSAGE);
  }

  if (!error && data && typeof data === 'object' && 'allowed' in data) {
    const quota = data as { allowed?: boolean; reason?: string | null };
    if (quota.allowed === false) {
      throw new AIApiError(
        429,
        'RATE_LIMITED',
        quota.reason || 'Hourly market price limit reached. Try again shortly.',
      );
    }
    return;
  }

  // Graceful fallback when check_ai_usage_quota RPC is not yet deployed or mocked
  const oneHourAgo = new Date(Date.now() - 3_600_000).toISOString();
  const { data: recentRows, count, error: fallbackErr } = await db
    .from('ai_agent_runs')
    .select('id')
    .eq('organization_id', organizationId)
    .eq('user_id', ownerId)
    .eq('intent', 'market_price')
    .gte('created_at', oneHourAgo)
    .limit(MAX_MARKET_PRICE_CHECKS_PER_HOUR);

  if (fallbackErr) {
    throw new AIApiError(503, 'AI_UNAVAILABLE', UNAVAILABLE_MESSAGE);
  }

  const used = recentRows?.length ?? count ?? 0;
  if (used >= MAX_MARKET_PRICE_CHECKS_PER_HOUR) {
    throw new AIApiError(429, 'RATE_LIMITED', 'Hourly market price limit reached (30/hour). Try again shortly.');
  }
}

export async function POST(request: Request): Promise<Response> {
  const startedAt = Date.now();
  try {
    if (!sameRequestOrigin(request)) {
      throw new AIApiError(403, 'FORBIDDEN', 'Open market price lookup from this application.');
    }

    const { db, org, profile } = await apiContext(['business_owner']);
    assertExpectedAccount(request, profile);

    const body = marketPriceBatchRequestSchema.parse(await request.json());

    const [subRes] = await Promise.all([
      db.rpc('verify_business_subscription'),
      checkMarketPriceQuota(db, org, profile.id),
    ]);

    if (subRes.error) {
      throw new AIApiError(503, 'AI_UNAVAILABLE', UNAVAILABLE_MESSAGE);
    }
    if (!subRes.data || !hasAIEntitlement(subRes.data)) {
      throw new AIApiError(
        403,
        'AI_ENTITLEMENT_REQUIRED',
        'AI requires an active introductory period or Growth plan and above.',
      );
    }

    const results = await searchMarketPricesBatch({
      db,
      organizationId: org,
      area: body.area,
      items: body.items,
      abortSignal: request.signal,
    });

    const payload = marketPriceBatchResponseSchema.parse({
      area: body.area,
      results,
    });

    try {
      await db.rpc('record_ai_agent_run', {
        p_conversation_id: null,
        p_provider: process.env.AI_PROVIDER?.trim() === 'gemini' ? 'gemini' : 'mock',
        p_model: process.env.GEMINI_FAST_MODEL?.trim() || 'gemini-3.5-flash-lite',
        p_intent: 'market_price',
        p_step_count: 1,
        p_tools_called: ['search_market_price'],
        p_input_tokens: 0,
        p_output_tokens: 0,
        p_thought_tokens: 0,
        p_estimated_cost_usd: 0,
        p_latency_ms: Math.max(0, Date.now() - startedAt),
        p_outcome: 'completed',
        p_error_code: null,
      });
    } catch {
      // Telemetry failure must not mask market price results
    }

    return Response.json(payload, { status: 200, headers: NO_STORE });
  } catch (cause) {
    const res = toAIApiErrorResponse(cause, UNAVAILABLE_MESSAGE);
    res.headers.set('Cache-Control', 'private, no-store');
    return res;
  }
}
