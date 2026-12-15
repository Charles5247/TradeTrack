import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { apiContext } from '@/lib/auth/api-context';
import { assertExpectedAccount } from '@/lib/auth/expected-account';
import { sameRequestOrigin } from '@/lib/auth/same-origin';
import { AIApiError, toAIApiErrorResponse } from '@/lib/ai/api-error';
import { hasAIEntitlement } from '@/lib/ai/entitlement';
import { uuidSchema } from '@/lib/ai/inventory-update-contract';
import { scrubStockIntakePii } from '@/lib/ai/pii-scrub';
import { getAIProvider } from '@/lib/ai/provider';
import { runAgentTurn } from '@/lib/ai/harness/runner';
import {
  canvasViewSchema,
  openStockDraftSummarySchema,
  type AgentStepEvent,
} from '@/lib/ai/harness/types';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const MAX_CHAT_TURNS_PER_HOUR = 40;
const MAX_IMAGE_BYTES = 2_000_000;

const chatRequestSchema = z.object({
  conversationId: uuidSchema.optional(),
  message: z.string().trim().min(1).max(10_000),
  inputMode: z.enum(['text', 'voice', 'file']).default('text'),
  activeCanvas: canvasViewSchema.default({ type: 'empty' }),
  openStockDraftSummary: openStockDraftSummarySchema.optional(),
  pageContext: z.object({
    route: z.string().max(120),
    entityId: uuidSchema.optional(),
  }).strict().optional(),
  attachment: z.object({
    kind: z.enum(['csv', 'xlsx', 'image']),
    text: z.string().max(200_000).optional(),
    imageDataUrl: z.string().max(3_000_000).optional(),
    fileName: z.string().max(255).optional(),
  }).strict().optional(),
}).strict();

function hasValidImageMagicBytes(bytes: Buffer, mime: string): boolean {
  if (mime === 'image/jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mime === 'image/png') {
    return (
      bytes.length >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  if (mime === 'image/webp') {
    return (
      bytes.length >= 12 &&
      bytes.toString('ascii', 0, 4) === 'RIFF' &&
      bytes.toString('ascii', 8, 12) === 'WEBP'
    );
  }
  return false;
}

function validateAndMeasureAttachment(
  attachment: NonNullable<z.infer<typeof chatRequestSchema>['attachment']>,
): { kind: 'csv' | 'xlsx' | 'image'; fileName?: string; byteLength: number; scrubbedText?: string } {
  if (attachment.kind === 'image') {
    const dataUrl = attachment.imageDataUrl ?? '';
    const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
    if (!match) {
      throw new AIApiError(400, 'INVALID_REQUEST', 'Choose a JPEG, PNG or WebP photo under 2 MB.');
    }
    const bytes = Buffer.from(match[2], 'base64');
    if (
      bytes.length < 1 ||
      bytes.length > MAX_IMAGE_BYTES ||
      bytes.toString('base64') !== match[2] ||
      !hasValidImageMagicBytes(bytes, match[1])
    ) {
      throw new AIApiError(400, 'INVALID_REQUEST', 'Choose a JPEG, PNG or WebP photo under 2 MB.');
    }
    return {
      kind: 'image',
      ...(attachment.fileName ? { fileName: attachment.fileName } : {}),
      byteLength: bytes.length,
    };
  }

  const scrubbedText = scrubStockIntakePii(attachment.text ?? '');
  if (!scrubbedText.trim()) {
    throw new AIApiError(400, 'INVALID_REQUEST', 'Provide non-empty spreadsheet content.');
  }
  return {
    kind: attachment.kind,
    ...(attachment.fileName ? { fileName: attachment.fileName } : {}),
    byteLength: Buffer.byteLength(scrubbedText, 'utf8'),
    scrubbedText,
  };
}

function deriveTitle(message: string): string {
  const clean = message.replace(/\s+/g, ' ').trim();
  if (!clean) return 'New conversation';
  return clean.length > 72 ? `${clean.slice(0, 69)}...` : clean;
}

function errorResponse(cause: unknown, unavailableMessage: string) {
  const res = toAIApiErrorResponse(cause, unavailableMessage);
  res.headers.set('Cache-Control', 'private, no-store');
  return res;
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

    const body = chatRequestSchema.parse(await request.json());

    // Attachment validation BEFORE any DB writes or model calls
    const attachmentInfo = body.attachment ? validateAndMeasureAttachment(body.attachment) : null;

    // Conversation ownership verification BEFORE any DB writes or model calls
    let conversationId = body.conversationId;
    if (conversationId) {
      const { data: ownedConv, error: convErr } = await db
        .from('ai_conversations')
        .select('id')
        .eq('id', conversationId)
        .eq('organization_id', org)
        .eq('user_id', profile.id)
        .maybeSingle();

      if (convErr) {
        throw new AIApiError(503, 'AI_UNAVAILABLE', 'Could not verify conversation right now.');
      }
      if (!ownedConv) {
        throw new AIApiError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found.');
      }
    }

    // Hourly agent turn rate limit (40/hr per org+owner, excluding transcribe runs)
    const oneHourAgo = new Date(Date.now() - 3_600_000).toISOString();
    const { count: recentRuns, error: rateErr } = await db
      .from('ai_agent_runs')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', org)
      .eq('user_id', profile.id)
      .neq('intent', 'transcribe')
      .gte('created_at', oneHourAgo);

    if (rateErr) {
      throw new AIApiError(503, 'AI_UNAVAILABLE', 'Could not verify assistant usage limits right now.');
    }
    if ((recentRuns ?? 0) >= MAX_CHAT_TURNS_PER_HOUR) {
      await db.rpc('record_ai_agent_run', {
        p_conversation_id: conversationId ?? null,
        p_provider: process.env.AI_PROVIDER?.trim() === 'gemini' ? 'gemini' : 'mock',
        p_model: process.env.GEMINI_MODEL?.trim() || 'mock',
        p_intent: 'chat',
        p_step_count: 0,
        p_tools_called: [],
        p_latency_ms: 0,
        p_outcome: 'rate_limited',
        p_error_code: 'RATE_LIMITED',
      });
      throw new AIApiError(429, 'RATE_LIMITED', 'Hourly assistant limit reached (40 messages/hour). Try again shortly.');
    }

    let provider;
    try {
      provider = getAIProvider();
    } catch {
      throw new AIApiError(503, 'AI_UNAVAILABLE', 'Assistant provider is unavailable right now.');
    }

    const scrubbedMessage = scrubStockIntakePii(body.message);
    if (!conversationId) {
      const { data: createdConv, error: createErr } = await db
        .from('ai_conversations')
        .insert({
          organization_id: org,
          user_id: profile.id,
          title: deriveTitle(scrubbedMessage),
          active_canvas: body.activeCanvas,
        })
        .select('id')
        .single();

      if (createErr || !createdConv) {
        throw new AIApiError(503, 'AI_UNAVAILABLE', 'Could not start conversation right now.');
      }
      conversationId = createdConv.id;
    }

    // Persist user message with ZERO raw media (only attachment metadata)
    const userPayload: Record<string, unknown> = attachmentInfo
      ? {
          attachmentMeta: {
            kind: attachmentInfo.kind,
            ...(attachmentInfo.fileName ? { fileName: attachmentInfo.fileName } : {}),
            byteLength: attachmentInfo.byteLength,
          },
        }
      : {};

    const { error: userMsgErr } = await db.from('ai_messages').insert({
      conversation_id: conversationId,
      organization_id: org,
      user_id: profile.id,
      role: 'user',
      input_mode: body.inputMode,
      content: scrubbedMessage,
      structured_payload: userPayload,
    });
    if (userMsgErr) {
      throw new AIApiError(503, 'AI_UNAVAILABLE', 'Could not save your message right now.');
    }

    const assistantMessageId = randomUUID();
    const modelName = provider.stub ? 'mock' : process.env.GEMINI_MODEL?.trim() || 'gemini-3.8-flash';
    const providerName: 'gemini' | 'mock' = provider.name === 'gemini' ? 'gemini' : 'mock';

    const harnessAttachment = attachmentInfo && body.attachment
      ? {
          kind: attachmentInfo.kind,
          ...(attachmentInfo.scrubbedText !== undefined ? { text: attachmentInfo.scrubbedText } : {}),
          ...(body.attachment.imageDataUrl ? { imageDataUrl: body.attachment.imageDataUrl } : {}),
          ...(attachmentInfo.fileName ? { fileName: attachmentInfo.fileName } : {}),
        }
      : undefined;

    const persistAssistantResult = async (result: Awaited<ReturnType<typeof runAgentTurn>>) => {
      const assistantPayload: Record<string, unknown> = {
        intent: result.intent,
        activeCanvas: result.activeCanvas,
        steps: result.steps,
        ...(result.createdStockJob
          ? { createdStockJob: { jobId: result.createdStockJob.jobId, rowCount: result.createdStockJob.rows.length } }
          : {}),
        ...(result.draftPatch ? { draftPatch: result.draftPatch } : {}),
        ...(result.inventoryOperation
          ? { inventoryOperationId: result.inventoryOperation.operationId, inventoryOperation: result.inventoryOperation }
          : {}),
      };

      const nowIso = new Date().toISOString();
      await Promise.all([
        db.from('ai_messages').insert({
          id: result.assistantMessageId,
          conversation_id: conversationId,
          organization_id: org,
          user_id: profile.id,
          role: 'assistant',
          input_mode: 'text',
          content: result.reply,
          structured_payload: assistantPayload,
        }),
        db
          .from('ai_conversations')
          .update({
            active_canvas: result.activeCanvas,
            last_message_at: nowIso,
            updated_at: nowIso,
          })
          .eq('id', conversationId)
          .eq('organization_id', org)
          .eq('user_id', profile.id),
      ]);
    };

    const wantsNdjson = (request.headers.get('accept') ?? '').toLowerCase().includes('application/x-ndjson');

    if (wantsNdjson) {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const emitLine = (obj: unknown) => {
            controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
          };
          try {
            const result = await runAgentTurn({
              ctx: {
                db,
                organizationId: org,
                ownerId: profile.id,
                conversationId: conversationId!,
                providerName,
                model: modelName,
              },
              provider,
              userMessage: scrubbedMessage,
              inputMode: body.inputMode,
              activeCanvas: body.activeCanvas,
              openStockDraft: body.openStockDraftSummary,
              pageContext: body.pageContext,
              attachment: harnessAttachment,
              assistantMessageId,
              onStep: (step: AgentStepEvent) => {
                emitLine({ type: 'step', step });
              },
            });
            await persistAssistantResult(result);
            emitLine({ type: 'final', data: result });
          } catch (err) {
            const errRes = errorResponse(err, 'Assistant could not finish this message right now.');
            const payload = await errRes.json().catch(() => ({
              code: 'AI_UNAVAILABLE',
              error: 'Assistant could not finish this message right now.',
            }));
            emitLine({ type: 'error', code: payload.code, error: payload.error });
          } finally {
            controller.close();
          }
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Cache-Control': 'private, no-store',
        },
      });
    }

    const result = await runAgentTurn({
      ctx: {
        db,
        organizationId: org,
        ownerId: profile.id,
        conversationId,
        providerName,
        model: modelName,
      },
      provider,
      userMessage: scrubbedMessage,
      inputMode: body.inputMode,
      activeCanvas: body.activeCanvas,
      openStockDraft: body.openStockDraftSummary,
      pageContext: body.pageContext,
      attachment: harnessAttachment,
      assistantMessageId,
    });

    await persistAssistantResult(result);
    return Response.json(result, { headers: NO_STORE });
  } catch (cause) {
    return errorResponse(cause, 'Assistant could not process this message right now.');
  }
}
