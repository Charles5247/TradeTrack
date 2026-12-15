import type { GeminiTokenUsage } from '@/lib/ai/types';
import type { AgentRunContext } from '@/lib/ai/harness/types';

export const MAX_STEPS = 6;
export const MAX_TOTAL_TOKENS = 48_000;
export const MAX_COST_USD = 0.10;
export const MAX_TRANSIENT_RETRIES = 2;

const INPUT_COST_PER_TOKEN = 0.15 / 1_000_000;
const OUTPUT_COST_PER_TOKEN = 0.60 / 1_000_000;
const THOUGHT_COST_PER_TOKEN = 0.60 / 1_000_000;

export function estimateGeminiCostUsd(usage: GeminiTokenUsage): number {
  const raw =
    usage.inputTokens * INPUT_COST_PER_TOKEN +
    usage.outputTokens * OUTPUT_COST_PER_TOKEN +
    usage.thoughtTokens * THOUGHT_COST_PER_TOKEN;
  return Math.round(raw * 1_000_000) / 1_000_000;
}

export function totalTokens(usage: GeminiTokenUsage): number {
  return usage.inputTokens + usage.outputTokens + usage.thoughtTokens;
}

export function isTurnBudgetExceeded(usage: GeminiTokenUsage): boolean {
  return totalTokens(usage) > MAX_TOTAL_TOKENS || estimateGeminiCostUsd(usage) > MAX_COST_USD;
}

export async function recordAgentRunTelemetry(
  ctx: AgentRunContext,
  input: {
    intent: string;
    stepCount: number;
    toolsCalled: string[];
    usage: GeminiTokenUsage;
    latencyMs: number;
    outcome: 'completed' | 'clarify' | 'rate_limited' | 'timeout' | 'failed' | 'aborted';
    errorCode?: string | null;
  },
): Promise<string | null> {
  const estimatedCostUsd = estimateGeminiCostUsd(input.usage);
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
