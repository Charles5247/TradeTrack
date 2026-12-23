import type { AISpeedMode, GeminiTokenUsage } from '@/lib/ai/types';
import type { AgentRunContext } from '@/lib/ai/harness/types';

export const MAX_STEPS = 6;
export const MAX_TOTAL_TOKENS = 48_000;
export const MAX_COST_USD = 0.10;
export const MAX_TRANSIENT_RETRIES = 2;

export interface ModelPricing {
  inputPerMillion: number;
  outputPerMillion: number;
  thoughtPerMillion: number;
}

const DEFAULT_MODEL_PRICING: ModelPricing = {
  inputPerMillion: 0.15,
  outputPerMillion: 0.60,
  thoughtPerMillion: 0.60,
};

const MODEL_PRICING_TABLE: Record<string, ModelPricing> = {
  'gemini-3.5-flash-lite': { inputPerMillion: 0.075, outputPerMillion: 0.30, thoughtPerMillion: 0.30 },
  'gemini-3.8-flash': { inputPerMillion: 0.30, outputPerMillion: 1.20, thoughtPerMillion: 1.20 },
  'gemini-3.5-transcribe': { inputPerMillion: 0.10, outputPerMillion: 0.40, thoughtPerMillion: 0.40 },
  mock: { inputPerMillion: 0, outputPerMillion: 0, thoughtPerMillion: 0 },
};

export function resolveModelPricing(model?: string): ModelPricing {
  if (!model) return DEFAULT_MODEL_PRICING;
  const normalized = model.trim().toLowerCase();
  if (MODEL_PRICING_TABLE[normalized]) return MODEL_PRICING_TABLE[normalized];
  if (normalized.includes('flash-lite')) return MODEL_PRICING_TABLE['gemini-3.5-flash-lite'];
  if (normalized.includes('transcribe')) return MODEL_PRICING_TABLE['gemini-3.5-transcribe'];
  if (normalized.includes('3.8-flash')) return MODEL_PRICING_TABLE['gemini-3.8-flash'];
  return DEFAULT_MODEL_PRICING;
}

export function estimateGeminiCostUsd(usage: GeminiTokenUsage, model?: string): number {
  const pricing = resolveModelPricing(model);
  const raw =
    (usage.inputTokens * pricing.inputPerMillion) / 1_000_000 +
    (usage.outputTokens * pricing.outputPerMillion) / 1_000_000 +
    (usage.thoughtTokens * pricing.thoughtPerMillion) / 1_000_000;
  return Math.round(raw * 1_000_000) / 1_000_000;
}

export function totalTokens(usage: GeminiTokenUsage): number {
  return usage.inputTokens + usage.outputTokens + usage.thoughtTokens;
}

export function isTurnBudgetExceeded(usage: GeminiTokenUsage, model?: string): boolean {
  return totalTokens(usage) > MAX_TOTAL_TOKENS || estimateGeminiCostUsd(usage, model) > MAX_COST_USD;
}

export async function recordAgentRunTelemetry(
  ctx: AgentRunContext,
  input: {
    intent: string;
    stepCount: number;
    toolsCalled: string[];
    usage: GeminiTokenUsage;
    latencyMs: number;
    ttftMs?: number;
    firstToolMs?: number;
    speedMode?: AISpeedMode;
    outcome: 'completed' | 'clarify' | 'rate_limited' | 'timeout' | 'failed' | 'aborted';
    errorCode?: string | null;
  },
): Promise<string | null> {
  const estimatedCostUsd = estimateGeminiCostUsd(input.usage, ctx.model);
  const clampedStepCount = Math.min(12, Math.max(0, Math.round(input.stepCount)));
  const clampedLatency = Math.max(0, Math.round(input.latencyMs));

  console.info('[ai.agent.run]', {
    organizationId: ctx.organizationId,
    conversationId: ctx.conversationId,
    provider: ctx.providerName,
    model: ctx.model,
    intent: input.intent,
    stepCount: clampedStepCount,
    toolsCalled: input.toolsCalled,
    inputTokens: input.usage.inputTokens,
    outputTokens: input.usage.outputTokens,
    thoughtTokens: input.usage.thoughtTokens,
    estimatedCostUsd,
    latencyMs: clampedLatency,
    ttftMs: input.ttftMs ?? null,
    firstToolMs: input.firstToolMs ?? null,
    speedMode: input.speedMode ?? null,
    outcome: input.outcome,
    errorCode: input.errorCode ?? null,
  });

  const { data, error } = await ctx.db.rpc('record_ai_agent_run', {
    p_conversation_id: ctx.conversationId,
    p_provider: ctx.providerName,
    p_model: ctx.model,
    p_intent: input.intent.slice(0, 80) || 'chat',
    p_step_count: clampedStepCount,
    p_tools_called: input.toolsCalled,
    p_input_tokens: Math.max(0, input.usage.inputTokens),
    p_output_tokens: Math.max(0, input.usage.outputTokens),
    p_thought_tokens: Math.max(0, input.usage.thoughtTokens),
    p_estimated_cost_usd: estimatedCostUsd,
    p_latency_ms: clampedLatency,
    p_outcome: input.outcome,
    p_error_code: input.errorCode ?? null,
  });

  if (error) {
    console.warn('[ai.agent.telemetry_error]', { message: error.message });
    return null;
  }
  return typeof data === 'string' ? data : null;
}
