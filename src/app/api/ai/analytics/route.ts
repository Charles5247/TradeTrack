import { apiContext } from '@/lib/auth/api-context';
import { assertExpectedAccount } from '@/lib/auth/expected-account';
import { sameRequestOrigin } from '@/lib/auth/same-origin';
import { AIApiError, toAIApiErrorResponse } from '@/lib/ai/api-error';
import { analyticsQuerySchema } from '@/lib/ai/analytics-contract';
import { getBusinessAnalytics } from '@/lib/ai/analytics-engine';
import { hasAIEntitlement } from '@/lib/ai/entitlement';

const NO_STORE_HEADERS = { 'Cache-Control': 'private, no-store' } as const;
const ANALYTICS_UNAVAILABLE_MESSAGE = 'Sales analytics could not be loaded right now. Try again shortly.';

function withNoStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'private, no-store');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function GET(request: Request): Promise<Response> {
  try {
    if (!sameRequestOrigin(request)) {
      throw new AIApiError(403, 'FORBIDDEN', 'Open the assistant from this application.');
    }

    const { db, profile, org } = await apiContext(['business_owner']);
    assertExpectedAccount(request, profile);

    const { data: entitlement, error: subError } = await db.rpc('verify_business_subscription');
    if (subError) {
      throw new AIApiError(503, 'AI_UNAVAILABLE', ANALYTICS_UNAVAILABLE_MESSAGE);
    }
    if (!entitlement || !hasAIEntitlement(entitlement)) {
      throw new AIApiError(
        403,
        'AI_ENTITLEMENT_REQUIRED',
        'AI requires an active introductory period or Growth plan and above.',
      );
    }

    const url = new URL(request.url);
    const rawParams: Record<string, string> = {};
    for (const [key, value] of url.searchParams.entries()) {
      rawParams[key] = value;
    }
    const parsed = analyticsQuerySchema.safeParse(rawParams);
    if (!parsed.success) {
      throw new AIApiError(400, 'INVALID_REQUEST', 'Check the selected date range and warehouse filter.');
    }

    const analytics = await getBusinessAnalytics(db, org, parsed.data);
    return Response.json(analytics, { status: 200, headers: NO_STORE_HEADERS });
  } catch (cause) {
    return withNoStore(toAIApiErrorResponse(cause, ANALYTICS_UNAVAILABLE_MESSAGE));
  }
}
