import type { SupabaseClient } from '@supabase/supabase-js';
import { apiContext } from '@/lib/auth/api-context';
import { assertExpectedAccount } from '@/lib/auth/expected-account';
import { sameRequestOrigin } from '@/lib/auth/same-origin';
import { AIApiError, toAIApiErrorResponse } from '@/lib/ai/api-error';
import { hasAIEntitlement } from '@/lib/ai/entitlement';
import { GeminiRequestError } from '@/lib/ai/gemini-error';
import { estimateGeminiCostUsd } from '@/lib/ai/harness/telemetry';
import { scrubStockIntakePii } from '@/lib/ai/pii-scrub';
import { getAIProvider } from '@/lib/ai/provider';
import {
  INVALID_AUDIO_MESSAGE,
  MAX_AUDIO_BYTES,
  audioLanguageHintSchema,
  parseAudioDataUrl,
  transcribeJsonRequestSchema,
  transcribeResponseSchema,
  validateAudioBytes,
  type AudioLanguageHint,
} from '@/lib/ai/transcribe-contract';
import type { GeminiTokenUsage } from '@/lib/ai/types';

const NO_STORE_HEADERS = { 'Cache-Control': 'private, no-store' } as const;
const TRANSCRIBE_GEMINI_MODEL = 'gemini-3.5-transcribe';
const MAX_TRANSCRIBE_RUNS_PER_HOUR = 30;
const TRANSCRIBE_UNAVAILABLE_MESSAGE = 'Voice transcription is temporarily unavailable. Try again or type your message.';

function withNoStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'private, no-store');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function isMissingRpcError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  return err.code === 'PGRST202' || /function .* does not exist|Could not find the function/i.test(err.message ?? '');
}

async function checkTranscribeQuota(
  db: SupabaseClient,
  organizationId: string,
  ownerId: string,
): Promise<void> {
  const { data, error } = await db.rpc('check_ai_usage_quota', {
    p_bucket: 'transcribe',
    p_hourly_limit: MAX_TRANSCRIBE_RUNS_PER_HOUR,
  });

  if (error && !isMissingRpcError(error)) {
    throw new AIApiError(503, 'AI_UNAVAILABLE', TRANSCRIBE_UNAVAILABLE_MESSAGE);
  }

  if (!error && data && typeof data === 'object' && 'allowed' in data) {
    const quota = data as { allowed?: boolean; reason?: string | null };
    if (quota.allowed === false) {
      throw new AIApiError(
        429,
        'RATE_LIMITED',
        quota.reason || 'Voice transcription limit reached (30 per hour). Please wait or type your message.',
      );
    }
    return;
  }

  const oneHourAgo = new Date(Date.now() - 3_600_000).toISOString();
  const gtChain = db
    .from('ai_agent_runs')
    .select('id')
    .eq('organization_id', organizationId)
    .eq('user_id', ownerId)
    .eq('intent', 'transcribe')
    .gt('created_at', oneHourAgo);

  const { data: recentRows, count, error: countError } =
    typeof (gtChain as unknown as { limit?: unknown }).limit === 'function'
      ? await gtChain.limit(MAX_TRANSCRIBE_RUNS_PER_HOUR)
      : await gtChain;

  if (countError) {
    throw new AIApiError(503, 'AI_UNAVAILABLE', TRANSCRIBE_UNAVAILABLE_MESSAGE);
  }

  const used = recentRows?.length ?? count ?? 0;
  if (used >= MAX_TRANSCRIBE_RUNS_PER_HOUR) {
    throw new AIApiError(
      429,
      'RATE_LIMITED',
      'Voice transcription limit reached (30 per hour). Please wait or type your message.',
    );
  }
}

async function extractAudioInput(request: Request): Promise<{
  bytes: Uint8Array;
  mimeType: ReturnType<typeof validateAudioBytes> extends infer R
    ? R extends { ok: true; mimeType: infer M }
      ? M
      : never
    : never;
  languageHint: AudioLanguageHint;
}> {
  const contentType = request.headers.get('content-type')?.toLowerCase() ?? '';

  if (contentType.includes('multipart/form-data')) {
    const formData = await request.formData();
    const audioField = formData.get('audio');
    if (!(audioField instanceof Blob)) {
      throw new AIApiError(400, 'INVALID_AUDIO', INVALID_AUDIO_MESSAGE);
    }
    if (audioField.size < 1 || audioField.size > MAX_AUDIO_BYTES) {
      throw new AIApiError(400, 'INVALID_AUDIO', INVALID_AUDIO_MESSAGE);
    }
    const rawHint = formData.get('languageHint');
    const hintParsed = audioLanguageHintSchema.safeParse(
      typeof rawHint === 'string' && rawHint.trim() ? rawHint.trim() : undefined,
    );
    if (!hintParsed.success) {
      throw new AIApiError(400, 'INVALID_REQUEST', 'Choose a supported language hint.');
    }
    const bytes = new Uint8Array(await audioField.arrayBuffer());
    const validated = validateAudioBytes(bytes, audioField.type);
    if (!validated.ok) {
      throw new AIApiError(400, validated.code, validated.error);
    }
    return {
      bytes: validated.bytes,
      mimeType: validated.mimeType,
      languageHint: hintParsed.data,
    };
  }

  const rawBody: unknown = await request.json();
  const parsedBody = transcribeJsonRequestSchema.parse(rawBody);
  const validated = parseAudioDataUrl(parsedBody.audioDataUrl);
  if (!validated.ok) {
    throw new AIApiError(400, validated.code, validated.error);
  }
  return {
    bytes: validated.bytes,
    mimeType: validated.mimeType,
    languageHint: parsedBody.languageHint ?? 'auto',
  };
}

function resolveProviderModel(provider: ReturnType<typeof getAIProvider>): string {
  const withModel = provider as { model?: unknown };
  if (typeof withModel.model === 'string' && withModel.model.trim()) {
    return withModel.model.trim().slice(0, 80);
  }
  if (provider.name === 'gemini') {
    return (process.env.GEMINI_TRANSCRIBE_MODEL?.trim() || TRANSCRIBE_GEMINI_MODEL).slice(0, 80);
  }
  return 'mock';
}

export async function POST(request: Request): Promise<Response> {
  const startedAt = Date.now();
  try {
    if (!sameRequestOrigin(request)) {
      throw new AIApiError(403, 'FORBIDDEN', 'Open the assistant from this application.');
    }

    const { db, profile, org } = await apiContext(['business_owner']);
    assertExpectedAccount(request, profile);

    const { data: entitlement, error: subError } = await db.rpc('verify_business_subscription');
    if (subError) {
      throw new AIApiError(503, 'AI_UNAVAILABLE', TRANSCRIBE_UNAVAILABLE_MESSAGE);
    }
    if (!entitlement || !hasAIEntitlement(entitlement)) {
      throw new AIApiError(
        403,
        'AI_ENTITLEMENT_REQUIRED',
        'AI requires an active introductory period or Growth plan and above.',
      );
    }

    const audioInput = await extractAudioInput(request);

    await checkTranscribeQuota(db, org, profile.id);

    let provider: ReturnType<typeof getAIProvider>;
    try {
      provider = getAIProvider();
    } catch {
      throw new AIApiError(503, 'AI_UNAVAILABLE', 'Assistant provider unavailable.');
    }

    if (typeof provider.transcribeAudio !== 'function') {
      throw new AIApiError(503, 'AI_UNAVAILABLE', 'Voice transcription requires a configured assistant provider.');
    }

    const providerName: 'gemini' | 'mock' = provider.name === 'gemini' ? 'gemini' : 'mock';
    let modelName = resolveProviderModel(provider);
    let usage: GeminiTokenUsage = { inputTokens: 0, outputTokens: 0, thoughtTokens: 0 };

    let outcome: 'completed' | 'timeout' | 'failed' = 'failed';
    let errorCode: string | null = null;

    try {
      const result = await provider.transcribeAudio({
        bytes: audioInput.bytes,
        mimeType: audioInput.mimeType,
        languageHint: audioInput.languageHint,
      });

      if (result.usage) {
        usage = result.usage;
      }
      if (typeof result.model === 'string' && result.model.trim()) {
        modelName = result.model.trim().slice(0, 80);
      }

      const transcript = scrubStockIntakePii(result.transcript).trim();
      const durationMs = Math.max(0, Date.now() - startedAt);
      const payload = transcribeResponseSchema.parse({
        transcript,
        detectedLanguage: result.detectedLanguage,
        durationMs,
        empty: transcript.length === 0,
      });

      outcome = 'completed';
      return Response.json(payload, { status: 200, headers: NO_STORE_HEADERS });
    } catch (err) {
      if (err instanceof GeminiRequestError) {
        outcome = err.code === 'timeout' ? 'timeout' : 'failed';
        errorCode = err.code.toUpperCase();
      } else {
        outcome = 'failed';
        errorCode = err instanceof AIApiError ? err.code : 'TRANSCRIBE_FAILED';
      }
      throw err;
    } finally {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const estimatedCostUsd = estimateGeminiCostUsd(usage, modelName);
      try {
        await db.rpc('record_ai_agent_run', {
          p_conversation_id: null,
          p_provider: providerName,
          p_model: modelName,
          p_intent: 'transcribe',
          p_step_count: 1,
          p_tools_called: [],
          p_input_tokens: Math.max(0, usage.inputTokens),
          p_output_tokens: Math.max(0, usage.outputTokens),
          p_thought_tokens: Math.max(0, usage.thoughtTokens),
          p_estimated_cost_usd: estimatedCostUsd,
          p_latency_ms: latencyMs,
          p_outcome: outcome,
          p_error_code: errorCode,
        });
      } catch {
        // Telemetry failure must not mask the transcription result or leak PII.
      }
    }
  } catch (cause) {
    return withNoStore(toAIApiErrorResponse(cause, TRANSCRIBE_UNAVAILABLE_MESSAGE));
  }
}
