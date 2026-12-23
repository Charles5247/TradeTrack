import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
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
  type ChatStreamEvent,
} from '@/lib/ai/harness/types';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const FAST_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const DEEP_GEMINI_MODEL = 'gemini-3.8-flash';
const MAX_CHAT_TURNS_PER_HOUR = 40;
const MAX_IMAGE_BYTES = 2_000_000;
const MAX_PDF_BYTES = 4_000_000;
const MAX_PDF_DATA_URL_LENGTH = 5_600_000;

const chatRequestSchema = z.object({
  conversationId: uuidSchema.optional(),
  message: z.string().trim().min(1).max(10_000),
  inputMode: z.enum(['text', 'voice', 'file']).default('text'),
  activeCanvas: canvasViewSchema.default({ type: 'empty' }),
  openStockDraftSummary: openStockDraftSummarySchema.optional(),
  speedMode: z.enum(['fast', 'deep']).default('fast'),
  marketPriceLookup: z.boolean().optional(),
  liveHaulSegment: z.boolean().optional(),
  pageContext: z.object({
    route: z.string().max(120),
    entityId: uuidSchema.optional(),
  }).strict().optional(),
  attachment: z.object({
    kind: z.enum(['csv', 'xlsx', 'pdf', 'image']),
    text: z.string().max(200_000).optional(),
    imageDataUrl: z.string().max(3_000_000).optional(),
    pdfDataUrl: z.string().max(5_600_000).optional(),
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
): { kind: 'csv' | 'xlsx' | 'pdf' | 'image'; fileName?: string; byteLength: number; scrubbedText?: string } {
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

  if (attachment.kind === 'pdf') {
    const dataUrl = attachment.pdfDataUrl ?? '';
    const match = dataUrl.length <= MAX_PDF_DATA_URL_LENGTH
      ? /^data:application\/pdf;base64,([A-Za-z0-9+/]+={0,2})$/i.exec(dataUrl)
      : null;
    if (!match) {
      throw new AIApiError(400, 'INVALID_REQUEST', 'Choose a PDF document under 4 MB.');
    }
    const bytes = Buffer.from(match[1], 'base64');
    if (
      bytes.length < 1 ||
      bytes.length > MAX_PDF_BYTES ||
      bytes.toString('base64') !== match[1] ||
      bytes.subarray(0, 5).toString('ascii') !== '%PDF-'
    ) {
      throw new AIApiError(400, 'INVALID_REQUEST', 'Choose a PDF document under 4 MB.');
    }
    return {
      kind: 'pdf',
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

function isMissingRpcError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  return err.code === 'PGRST202' || /function .* does not exist|Could not find the function/i.test(err.message ?? '');
}

async function checkChatQuota(
  db: SupabaseClient,
  organizationId: string,
  ownerId: string,
): Promise<{ allowed: boolean; reason?: string }> {
  const { data, error } = await db.rpc('check_ai_usage_quota', {
    p_bucket: 'chat',
    p_hourly_limit: MAX_CHAT_TURNS_PER_HOUR,
  });

  if (error && !isMissingRpcError(error)) {
    throw new AIApiError(503, 'AI_UNAVAILABLE', 'Could not verify assistant usage limits right now.');
  }

  if (!error && data && typeof data === 'object' && 'allowed' in data) {
    const quota = data as { allowed?: boolean; reason?: string | null };
    return {
      allowed: quota.allowed !== false,
      ...(quota.reason ? { reason: quota.reason } : {}),
    };
  }

  const oneHourAgo = new Date(Date.now() - 3_600_000).toISOString();
  const { data: recentRows, count, error: rateErr } = await db
    .from('ai_agent_runs')
    .select('id')
    .eq('organization_id', organizationId)
    .eq('user_id', ownerId)
    .neq('intent', 'transcribe')
    .gte('created_at', oneHourAgo)
    .limit(MAX_CHAT_TURNS_PER_HOUR);

  if (rateErr) {
    throw new AIApiError(503, 'AI_UNAVAILABLE', 'Could not verify assistant usage limits right now.');
  }

  const used = recentRows?.length ?? count ?? 0;
  return { allowed: used < MAX_CHAT_TURNS_PER_HOUR };
}

export async function POST(request: Request) {
  try {
    if (!sameRequestOrigin(request)) {
      throw new AIApiError(403, 'FORBIDDEN', 'Open the assistant from this application.');
    }
    const { db, org, profile } = await apiContext(['business_owner']);
    assertExpectedAccount(request, profile);

    const body = chatRequestSchema.parse(await request.json());

    // Attachment validation BEFORE any DB writes or model calls
    const attachmentInfo = body.attachment ? validateAndMeasureAttachment(body.attachment) : null;

    let conversationId = body.conversationId;

    // Parallelize subscription, conversation ownership, and quota checks
    const [subRes, convRes, quotaRes] = await Promise.all([
      db.rpc('verify_business_subscription'),
      conversationId
        ? db
            .from('ai_conversations')
            .select('id')
            .eq('id', conversationId)
            .eq('organization_id', org)
            .eq('user_id', profile.id)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null }),
      checkChatQuota(db, org, profile.id),
    ]);

    if (subRes.error) {
      throw new AIApiError(503, 'AI_UNAVAILABLE', 'Assistant service is unavailable right now.');
    }
    if (!subRes.data || !hasAIEntitlement(subRes.data)) {
      throw new AIApiError(403, 'AI_ENTITLEMENT_REQUIRED', 'AI requires an active introductory period or Growth plan and above.');
    }

    if (conversationId) {
      if (convRes.error) {
        throw new AIApiError(503, 'AI_UNAVAILABLE', 'Could not verify conversation right now.');
      }
      if (!convRes.data) {
        throw new AIApiError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found.');
      }
    }

    const resolvedModel = body.speedMode === 'deep'
      ? process.env.GEMINI_DEEP_MODEL?.trim() || DEEP_GEMINI_MODEL
      : process.env.GEMINI_FAST_MODEL?.trim() || process.env.GEMINI_MODEL?.trim() || FAST_GEMINI_MODEL;

    if (!quotaRes.allowed) {
      await db.rpc('record_ai_agent_run', {
        p_conversation_id: conversationId ?? null,
        p_provider: process.env.AI_PROVIDER?.trim() === 'gemini' ? 'gemini' : 'mock',
        p_model: resolvedModel,
        p_intent: 'chat',
        p_step_count: 0,
        p_tools_called: [],
        p_latency_ms: 0,
        p_outcome: 'rate_limited',
        p_error_code: 'RATE_LIMITED',
      });
      throw new AIApiError(
        429,
        'RATE_LIMITED',
        quotaRes.reason || 'Hourly assistant limit reached (40 messages/hour). Try again shortly.',
      );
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
    // and track its exact ID so loadWorkingMemory() never duplicates the current user turn.
    const userMessageId = randomUUID();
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
      id: userMessageId,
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
    const modelName = provider.stub ? 'mock' : resolvedModel;
    const providerName: 'gemini' | 'mock' = provider.name === 'gemini' ? 'gemini' : 'mock';

    const harnessAttachment = attachmentInfo && body.attachment
      ? {
          kind: attachmentInfo.kind,
          ...(attachmentInfo.scrubbedText !== undefined ? { text: attachmentInfo.scrubbedText } : {}),
          ...(body.attachment.imageDataUrl ? { imageDataUrl: body.attachment.imageDataUrl } : {}),
          ...(body.attachment.pdfDataUrl ? { pdfDataUrl: body.attachment.pdfDataUrl } : {}),
          ...(attachmentInfo.fileName ? { fileName: attachmentInfo.fileName } : {}),
        }
      : undefined;

    const persistAssistantResult = async (result: Awaited<ReturnType<typeof runAgentTurn>>) => {
      const assistantPayload: Record<string, unknown> = {
        intent: result.intent,
        activeCanvas: result.activeCanvas,
        steps: result.steps,
        speedMode: body.speedMode,
        ...(result.aborted ? { aborted: true } : {}),
        ...(result.createdStockJob
          ? { createdStockJob: { jobId: result.createdStockJob.jobId, rowCount: result.createdStockJob.rows.length } }
          : {}),
        ...(result.draftPatch ? { draftPatch: result.draftPatch } : {}),
        ...(result.inventoryOperation
          ? { inventoryOperationId: result.inventoryOperation.operationId, inventoryOperation: result.inventoryOperation }
          : {}),
        ...(result.marketPrices ? { marketPrices: result.marketPrices } : {}),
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
      const abortController = new AbortController();
      const forwardAbort = () => abortController.abort();
      if (request.signal.aborted) {
        abortController.abort();
      } else {
        request.signal.addEventListener('abort', forwardAbort, { once: true });
      }

      let streamClosed = false;
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const emitLine = (obj: ChatStreamEvent) => {
            if (streamClosed) return;
            try {
              controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
            } catch {
              streamClosed = true;
            }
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
              excludeMessageId: userMessageId,
              speedMode: body.speedMode,
              abortSignal: abortController.signal,
              liveHaulSegment: body.liveHaulSegment,
              marketPriceLookup: body.marketPriceLookup,
              attachment: harnessAttachment,
              assistantMessageId,
              onStep: (step: AgentStepEvent) => {
                emitLine({ type: 'step', step });
              },
              onTextDelta: (text: string) => {
                emitLine({ type: 'delta', text });
              },
              onStagingRows: ev => {
                emitLine({ type: 'staging_rows', ...ev });
              },
            });
            if (result.aborted) {
              if (result.reply.trim()) {
                await persistAssistantResult(result);
              }
              emitLine({ type: 'aborted', partialReply: result.reply, conversationId });
            } else {
              await persistAssistantResult(result);
              emitLine({ type: 'final', data: result });
            }
          } catch (err) {
            const errRes = errorResponse(err, 'Assistant could not finish this message right now.');
            const payload = await errRes.json().catch(() => ({
              code: 'AI_UNAVAILABLE',
              error: 'Assistant could not finish this message right now.',
            }));
            emitLine({ type: 'error', code: payload.code, error: payload.error });
          } finally {
            request.signal.removeEventListener('abort', forwardAbort);
            if (!streamClosed) {
              streamClosed = true;
              try {
                controller.close();
              } catch {
                // Already closed
              }
            }
          }
        },
        cancel() {
          streamClosed = true;
          abortController.abort();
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
      excludeMessageId: userMessageId,
      speedMode: body.speedMode,
      abortSignal: request.signal,
      liveHaulSegment: body.liveHaulSegment,
      marketPriceLookup: body.marketPriceLookup,
      attachment: harnessAttachment,
      assistantMessageId,
    });

    if (!result.aborted || result.reply.trim()) {
      await persistAssistantResult(result);
    }
    return Response.json(result, { headers: NO_STORE });
  } catch (cause) {
    return errorResponse(cause, 'Assistant could not process this message right now.');
  }
}
