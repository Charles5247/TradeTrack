import { createHash, randomUUID } from 'node:crypto';
import type { AIProvider, AISpeedMode, GeminiTokenUsage, GeminiTurnMessage, GeminiTurnPart } from '@/lib/ai/types';
import { GeminiRequestError } from '@/lib/ai/gemini-error';
import { streamMockTextChunks } from '@/lib/ai/mock';
import {
  loadWorkingMemory,
  maybeCompactConversationMemory,
} from '@/lib/ai/harness/memory';
import { buildAgentSystemInstruction, fenceUntrustedData } from '@/lib/ai/harness/prompt-fence';
import {
  estimateGeminiCostUsd,
  isTurnBudgetExceeded,
  MAX_STEPS,
  recordAgentRunTelemetry,
} from '@/lib/ai/harness/telemetry';
import {
  executeAgentTool,
  GEMINI_TOOL_DECLARATIONS,
  READ_ONLY_AGENT_TOOLS,
  TOOL_PROGRESS_LABELS,
  type ToolExecutionContext,
  type ToolMutableState,
} from '@/lib/ai/harness/tools';
import type {
  AgentRunContext,
  AgentStepEvent,
  AgentToolName,
  AgentTurnResult,
  CanvasViewState,
  OpenStockDraftSummary,
  WorkingMemoryState,
} from '@/lib/ai/harness/types';
import type { ImportRow } from '@/lib/imports/preview';

export interface RunAgentTurnInput {
  ctx: AgentRunContext;
  provider: AIProvider;
  userMessage: string;
  inputMode: 'text' | 'voice' | 'file';
  activeCanvas: CanvasViewState;
  openStockDraft?: OpenStockDraftSummary;
  pageContext?: { route: string; entityId?: string };
  excludeMessageId?: string;
  speedMode?: AISpeedMode;
  abortSignal?: AbortSignal;
  liveHaulSegment?: boolean;
  marketPriceLookup?: boolean;
  attachment?: {
    kind: 'csv' | 'xlsx' | 'pdf' | 'image';
    text?: string;
    imageDataUrl?: string;
    pdfDataUrl?: string;
    fileName?: string;
  };
  assistantMessageId?: string;
  onStep?: (event: AgentStepEvent) => void;
  onTextDelta?: (chunk: string) => void;
  onStagingRows?: (event: { jobId?: string; rows: ImportRow[]; mode?: 'replace' | 'append' }) => void;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

function computeCallFingerprint(toolName: string, args: Record<string, unknown>): string {
  return createHash('sha256')
    .update(`${toolName}:${canonicalJson(args)}`)
    .digest('hex');
}

function formatNaira(amount: number): string {
  return `₦${amount.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function isAbortError(error: unknown, abortSignal?: AbortSignal): boolean {
  if (abortSignal?.aborted) return true;
  return error instanceof Error && error.name === 'AbortError';
}

function isPoCompareRequest(message: string): boolean {
  return /\b(compare|purchase order|po\b|match.*order)\b/i.test(message);
}

async function runWorkflowFastPath(
  input: RunAgentTurnInput,
  toolCtx: ToolExecutionContext,
  emitStep: (event: AgentStepEvent) => void,
  markFirstTool: () => void,
  toolsCalled: string[],
): Promise<{ reply: string; intent: string; outcome: 'completed' | 'clarify'; stepCount: number }> {
  let stepCount = 1;
  const started = Date.now();
  const label = TOOL_PROGRESS_LABELS.propose_stock_intake;
  markFirstTool();
  emitStep({ step: stepCount, maxSteps: MAX_STEPS, toolName: 'propose_stock_intake', label, status: 'running' });
  toolsCalled.push('propose_stock_intake');

  const sourceKind = input.attachment?.kind ?? 'text';
  const intakeArgs: Record<string, unknown> = {
    sourceKind,
    append: Boolean(input.liveHaulSegment),
  };
  if (input.attachment?.text) {
    intakeArgs.text = input.attachment.text;
  } else if (!input.attachment) {
    intakeArgs.text = input.userMessage;
  }

  const res = await executeAgentTool('propose_stock_intake', intakeArgs, toolCtx);
  emitStep({
    step: stepCount,
    maxSteps: MAX_STEPS,
    toolName: 'propose_stock_intake',
    label,
    status: res.ok ? 'completed' : 'failed',
    durationMs: Date.now() - started,
  });

  if (!res.ok || !toolCtx.state.createdStockJob) {
    return {
      reply: res.ok ? 'No stock rows were found in that input.' : res.error,
      intent: 'stock_intake',
      outcome: 'clarify',
      stepCount,
    };
  }

  const { rows, append } = toolCtx.state.createdStockJob;

  if (input.marketPriceLookup) {
    const missingSell = rows
      .map((r, idx) => ({ r, idx }))
      .filter(({ r }) => !String(r.selling_price ?? '').trim() && String(r.name ?? '').trim())
      .slice(0, 20);

    if (missingSell.length > 0) {
      stepCount++;
      const priceStarted = Date.now();
      const priceLabel = TOOL_PROGRESS_LABELS.search_market_price;
      emitStep({ step: stepCount, maxSteps: MAX_STEPS, toolName: 'search_market_price', label: priceLabel, status: 'running' });
      toolsCalled.push('search_market_price');

      const priceRes = await executeAgentTool(
        'search_market_price',
        {
          items: missingSell.map(({ r, idx }) => ({
            clientKey: `row-${idx}`,
            name: String(r.name ?? '').trim(),
            stockUnit: String(r.stock_unit || r.source_unit || 'piece'),
          })),
        },
        toolCtx,
      );

      emitStep({
        step: stepCount,
        maxSteps: MAX_STEPS,
        toolName: 'search_market_price',
        label: priceLabel,
        status: priceRes.ok ? 'completed' : 'failed',
        durationMs: Date.now() - priceStarted,
      });
    }
  }

  const missingPriceCount = rows.filter(r => !String(r.selling_price ?? '').trim()).length;
  const sourceLabel = input.liveHaulSegment
    ? 'Live Haul'
    : input.attachment
      ? input.attachment.kind.toUpperCase()
      : 'your list';

  const actionVerb = append ? 'Appended' : 'Prepared';
  const priceNote = missingPriceCount > 0
    ? ` ${missingPriceCount} item(s) still need a selling price before saving.`
    : '';

  return {
    reply: `${actionVerb} ${rows.length} item(s) from ${sourceLabel} on the Stock Staging Board.${priceNote} Review quantities, units, and prices on the canvas before saving or receiving stock.`,
    intent: 'stock_intake',
    outcome: 'completed',
    stepCount,
  };
}

async function runMockAgentTurn(
  input: RunAgentTurnInput,
  workingMemory: WorkingMemoryState,
  toolCtx: ToolExecutionContext,
  emitStep: (event: AgentStepEvent) => void,
  markFirstTool: () => void,
  toolsCalled: string[],
): Promise<{ reply: string; intent: string; outcome: 'completed' | 'clarify'; stepCount: number }> {
  const text = input.userMessage.trim();
  const lower = text.toLowerCase();
  let stepCount = 0;

  const invokeTool = async (name: AgentToolName, args: Record<string, unknown>) => {
    stepCount++;
    markFirstTool();
    const started = Date.now();
    const label = TOOL_PROGRESS_LABELS[name];
    emitStep({ step: stepCount, maxSteps: MAX_STEPS, toolName: name, label, status: 'running' });
    toolsCalled.push(name);
    const res = await executeAgentTool(name, args, toolCtx);
    emitStep({
      step: stepCount,
      maxSteps: MAX_STEPS,
      toolName: name,
      label,
      status: res.ok ? 'completed' : 'failed',
      durationMs: Date.now() - started,
    });
    return res;
  };

  // 1. Forget or save merchant memory
  if (/^(remember|save preference|always use)\b/i.test(lower)) {
    const res = await invokeTool('save_merchant_memory', {
      category: lower.includes('warehouse') ? 'warehouse_default' : lower.includes('hausa') || lower.includes('pidgin') ? 'language_pref' : 'workflow_note',
      memoryKey: lower.includes('warehouse') ? 'default_warehouse' : 'owner_note',
      memoryValue: text.replace(/^(remember|save preference|always use)\s*/i, '').trim() || text,
    });
    return {
      reply: res.ok
        ? 'Saved that preference in your merchant memory. You can inspect or delete it anytime from Memory.'
        : res.error,
      intent: 'memory',
      outcome: res.ok ? 'completed' : 'clarify',
      stepCount,
    };
  }

  // 2. Patch open stock review draft (e.g., "change row 1 quantity to 10", "exclude row 2")
  if (workingMemory.openStockDraft && /\b(row\s+\d+|draft|exclude|deselect|include|select|warehouse)\b/i.test(lower)) {
    const qtyMatch = /(?:quantity|qty)\s+(?:to\s+)?(\d+)/i.exec(lower);
    const rowMatch = /row\s+(\d+)/i.exec(lower);
    const rowIndex = rowMatch ? Math.max(0, Number(rowMatch[1]) - 1) : 0;

    if (/\b(exclude|deselect|remove)\b/i.test(lower)) {
      const res = await invokeTool('patch_active_stock_draft', {
        operations: [{ op: 'deselect_row', rowIndex }],
      });
      return {
        reply: res.ok ? `Excluded row ${rowIndex + 1} from this batch on your open draft.` : res.error,
        intent: 'patch_stock_draft',
        outcome: res.ok ? 'completed' : 'clarify',
        stepCount,
      };
    }
    if (qtyMatch) {
      const res = await invokeTool('patch_active_stock_draft', {
        operations: [{ op: 'update_row', rowIndex, patch: { quantity: qtyMatch[1] } }],
      });
      return {
        reply: res.ok ? `Updated row ${rowIndex + 1} quantity to ${qtyMatch[1]} on your open draft.` : res.error,
        intent: 'patch_stock_draft',
        outcome: res.ok ? 'completed' : 'clarify',
        stepCount,
      };
    }
  }

  // 3. Math & Margin simulation
  if (/\b(margin|markup|profit per|pack|carton.*units?|calculate)\b/i.test(lower) && /\d/.test(lower)) {
    const exprMatch = /(\d+(?:\.\d+)?\s*[+\-*/]\s*\d+(?:\.\d+)?(?:\s*[+\-*/]\s*\d+(?:\.\d+)?)*)/.exec(lower);
    const costMatch = /cost\s*(?:is|of|at|=)?\s*(?:₦|ngn)?\s*(\d+(?:\.\d+)?)/i.exec(lower);
    const sellMatch = /(?:sell|selling|price)\s*(?:is|at|of|=)?\s*(?:₦|ngn)?\s*(\d+(?:\.\d+)?)/i.exec(lower);
    const res = await invokeTool('simulate_math_and_margin', {
      ...(exprMatch ? { expression: exprMatch[1] } : {}),
      ...(costMatch ? { unitCost: Number(costMatch[1]) } : {}),
      ...(sellMatch ? { proposedSellingPrice: Number(sellMatch[1]) } : {}),
    });
    if (res.ok) {
      const d = res.data as Record<string, unknown>;
      const bits: string[] = [];
      if (d.expressionResult !== undefined) bits.push(`Result: ${d.expressionResult}`);
      if (d.grossMarginPercent !== undefined) bits.push(`Gross margin: ${d.grossMarginPercent}%`);
      if (d.profitPerUnit !== undefined) bits.push(`Profit per unit: ${formatNaira(Number(d.profitPerUnit))}`);
      return {
        reply: bits.length ? bits.join(' · ') : 'Calculation complete.',
        intent: 'math_margin',
        outcome: 'completed',
        stepCount,
      };
    }
  }

  // 4. Inventory update proposal (adjust stock / reorder level / selling price)
  if (/\b(adjust|damaged|expired|shrinkage|count|reorder|min(?:imum)?\s+stock|change\s+price|update\s+price|selling\s+price)\b/i.test(lower)) {
    const [catalogRes, whRes] = await Promise.all([
      invokeTool('search_catalog', { query: text.split(/\s+/).slice(-1)[0] || 'a', limit: 5 }),
      invokeTool('list_warehouses', {}),
    ]);
    const products = catalogRes.ok ? ((catalogRes.data as { products: Array<{ id: string; name: string }> }).products ?? []) : [];
    const warehouses = whRes.ok ? (whRes.data as Array<{ id: string; name: string; isMain: boolean }>) : [];
    const matchedProd = products.find(p => lower.includes(p.name.toLowerCase())) ?? products[0];
    const mainWh = warehouses.find(w => w.isMain) ?? warehouses[0];

    if (matchedProd && mainWh) {
      const numMatch = /\b(\d+)\b/.exec(lower);
      const qty = numMatch ? Number(numMatch[1]) : 1;
      if (/\b(reorder|min(?:imum)?\s+stock)\b/i.test(lower)) {
        const res = await invokeTool('propose_inventory_update', {
          items: [{
            kind: 'reorder_level_update',
            productId: matchedProd.id,
            warehouseId: mainWh.id,
            newMinStockLevel: qty,
          }],
        });
        if (res.ok) {
          return {
            reply: `Prepared a reorder level preview for ${matchedProd.name} (${mainWh.name}) -> min stock ${qty}. Review and approve on the canvas to apply.`,
            intent: 'inventory_update',
            outcome: 'completed',
            stepCount,
          };
        }
        return { reply: res.error, intent: 'inventory_update', outcome: 'clarify', stepCount };
      }

      if (/\b(selling\s+price|change\s+price|update\s+price)\b/i.test(lower) && numMatch) {
        const res = await invokeTool('propose_inventory_update', {
          items: [{
            kind: 'selling_price_update',
            productId: matchedProd.id,
            newSellingPriceNgn: qty,
          }],
        });
        if (res.ok) {
          return {
            reply: `Prepared a selling price preview for ${matchedProd.name} -> ${formatNaira(qty)}. Review and approve on the canvas to apply.`,
            intent: 'inventory_update',
            outcome: 'completed',
            stepCount,
          };
        }
        return { reply: res.error, intent: 'inventory_update', outcome: 'clarify', stepCount };
      }

      if (/\b(damaged|expired|shrinkage|stock\s+count|adjust)\b/i.test(lower) && numMatch) {
        const reasonCode = lower.includes('expired') ? 'expired' : lower.includes('shrinkage') ? 'shrinkage' : lower.includes('count') ? 'stock_count' : 'damage';
        const res = await invokeTool('propose_inventory_update', {
          items: [{
            kind: 'stock_adjustment',
            productId: matchedProd.id,
            warehouseId: mainWh.id,
            quantityDelta: reasonCode === 'stock_count' ? qty : -qty,
            reasonCode,
            note: text.slice(0, 120),
          }],
        });
        if (res.ok) {
          return {
            reply: `Prepared a stock adjustment preview for ${matchedProd.name} in ${mainWh.name}. Review and approve on the canvas to apply.`,
            intent: 'inventory_update',
            outcome: 'completed',
            stepCount,
          };
        }
        return { reply: res.error, intent: 'inventory_update', outcome: 'clarify', stepCount };
      }
    }

    return {
      reply: 'Tell me the exact product name, warehouse, quantity/price, and reason so I can prepare an inventory update preview.',
      intent: 'inventory_update',
      outcome: 'clarify',
      stepCount,
    };
  }

  // 5. Business analytics & slow/top/low stock queries
  if (/\b(sales|revenue|profit|margin|analytics|report|today|week|month|slow|dead|low stock|restock|top selling|best selling|summary)\b/i.test(lower)) {
    const preset = lower.includes('7 day') || lower.includes('week')
      ? '7d'
      : lower.includes('90 day')
        ? '90d'
        : lower.includes('this month')
          ? 'this_month'
          : '30d';
    const activeTab = lower.includes('slow') || lower.includes('dead')
      ? 'slow'
      : lower.includes('low stock') || lower.includes('restock')
        ? 'low_stock'
        : 'top';

    const res = await invokeTool('get_sales_analytics', {
      preset,
      warehouseId: 'all',
      openCanvas: true,
      activeTab,
    });
    if (res.ok && toolCtx.state.analyticsData) {
      const kpis = toolCtx.state.analyticsData.kpis;
      const profitPart = kpis.grossProfit !== null
        ? ` Estimated gross profit on costed items (${kpis.costCoveragePercent}% coverage): ${formatNaira(kpis.grossProfit)}.`
        : ' Gross profit is unavailable because sold items lack recorded buying cost.';
      return {
        reply: `Over ${toolCtx.state.analyticsData.period.label}: ${kpis.transactionCount} completed sales totaling ${formatNaira(kpis.netRevenue)} (collected ${formatNaira(kpis.collectedAmount)}, outstanding ${formatNaira(kpis.outstandingBalance)}).${profitPart} ${kpis.lowStockCount} low-stock alert(s) shown on the Analytics canvas.`,
        intent: 'analytics',
        outcome: 'completed',
        stepCount,
      };
    }
  }

  // 6. Stock intake from text/voice list (contains product + numbers, e.g. "Add 5 bags of Rice at 45000")
  if (/\b(add|receive|restock|stock|bag|bags|carton|cartons|crate|crates|mudu|tiya|pack|packs)\b/i.test(lower) && /\d/.test(lower)) {
    const res = await invokeTool('propose_stock_intake', {
      sourceKind: 'text',
      text,
    });
    if (res.ok && toolCtx.state.createdStockJob) {
      return {
        reply: `Prepared a stock intake draft with ${toolCtx.state.createdStockJob.rows.length} row(s). Review the items on the canvas before saving or receiving stock.`,
        intent: 'stock_intake',
        outcome: 'completed',
        stepCount,
      };
    }
  }

  // 7. Fallback catalog lookup or helpful guidance
  const snapshotRes = await invokeTool('get_inventory_snapshot', {});
  const count = snapshotRes.ok && Array.isArray(snapshotRes.data) ? snapshotRes.data.length : 0;
  return {
    reply: `I checked your business workspace (${count} inventory record(s) visible). Ask me to analyze sales & profit, draft stock intake from text/voice/CSV/PDF/photo, adjust stock with approval, or run margin math.`,
    intent: 'chat',
    outcome: 'completed',
    stepCount,
  };
}

export async function runAgentTurn(input: RunAgentTurnInput): Promise<AgentTurnResult> {
  const startedAt = Date.now();
  const assistantMessageId = input.assistantMessageId ?? randomUUID();
  const steps: AgentStepEvent[] = [];
  const toolsCalled: string[] = [];
  const cumulativeUsage: GeminiTokenUsage = { inputTokens: 0, outputTokens: 0, thoughtTokens: 0 };
  let ttftMs: number | undefined;
  let firstToolMs: number | undefined;
  let partialReply = '';

  const emitStep = (event: AgentStepEvent) => {
    const existingIdx = steps.findIndex(
      s => s.step === event.step && s.toolName === event.toolName,
    );
    if (existingIdx >= 0) {
      steps[existingIdx] = event;
    } else {
      steps.push(event);
    }
    input.onStep?.(event);
  };

  const emitDelta = (chunk: string) => {
    if (!chunk) return;
    if (ttftMs === undefined) {
      ttftMs = Math.max(0, Date.now() - startedAt);
    }
    partialReply += chunk;
    input.onTextDelta?.(chunk);
  };

  const markFirstTool = () => {
    if (firstToolMs === undefined) {
      firstToolMs = Math.max(0, Date.now() - startedAt);
    }
  };

  const workingMemory = await loadWorkingMemory(
    input.ctx.db,
    input.ctx.organizationId,
    input.ctx.ownerId,
    input.ctx.conversationId,
    {
      excludeMessageId: input.excludeMessageId,
      pageContext: input.pageContext,
      activeCanvas: input.activeCanvas,
      openStockDraft: input.openStockDraft,
    },
  );

  const mutableState: ToolMutableState = {
    activeCanvas: workingMemory.activeCanvas,
    memoriesChanged: false,
    intent: 'chat',
  };

  const toolCtx: ToolExecutionContext = {
    run: input.ctx,
    provider: input.provider,
    workingMemory,
    userMessage: input.userMessage,
    attachment: input.attachment,
    liveHaulSegment: input.liveHaulSegment,
    abortSignal: input.abortSignal,
    onStagingRows: input.onStagingRows,
    state: mutableState,
  };

  let reply = '';
  let outcome: 'completed' | 'clarify' | 'rate_limited' | 'timeout' | 'failed' | 'aborted' = 'completed';
  let errorCode: string | null = null;
  let stepCount = 0;

  try {
    const useFastPath =
      Boolean(input.liveHaulSegment) ||
      (Boolean(input.attachment) && !isPoCompareRequest(input.userMessage));

    if (useFastPath) {
      const fastRes = await runWorkflowFastPath(input, toolCtx, emitStep, markFirstTool, toolsCalled);
      reply = fastRes.reply;
      mutableState.intent = fastRes.intent;
      outcome = fastRes.outcome;
      stepCount = fastRes.stepCount;
      await streamMockTextChunks(reply, emitDelta, input.abortSignal);
    } else if (input.provider.stub || typeof input.provider.runToolStep !== 'function') {
      const mockRes = await runMockAgentTurn(input, workingMemory, toolCtx, emitStep, markFirstTool, toolsCalled);
      reply = mockRes.reply;
      mutableState.intent = mockRes.intent;
      outcome = mockRes.outcome;
      stepCount = mockRes.stepCount;
      await streamMockTextChunks(reply, emitDelta, input.abortSignal);
    } else {
      const systemInstruction = buildAgentSystemInstruction(workingMemory, input.userMessage);
      const messages: GeminiTurnMessage[] = [];

      for (const turn of workingMemory.recentTurns) {
        if (turn.role === 'system') continue;
        messages.push({
          role: turn.role === 'user' ? 'user' : 'model',
          parts: [{
            type: 'text',
            text: turn.role === 'user' ? fenceUntrustedData('prior_user_turn', turn.content, 3000) : turn.content,
          }],
        });
      }

      const currentParts: GeminiTurnPart[] = [{
        type: 'text',
        text: fenceUntrustedData(`user_${input.inputMode}`, input.userMessage, 8000),
      }];

      if (input.attachment?.kind === 'image' && input.attachment.imageDataUrl) {
        const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(input.attachment.imageDataUrl);
        if (match) {
          currentParts.push({ type: 'image', mime_type: match[1], data: match[2] });
        }
      } else if (input.attachment?.kind === 'pdf' && input.attachment.pdfDataUrl) {
        const match = /^data:application\/pdf;base64,([A-Za-z0-9+/]+={0,2})$/i.exec(input.attachment.pdfDataUrl);
        if (match) {
          currentParts.push({ type: 'document', mime_type: 'application/pdf', data: match[1] });
        }
      } else if (input.attachment?.text) {
        currentParts.push({
          type: 'text',
          text: fenceUntrustedData(`attachment_${input.attachment.kind}`, input.attachment.text, 16_000),
        });
      }

      messages.push({ role: 'user', parts: currentParts });

      const fingerprintCounts = new Map<string, number>();
      let lastFingerprint: string | null = null;

      for (let step = 1; step <= MAX_STEPS; step++) {
        if (input.abortSignal?.aborted) {
          outcome = 'aborted';
          errorCode = 'ABORTED';
          reply = partialReply.trim();
          break;
        }

        stepCount = step;
        const reasoningStarted = Date.now();
        emitStep({
          step,
          maxSteps: MAX_STEPS,
          toolName: 'model_reasoning',
          label: step === 1 ? 'Thinking through your request...' : 'Synthesizing business records...',
          status: 'running',
        });

        const stepResponse = await input.provider.runToolStep({
          systemInstruction,
          messages,
          tools: GEMINI_TOOL_DECLARATIONS,
          maxOutputTokens: 2500,
          speedMode: input.speedMode,
          abortSignal: input.abortSignal,
          onTextDelta: input.onTextDelta ? emitDelta : undefined,
        });

        cumulativeUsage.inputTokens += stepResponse.usage.inputTokens;
        cumulativeUsage.outputTokens += stepResponse.usage.outputTokens;
        cumulativeUsage.thoughtTokens += stepResponse.usage.thoughtTokens;

        emitStep({
          step,
          maxSteps: MAX_STEPS,
          toolName: 'model_reasoning',
          label: step === 1 ? 'Planned next action' : 'Reviewed results',
          status: 'completed',
          durationMs: Date.now() - reasoningStarted,
        });

        if (isTurnBudgetExceeded(cumulativeUsage, input.ctx.model)) {
          outcome = 'aborted';
          errorCode = 'BUDGET_EXCEEDED';
          reply = 'I paused before finishing because this request reached the per-turn processing budget. Please ask a narrower follow-up question.';
          break;
        }

        if (stepResponse.kind === 'final') {
          reply = stepResponse.reply;
          if (stepResponse.intent) mutableState.intent = stepResponse.intent;
          outcome = 'completed';
          break;
        }

        // Model called one or more tools — preserve Gemini thought signatures when present
        const modelParts: GeminiTurnPart[] = [
          ...(stepResponse.thoughtSignatures ?? []).map(signature => ({
            type: 'thought' as const,
            signature,
          })),
          ...stepResponse.calls.map(call => ({
            type: 'function_call' as const,
            id: call.id,
            name: call.name,
            arguments: call.arguments,
          })),
        ];
        messages.push({ role: 'model', parts: modelParts });

        type PreparedCall =
          | { kind: 'immediate'; part: GeminiTurnPart }
          | { kind: 'execute'; callId: string; toolName: AgentToolName; args: Record<string, unknown> };

        const preparedCalls: PreparedCall[] = [];
        for (const call of stepResponse.calls) {
          const toolName = call.name as AgentToolName;
          const isKnownTool = Object.hasOwn(TOOL_PROGRESS_LABELS, toolName);

          if (!isKnownTool) {
            preparedCalls.push({
              kind: 'immediate',
              part: {
                type: 'function_result',
                call_id: call.id,
                name: call.name,
                is_error: true,
                result: { error: `Unknown tool "${call.name}". Choose an available tool or answer the Owner directly.` },
              },
            });
            continue;
          }

          const fingerprint = computeCallFingerprint(toolName, call.arguments);
          const count = (fingerprintCounts.get(fingerprint) ?? 0) + 1;
          fingerprintCounts.set(fingerprint, count);

          if (fingerprint === lastFingerprint || count > 2) {
            emitStep({
              step,
              maxSteps: MAX_STEPS,
              toolName,
              label: TOOL_PROGRESS_LABELS[toolName],
              status: 'failed',
              durationMs: 0,
            });
            preparedCalls.push({
              kind: 'immediate',
              part: {
                type: 'function_result',
                call_id: call.id,
                name: call.name,
                is_error: true,
                result: {
                  error: 'CYCLE_DETECTED: You already called this exact tool with identical arguments. Synthesize the available facts or ask the Owner one clarifying question.',
                },
              },
            });
            continue;
          }
          lastFingerprint = fingerprint;
          preparedCalls.push({
            kind: 'execute',
            callId: call.id,
            toolName,
            args: call.arguments,
          });
        }

        const executableCalls = preparedCalls.filter(
          (c): c is Extract<PreparedCall, { kind: 'execute' }> => c.kind === 'execute',
        );
        const canRunParallel =
          executableCalls.length > 1 &&
          executableCalls.every(c => READ_ONLY_AGENT_TOOLS.has(c.toolName));

        const resultParts: GeminiTurnPart[] = new Array(preparedCalls.length);

        if (canRunParallel) {
          markFirstTool();
          const startedTimes = executableCalls.map(c => {
            const label = TOOL_PROGRESS_LABELS[c.toolName];
            emitStep({ step, maxSteps: MAX_STEPS, toolName: c.toolName, label, status: 'running' });
            toolsCalled.push(c.toolName);
            return Date.now();
          });

          const parallelResults = await Promise.all(
            executableCalls.map(c => executeAgentTool(c.toolName, c.args, toolCtx)),
          );

          let execIdx = 0;
          for (let i = 0; i < preparedCalls.length; i++) {
            const item = preparedCalls[i];
            if (item.kind === 'immediate') {
              resultParts[i] = item.part;
              continue;
            }
            const res = parallelResults[execIdx];
            const toolStarted = startedTimes[execIdx];
            execIdx++;
            emitStep({
              step,
              maxSteps: MAX_STEPS,
              toolName: item.toolName,
              label: TOOL_PROGRESS_LABELS[item.toolName],
              status: res.ok ? 'completed' : 'failed',
              durationMs: Date.now() - toolStarted,
            });
            resultParts[i] = {
              type: 'function_result',
              call_id: item.callId,
              name: item.toolName,
              is_error: !res.ok,
              result: res.ok ? res.data : { error: res.error },
            };
          }
        } else {
          for (let i = 0; i < preparedCalls.length; i++) {
            const item = preparedCalls[i];
            if (item.kind === 'immediate') {
              resultParts[i] = item.part;
              continue;
            }
            markFirstTool();
            const toolStarted = Date.now();
            const label = TOOL_PROGRESS_LABELS[item.toolName];
            emitStep({ step, maxSteps: MAX_STEPS, toolName: item.toolName, label, status: 'running' });
            toolsCalled.push(item.toolName);

            const res = await executeAgentTool(item.toolName, item.args, toolCtx);
            emitStep({
              step,
              maxSteps: MAX_STEPS,
              toolName: item.toolName,
              label,
              status: res.ok ? 'completed' : 'failed',
              durationMs: Date.now() - toolStarted,
            });

            resultParts[i] = {
              type: 'function_result',
              call_id: item.callId,
              name: item.toolName,
              is_error: !res.ok,
              result: res.ok ? res.data : { error: res.error },
            };
          }
        }

        messages.push({ role: 'user', parts: resultParts });

        if (step === MAX_STEPS && !reply) {
          outcome = 'clarify';
          reply = 'I gathered the latest records above, but reached the step limit before finishing. Let me know which specific product or action you want me to complete next.';
        }
      }
    }
  } catch (err) {
    if (isAbortError(err, input.abortSignal)) {
      outcome = 'aborted';
      errorCode = 'ABORTED';
      reply = partialReply.trim();
    } else if (err instanceof GeminiRequestError) {
      errorCode = err.code.toUpperCase();
      outcome = err.code === 'timeout' ? 'timeout' : err.code === 'busy' ? 'rate_limited' : 'failed';
      await recordAgentRunTelemetry(input.ctx, {
        intent: mutableState.intent,
        stepCount,
        toolsCalled,
        usage: cumulativeUsage,
        latencyMs: Date.now() - startedAt,
        ttftMs,
        firstToolMs,
        speedMode: input.speedMode,
        outcome,
        errorCode,
      });
      throw err;
    } else {
      outcome = 'failed';
      errorCode = 'UNEXPECTED_HARNESS_ERROR';
      await recordAgentRunTelemetry(input.ctx, {
        intent: mutableState.intent,
        stepCount,
        toolsCalled,
        usage: cumulativeUsage,
        latencyMs: Date.now() - startedAt,
        ttftMs,
        firstToolMs,
        speedMode: input.speedMode,
        outcome,
        errorCode,
      });
      throw err;
    }
  }

  const latencyMs = Date.now() - startedAt;

  await recordAgentRunTelemetry(input.ctx, {
    intent: mutableState.intent,
    stepCount,
    toolsCalled,
    usage: cumulativeUsage,
    latencyMs,
    ttftMs,
    firstToolMs,
    speedMode: input.speedMode,
    outcome,
    errorCode,
  });

  if (outcome !== 'aborted') {
    void maybeCompactConversationMemory(
      input.ctx.db,
      input.ctx.organizationId,
      input.ctx.ownerId,
      input.ctx.conversationId,
    ).catch(() => {});
  }

  return {
    conversationId: input.ctx.conversationId,
    assistantMessageId,
    reply,
    intent: mutableState.intent,
    activeCanvas: mutableState.activeCanvas,
    steps,
    ...(outcome === 'aborted' ? { aborted: true } : {}),
    ...(mutableState.createdStockJob ? { createdStockJob: mutableState.createdStockJob } : {}),
    ...(mutableState.draftPatch ? { draftPatch: mutableState.draftPatch } : {}),
    ...(mutableState.inventoryOperation ? { inventoryOperation: mutableState.inventoryOperation } : {}),
    ...(mutableState.analyticsData ? { analyticsData: mutableState.analyticsData } : {}),
    ...(mutableState.marketPrices ? { marketPrices: mutableState.marketPrices } : {}),
    ...(mutableState.memoriesChanged ? { memoriesChanged: true } : {}),
    telemetry: {
      stepCount,
      toolsCalled,
      inputTokens: cumulativeUsage.inputTokens,
      outputTokens: cumulativeUsage.outputTokens,
      thoughtTokens: cumulativeUsage.thoughtTokens,
      estimatedCostUsd: estimateGeminiCostUsd(cumulativeUsage, input.ctx.model),
      latencyMs,
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      ...(firstToolMs !== undefined ? { firstToolMs } : {}),
      ...(input.speedMode ? { speedMode: input.speedMode } : {}),
      model: input.ctx.model,
      outcome,
    },
  };
}
