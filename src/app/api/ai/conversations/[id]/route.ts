import { z } from 'zod';
import { apiContext } from '@/lib/auth/api-context';
import { assertExpectedAccount } from '@/lib/auth/expected-account';
import { sameRequestOrigin } from '@/lib/auth/same-origin';
import { AIApiError, toAIApiErrorResponse } from '@/lib/ai/api-error';
import { hasAIEntitlement } from '@/lib/ai/entitlement';
import { uuidSchema } from '@/lib/ai/inventory-update-contract';
import type { Database } from '@/lib/supabase/types';
import {
  canvasViewSchema,
  type CanvasViewState,
  type ConversationMessage,
  type ConversationSummary,
} from '@/lib/ai/harness/types';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

const patchConversationSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  archived: z.boolean().optional(),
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

function mapMessageRow(row: {
  id: string;
  conversation_id: string;
  role: 'user' | 'assistant' | 'system';
  input_mode: 'text' | 'voice' | 'file';
  content: string;
  structured_payload: Record<string, unknown>;
  created_at: string;
}): ConversationMessage {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    role: row.role,
    inputMode: row.input_mode,
    content: row.content,
    structuredPayload: (row.structured_payload ?? {}) as ConversationMessage['structuredPayload'],
    createdAt: row.created_at,
  };
}

function errorResponse(cause: unknown, unavailableMessage: string) {
  const res = toAIApiErrorResponse(cause, unavailableMessage);
  res.headers.set('Cache-Control', 'private, no-store');
  return res;
}

async function requireConversationId(params: Promise<{ id: string }>) {
  const { id } = await params;
  if (!uuidSchema.safeParse(id).success) {
    throw new AIApiError(400, 'INVALID_REQUEST', 'Invalid conversation ID.');
  }
  return id;
}

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    if (!sameRequestOrigin(request)) {
      throw new AIApiError(403, 'FORBIDDEN', 'Open the assistant from this application.');
    }
    const id = await requireConversationId(context.params);
    const { db, org, profile } = await apiContext(['business_owner']);
    assertExpectedAccount(request, profile);

    const { data: conv, error: convErr } = await db
      .from('ai_conversations')
      .select('id,title,active_canvas,summary,archived_at,last_message_at,created_at,updated_at')
      .eq('id', id)
      .eq('organization_id', org)
      .eq('user_id', profile.id)
      .maybeSingle();

    if (convErr) {
      throw new AIApiError(503, 'AI_UNAVAILABLE', 'Could not load conversation right now.');
    }
    if (!conv) {
      throw new AIApiError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found.');
    }

    const { data: msgs, error: msgErr } = await db
      .from('ai_messages')
      .select('id,conversation_id,role,input_mode,content,structured_payload,created_at')
      .eq('conversation_id', id)
      .eq('organization_id', org)
      .eq('user_id', profile.id)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(200);

    if (msgErr) {
      throw new AIApiError(503, 'AI_UNAVAILABLE', 'Could not load conversation messages right now.');
    }

    return Response.json(
      {
        conversation: mapConversationRow(conv),
        messages: (msgs ?? []).map(mapMessageRow),
      },
      { headers: NO_STORE },
    );
  } catch (cause) {
    return errorResponse(cause, 'Could not load conversation right now.');
  }
}

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    if (!sameRequestOrigin(request)) {
      throw new AIApiError(403, 'FORBIDDEN', 'Open the assistant from this application.');
    }
    const id = await requireConversationId(context.params);
    const { db, org, profile } = await apiContext(['business_owner']);
    assertExpectedAccount(request, profile);

    const { data: sub, error: subErr } = await db.rpc('verify_business_subscription');
    if (subErr) {
      throw new AIApiError(503, 'AI_UNAVAILABLE', 'Assistant service is unavailable right now.');
    }
    if (!sub || !hasAIEntitlement(sub)) {
      throw new AIApiError(403, 'AI_ENTITLEMENT_REQUIRED', 'AI requires an active introductory period or Growth plan and above.');
    }

    const body = patchConversationSchema.parse(await request.json());
    const updateFields: Database['public']['Tables']['ai_conversations']['Update'] = {
      updated_at: new Date().toISOString(),
    };
    if (body.title !== undefined) updateFields.title = body.title;
    if (body.activeCanvas !== undefined) updateFields.active_canvas = body.activeCanvas as Record<string, unknown>;
    if (body.archived !== undefined) {
      updateFields.archived_at = body.archived ? new Date().toISOString() : null;
    }

    const { data, error } = await db
      .from('ai_conversations')
      .update(updateFields)
      .eq('id', id)
      .eq('organization_id', org)
      .eq('user_id', profile.id)
      .select('id,title,active_canvas,summary,archived_at,last_message_at,created_at,updated_at')
      .maybeSingle();

    if (error) {
      throw new AIApiError(503, 'AI_UNAVAILABLE', 'Could not update conversation right now.');
    }
    if (!data) {
      throw new AIApiError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found.');
    }

    return Response.json({ conversation: mapConversationRow(data) }, { headers: NO_STORE });
  } catch (cause) {
    return errorResponse(cause, 'Could not update conversation right now.');
  }
}

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    if (!sameRequestOrigin(request)) {
      throw new AIApiError(403, 'FORBIDDEN', 'Open the assistant from this application.');
    }
    const id = await requireConversationId(context.params);
    const { db, org, profile } = await apiContext(['business_owner']);
    assertExpectedAccount(request, profile);

    const { data: sub, error: subErr } = await db.rpc('verify_business_subscription');
    if (subErr) {
      throw new AIApiError(503, 'AI_UNAVAILABLE', 'Assistant service is unavailable right now.');
    }
    if (!sub || !hasAIEntitlement(sub)) {
      throw new AIApiError(403, 'AI_ENTITLEMENT_REQUIRED', 'AI requires an active introductory period or Growth plan and above.');
    }

    const { data, error } = await db
      .from('ai_conversations')
      .delete()
      .eq('id', id)
      .eq('organization_id', org)
      .eq('user_id', profile.id)
      .select('id');

    if (error) {
      throw new AIApiError(503, 'AI_UNAVAILABLE', 'Could not delete conversation right now.');
    }
    if (!data?.length) {
      throw new AIApiError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found.');
    }

    return Response.json({ deleted: true }, { headers: NO_STORE });
  } catch (cause) {
    return errorResponse(cause, 'Could not delete conversation right now.');
  }
}
