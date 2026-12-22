import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { AIApiError } from '@/lib/ai/api-error';
import { scrubStockIntakePii } from '@/lib/ai/pii-scrub';
import {
  canvasViewSchema,
  memoryCategorySchema,
  type CanvasViewState,
  type MerchantMemoryCategory,
  type MerchantMemoryEntry,
  type OpenStockDraftSummary,
  type WorkingMemoryState,
} from '@/lib/ai/harness/types';

export const MAX_MERCHANT_MEMORIES = 50;
const WORKING_TURN_LIMIT = 10;
const COMPACTION_THRESHOLD_MESSAGES = 16;
const COMPACTION_THRESHOLD_CHARS = 16_000;
const COMPACTION_KEEP_RECENT = 8;
const COMPACTION_QUERY_LIMIT = 60;
const COMPACTED_SUMMARY_MAX_CHARS = 2_000;

const SECRET_PATTERNS = [
  /AIza[0-9A-Za-z\-_]{20,}/,
  /\bsk-[0-9A-Za-z\-_]{16,}/,
  /\bsb_(?:secret|publishable)_[0-9A-Za-z\-_]{10,}/i,
  /\beyJ[A-Za-z0-9\-_]{10,}\.[A-Za-z0-9\-_]{10,}\.[A-Za-z0-9\-_]{10,}/,
  /\b(?:ghp|gho|ghu|ghs)_[0-9A-Za-z]{20,}/,
  /\bBearer\s+[A-Za-z0-9\-_.=]{20,}/i,
];

export function containsSecretPattern(value: string): boolean {
  return SECRET_PATTERNS.some(re => re.test(value));
}

export const memoryUpsertInputSchema = z.object({
  category: memoryCategorySchema,
  memoryKey: z.string().trim().min(1).max(120),
  memoryValue: z.string().trim().min(1).max(500),
  metadata: z.record(z.string(), z.unknown()).optional(),
  source: z.enum(['user_explicit', 'agent_confirmed']).optional(),
}).strict();

function mapMemoryRow(row: {
  id: string;
  category: MerchantMemoryCategory;
  memory_key: string;
  memory_value: string;
  metadata: Record<string, unknown>;
  source: 'user_explicit' | 'agent_confirmed';
  updated_at: string;
}): MerchantMemoryEntry {
  return {
    id: row.id,
    category: row.category,
    memoryKey: row.memory_key,
    memoryValue: row.memory_value,
    metadata: row.metadata ?? {},
    source: row.source,
    updatedAt: row.updated_at,
  };
}

export async function listMerchantMemory(
  db: SupabaseClient,
  organizationId: string,
  ownerId: string,
): Promise<MerchantMemoryEntry[]> {
  const { data, error } = await db
    .from('ai_merchant_memory')
    .select('id,category,memory_key,memory_value,metadata,source,updated_at')
    .eq('organization_id', organizationId)
    .eq('user_id', ownerId)
    .order('updated_at', { ascending: false })
    .limit(MAX_MERCHANT_MEMORIES);

  if (error) {
    throw new AIApiError(503, 'AI_UNAVAILABLE', 'Could not load saved assistant preferences.');
  }
  return (data ?? []).map(mapMemoryRow);
}

export async function upsertMerchantMemory(
  db: SupabaseClient,
  organizationId: string,
  ownerId: string,
  rawInput: z.infer<typeof memoryUpsertInputSchema>,
): Promise<MerchantMemoryEntry> {
  const input = memoryUpsertInputSchema.parse(rawInput);

  if (containsSecretPattern(input.memoryKey) || containsSecretPattern(input.memoryValue)) {
    throw new AIApiError(400, 'INVALID_MEMORY', 'Do not store API keys, tokens, or credentials in assistant memory.');
  }

  const cleanValue = scrubStockIntakePii(input.memoryValue).trim();
  if (!cleanValue || cleanValue.length > 500) {
    throw new AIApiError(400, 'INVALID_MEMORY', 'Memory value must be between 1 and 500 characters.');
  }

  const { data: existing } = await db
    .from('ai_merchant_memory')
    .select('id')
    .eq('organization_id', organizationId)
    .eq('user_id', ownerId)
    .eq('category', input.category)
    .eq('memory_key', input.memoryKey)
    .maybeSingle();

  if (!existing) {
    const { data: existingRows, error: countError } = await db
      .from('ai_merchant_memory')
      .select('id')
      .eq('organization_id', organizationId)
      .eq('user_id', ownerId)
      .limit(MAX_MERCHANT_MEMORIES + 1);

    if (countError) {
      throw new AIApiError(503, 'AI_UNAVAILABLE', 'Could not save assistant preference.');
    }
    if ((existingRows?.length ?? 0) >= MAX_MERCHANT_MEMORIES) {
      throw new AIApiError(400, 'MEMORY_LIMIT_REACHED', `You can save up to ${MAX_MERCHANT_MEMORIES} assistant preferences. Remove an old one first.`);
    }
  }

  const { data, error } = await db
    .from('ai_merchant_memory')
    .upsert(
      {
        organization_id: organizationId,
        user_id: ownerId,
        category: input.category,
        memory_key: input.memoryKey,
        memory_value: cleanValue,
        metadata: input.metadata ?? {},
        source: input.source ?? 'user_explicit',
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'organization_id,user_id,category,memory_key' },
    )
    .select('id,category,memory_key,memory_value,metadata,source,updated_at')
    .single();

  if (error || !data) {
    throw new AIApiError(503, 'AI_UNAVAILABLE', 'Could not save assistant preference.');
  }
  return mapMemoryRow(data);
}

export async function deleteMerchantMemory(
  db: SupabaseClient,
  organizationId: string,
  ownerId: string,
  id: string,
): Promise<boolean> {
  const { data, error } = await db
    .from('ai_merchant_memory')
    .delete()
    .eq('id', id)
    .eq('organization_id', organizationId)
    .eq('user_id', ownerId)
    .select('id');

  if (error) {
    throw new AIApiError(503, 'AI_UNAVAILABLE', 'Could not delete assistant preference.');
  }
  return (data?.length ?? 0) > 0;
}

export async function deleteMerchantMemoryByKey(
  db: SupabaseClient,
  organizationId: string,
  ownerId: string,
  category: MerchantMemoryCategory,
  memoryKey: string,
): Promise<boolean> {
  const { data, error } = await db
    .from('ai_merchant_memory')
    .delete()
    .eq('organization_id', organizationId)
    .eq('user_id', ownerId)
    .eq('category', category)
    .eq('memory_key', memoryKey)
    .select('id');

  if (error) {
    throw new AIApiError(503, 'AI_UNAVAILABLE', 'Could not delete assistant preference.');
  }
  return (data?.length ?? 0) > 0;
}

export async function loadWorkingMemory(
  db: SupabaseClient,
  organizationId: string,
  ownerId: string,
  conversationId: string,
  options?: {
    excludeMessageId?: string;
    pageContext?: { route: string; entityId?: string };
    activeCanvas?: CanvasViewState;
    openStockDraft?: OpenStockDraftSummary;
  },
): Promise<WorkingMemoryState> {
  const fetchLimit = WORKING_TURN_LIMIT + (options?.excludeMessageId ? 2 : 0);
  const [convRes, messagesRes, memories] = await Promise.all([
    db
      .from('ai_conversations')
      .select('active_canvas,summary')
      .eq('id', conversationId)
      .eq('organization_id', organizationId)
      .eq('user_id', ownerId)
      .maybeSingle(),
    db
      .from('ai_messages')
      .select('id,role,content,created_at')
      .eq('conversation_id', conversationId)
      .eq('organization_id', organizationId)
      .eq('user_id', ownerId)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(fetchLimit),
    listMerchantMemory(db, organizationId, ownerId),
  ]);

  const parsedCanvas = canvasViewSchema.safeParse(convRes.data?.active_canvas);
  const activeCanvas: CanvasViewState =
    options?.activeCanvas && options.activeCanvas.type !== 'empty'
      ? options.activeCanvas
      : parsedCanvas.success
        ? parsedCanvas.data
        : options?.activeCanvas ?? { type: 'empty' };

  const recentTurns = (messagesRes.data ?? [])
    .filter(m => !options?.excludeMessageId || m.id !== options.excludeMessageId)
    .slice(0, WORKING_TURN_LIMIT)
    .reverse()
    .map(m => ({
      role: m.role as 'user' | 'assistant' | 'system',
      content: m.content,
      createdAt: m.created_at,
    }));

  return {
    pageContext: options?.pageContext,
    activeCanvas,
    openStockDraft: options?.openStockDraft,
    recentTurns,
    compactedSummary: convRes.data?.summary ?? null,
    merchantMemories: memories,
  };
}

function summarizeCompactedMessages(
  existingSummary: string | null,
  olderMessages: Array<{ role: string; content: string; structured_payload: Record<string, unknown> | null }>,
): string {
  const artifacts: string[] = [];
  const snippets: string[] = [];

  for (const msg of olderMessages) {
    const payload = msg.structured_payload ?? {};
    if (payload.createdStockJob && typeof payload.createdStockJob === 'object') {
      const jobId = (payload.createdStockJob as { jobId?: string }).jobId;
      if (jobId) artifacts.push(`stockJob=${jobId}`);
    }
    if (typeof payload.inventoryOperationId === 'string') {
      artifacts.push(`inventoryOp=${payload.inventoryOperationId}`);
    }
    const clean = scrubStockIntakePii(msg.content).replace(/\s+/g, ' ').trim();
    if (clean) {
      const prefix = msg.role === 'user' ? 'Owner' : msg.role === 'assistant' ? 'Assistant' : 'System';
      snippets.push(`${prefix}: ${clean.slice(0, 140)}`);
    }
  }

  const lines: string[] = [];
  if (existingSummary) {
    lines.push(existingSummary.slice(0, 700));
  }
  if (artifacts.length > 0) {
    lines.push(`Referenced IDs: ${[...new Set(artifacts)].join(', ')}`);
  }
  if (snippets.length > 0) {
    lines.push(...snippets.slice(-10));
  }

  const joined = lines.join('\n').trim();
  return joined.length > COMPACTED_SUMMARY_MAX_CHARS
    ? joined.slice(joined.length - COMPACTED_SUMMARY_MAX_CHARS)
    : joined;
}

export async function maybeCompactConversationMemory(
  db: SupabaseClient,
  organizationId: string,
  ownerId: string,
  conversationId: string,
): Promise<{ compacted: boolean; summary: string | null }> {
  const [convRes, msgRes] = await Promise.all([
    db
      .from('ai_conversations')
      .select('summary,updated_at')
      .eq('id', conversationId)
      .eq('organization_id', organizationId)
      .eq('user_id', ownerId)
      .maybeSingle(),
    db
      .from('ai_messages')
      .select('id,role,content,structured_payload,created_at')
      .eq('conversation_id', conversationId)
      .eq('organization_id', organizationId)
      .eq('user_id', ownerId)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(COMPACTION_QUERY_LIMIT),
  ]);

  const rows = (msgRes.data ?? []).slice().reverse();
  const totalChars = rows.reduce((sum, r) => sum + (r.content?.length ?? 0), 0);
  const existingSummary = convRes.data?.summary ?? null;

  if (rows.length <= COMPACTION_THRESHOLD_MESSAGES && totalChars <= COMPACTION_THRESHOLD_CHARS) {
    return { compacted: false, summary: existingSummary };
  }

  const cutoffIndex = Math.max(0, rows.length - COMPACTION_KEEP_RECENT);
  if (cutoffIndex === 0) {
    return { compacted: false, summary: existingSummary };
  }

  const older = rows.slice(0, cutoffIndex);
  const nextSummary = summarizeCompactedMessages(existingSummary, older);

  if (existingSummary && nextSummary === existingSummary) {
    return { compacted: false, summary: existingSummary };
  }

  await db
    .from('ai_conversations')
    .update({
      summary: nextSummary,
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversationId)
    .eq('organization_id', organizationId)
    .eq('user_id', ownerId);

  return { compacted: true, summary: nextSummary };
}
