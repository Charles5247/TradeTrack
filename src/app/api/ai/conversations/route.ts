import { z } from 'zod';
import { apiContext } from '@/lib/auth/api-context';
import { assertExpectedAccount } from '@/lib/auth/expected-account';
import { sameRequestOrigin } from '@/lib/auth/same-origin';
import { AIApiError, toAIApiErrorResponse } from '@/lib/ai/api-error';
import { hasAIEntitlement } from '@/lib/ai/entitlement';
import { canvasViewSchema, type CanvasViewState, type ConversationSummary } from '@/lib/ai/harness/types';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

const listQuerySchema = z.object({
  archived: z.enum(['true', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().datetime({ offset: true }).optional(),
}).strict();

const createConversationSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  activeCanvas: canvasViewSchema.optional(),
}).strict();

function mapConversationRow(row: {
  id: string;
  title: string;
  active_canvas: unknown;
  summary: string | null;
  archived_at: string | null;
  last_message_at: string;
  created_at: string;
  updated_at: string;
}): ConversationSummary {
  const parsedCanvas = canvasViewSchema.safeParse(row.active_canvas);
  const activeCanvas: CanvasViewState = parsedCanvas.success ? parsedCanvas.data : { type: 'empty' };
  return {
    id: row.id,
    title: row.title,
    activeCanvas,
    summary: row.summary,
    archivedAt: row.archived_at,
    lastMessageAt: row.last_message_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function errorResponse(cause: unknown, unavailableMessage: string) {
  const res = toAIApiErrorResponse(cause, unavailableMessage);
  res.headers.set('Cache-Control', 'private, no-store');
  return res;
}

export async function GET(request: Request) {
  try {
    if (!sameRequestOrigin(request)) {
      throw new AIApiError(403, 'FORBIDDEN', 'Open the assistant from this application.');
    }
    const { db, org, profile } = await apiContext(['business_owner']);
    assertExpectedAccount(request, profile);

    const url = new URL(request.url);
    const query = listQuerySchema.parse({
      archived: url.searchParams.get('archived') ?? undefined,
      limit: url.searchParams.get('limit') ?? undefined,
      cursor: url.searchParams.get('cursor') ?? undefined,
    });

    let q = db
      .from('ai_conversations')
      .select('id,title,active_canvas,summary,archived_at,last_message_at,created_at,updated_at')
      .eq('organization_id', org)
      .eq('user_id', profile.id)
      .order('last_message_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(query.limit + 1);

    if (query.archived === 'true') {
      q = q.not('archived_at', 'is', null);
    } else {
      q = q.is('archived_at', null);
    }

    if (query.cursor) {
      q = q.lt('last_message_at', query.cursor);
    }

    const { data, error } = await q;
    if (error) {
      throw new AIApiError(503, 'AI_UNAVAILABLE', 'Could not load assistant conversations right now.');
    }

    const rows = data ?? [];
    const hasMore = rows.length > query.limit;
    const sliced = hasMore ? rows.slice(0, query.limit) : rows;
    const conversations = sliced.map(mapConversationRow);
    const nextCursor = hasMore && conversations.length > 0
      ? conversations[conversations.length - 1].lastMessageAt
      : null;

    return Response.json({ conversations, nextCursor }, { headers: NO_STORE });
  } catch (cause) {
    return errorResponse(cause, 'Could not load assistant conversations right now.');
  }
}

export async function POST(request: Request) {
  try {
    if (!sameRequestOrigin(request)) {
      throw new AIApiError(403, 'FORBIDDEN', 'Open the assistant from this application.');
    }
    const { db, org, profile } = await apiContext(['business_owner']);
    assertExpectedAccount(request, profile);

    const { data: sub, error: subErr } = await db.rpc('verify_business_subscription');
    if (subErr) {
      throw new AIApiError(503, 'AI_UNAVAILABLE', 'Assistant service is unavailable right now.');
    }
    if (!sub || !hasAIEntitlement(sub)) {
      throw new AIApiError(403, 'AI_ENTITLEMENT_REQUIRED', 'AI requires an active introductory period or Growth plan and above.');
    }

    const body = createConversationSchema.parse(await request.json().catch(() => ({})));

    const { data, error } = await db
      .from('ai_conversations')
      .insert({
        organization_id: org,
        user_id: profile.id,
        title: body.title ?? 'New conversation',
        active_canvas: body.activeCanvas ?? { type: 'empty' },
      })
      .select('id,title,active_canvas,summary,archived_at,last_message_at,created_at,updated_at')
      .single();

    if (error || !data) {
      throw new AIApiError(503, 'AI_UNAVAILABLE', 'Could not create conversation right now.');
    }

    return Response.json({ conversation: mapConversationRow(data) }, { status: 201, headers: NO_STORE });
  } catch (cause) {
    return errorResponse(cause, 'Could not create conversation right now.');
  }
}
