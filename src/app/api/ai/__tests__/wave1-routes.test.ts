import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PLAN_ORDER } from '@/lib/ai/entitlement';
import { MockAIProvider } from '@/lib/ai/mock';

const mock = vi.hoisted(() => ({
  apiContext: vi.fn(),
  provider: vi.fn(),
  rpc: vi.fn(),
  from: vi.fn(),
}));

vi.mock('@/lib/auth/api-context', () => ({ apiContext: mock.apiContext }));
vi.mock('@/lib/ai/provider', () => ({ getAIProvider: mock.provider }));

import { POST as chatPost } from '@/app/api/ai/chat/route';
import { GET as convListGet, POST as convListPost } from '@/app/api/ai/conversations/route';
import { DELETE as convDelete, GET as convGet, PATCH as convPatch } from '@/app/api/ai/conversations/[id]/route';
import { GET as invGet, POST as invPost } from '@/app/api/ai/inventory-updates/route';
import { DELETE as memDelete, GET as memGet, POST as memPost } from '@/app/api/ai/memory/route';

const ORG = '10000000-0000-0000-0000-000000000001';
const OWNER = '20000000-0000-0000-0000-000000000001';
const CONV_ID = '30000000-0000-0000-0000-000000000001';
const OP_ID = '40000000-0000-0000-0000-000000000001';
const PRODUCT_ID = '50000000-0000-0000-0000-000000000001';
const WAREHOUSE_ID = '60000000-0000-0000-0000-000000000001';
const DIGEST = 'a'.repeat(64);

function sampleOp(status: 'previewed' | 'approved' | 'executed' | 'conflict' | 'expired' = 'previewed') {
  return {
    operationId: OP_ID,
    organizationId: ORG,
    ownerId: OWNER,
    conversationId: null,
    status,
    reviewDigest: DIGEST,
    requestedItems: [{
      kind: 'selling_price_update',
      productId: PRODUCT_ID,
      newSellingPriceMinor: 55000,
    }],
    previewItems: [{
      kind: 'selling_price_update',
      productId: PRODUCT_ID,
      productName: 'Rice',
      sku: 'RICE',
      stockUnit: 'bag',
      productVersion: '1',
      oldSellingPriceMinor: 50000,
      newSellingPriceMinor: 55000,
    }],
    result: status === 'conflict'
      ? { conflicts: [{ kind: 'selling_price_update', productId: PRODUCT_ID, productName: 'Rice', reason: 'Price changed' }] }
      : status === 'executed'
        ? { appliedCount: 1, applied: [{ kind: 'selling_price_update', productId: PRODUCT_ID }] }
        : null,
    expiresAt: '2026-12-16T00:00:00Z',
    approvedAt: status === 'approved' || status === 'executed' ? '2026-12-15T12:00:00Z' : null,
    executedAt: status === 'executed' ? '2026-12-15T12:00:05Z' : null,
    createdAt: '2026-12-15T11:59:00Z',
  };
}

function makeChain(overrides: Record<string, unknown> = {}) {
  const chain: Record<string, unknown> = {
    select: () => chain,
    insert: () => chain,
    update: () => chain,
    upsert: () => chain,
    delete: () => chain,
    eq: () => chain,
    neq: () => chain,
    not: () => chain,
    is: () => chain,
    lt: () => chain,
    gte: () => chain,
    in: () => chain,
    order: () => chain,
    limit: () => chain,
    range: async () => ({ data: [], error: null }),
    single: async () => ({ data: { id: CONV_ID, title: 'Chat', active_canvas: { type: 'empty' }, summary: null, archived_at: null, last_message_at: '2026-12-15T12:00:00Z', created_at: '2026-12-15T12:00:00Z', updated_at: '2026-12-15T12:00:00Z' }, error: null }),
    maybeSingle: async () => ({ data: { id: CONV_ID, title: 'Chat', active_canvas: { type: 'empty' }, summary: null, archived_at: null, last_message_at: '2026-12-15T12:00:00Z', created_at: '2026-12-15T12:00:00Z', updated_at: '2026-12-15T12:00:00Z' }, error: null }),
    then: (resolve: (v: { data: unknown[]; count: number; error: null }) => void) => resolve({ data: [], count: 0, error: null }),
    ...overrides,
  };
  return chain;
}

beforeEach(() => {
  vi.resetAllMocks();
  mock.provider.mockReturnValue(new MockAIProvider());
  mock.rpc.mockImplementation(async (name: string) => {
    if (name === 'verify_business_subscription') {
      return { data: { organization_id: ORG, active: true, plan_id: PLAN_ORDER[2], server_time: '2026-12-15T00:00:00Z', valid_until: '2026-12-30T00:00:00Z' }, error: null };
    }
    if (name === 'record_ai_agent_run') return { data: 'run-1', error: null };
    return { data: sampleOp('previewed'), error: null };
  });
  mock.from.mockImplementation(() => makeChain());
  mock.apiContext.mockResolvedValue({
    db: { rpc: mock.rpc, from: mock.from },
    org: ORG,
    profile: { id: OWNER, organization_id: ORG, role: 'business_owner', status: 'active' },
  });
});

describe('/api/ai/chat route', () => {
  it('verifies conversation ownership before any message writes or provider calls', async () => {
    mock.from.mockImplementation((table: string) => {
      if (table === 'ai_conversations') {
        return makeChain({ maybeSingle: async () => ({ data: null, error: null }) });
      }
      return makeChain();
    });

    const res = await chatPost(new Request('http://localhost/api/ai/chat', {
      method: 'POST',
      body: JSON.stringify({ conversationId: CONV_ID, message: 'Check my stock' }),
    }));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(mock.provider).not.toHaveBeenCalled();
  });

  it('rejects spoofed image magic bytes before DB writes or Gemini calls', async () => {
    const res = await chatPost(new Request('http://localhost/api/ai/chat', {
      method: 'POST',
      body: JSON.stringify({
        message: 'Read this photo',
        inputMode: 'file',
        attachment: {
          kind: 'image',
          imageDataUrl: 'data:image/jpeg;base64,YWJjZA==', // "abcd", not FF D8 FF
          fileName: 'fake.jpg',
        },
      }),
    }));
    expect(res.status).toBe(400);
    expect(mock.provider).not.toHaveBeenCalled();
  });

  it('enforces 40/hr rate limit and returns 429 RATE_LIMITED', async () => {
    mock.from.mockImplementation((table: string) => {
      if (table === 'ai_agent_runs') {
        return makeChain({
          then: (resolve: (v: { data: null; count: number; error: null }) => void) => resolve({ data: null, count: 40, error: null }),
        });
      }
      return makeChain();
    });

    const res = await chatPost(new Request('http://localhost/api/ai/chat', {
      method: 'POST',
      body: JSON.stringify({ message: 'Show analytics' }),
    }));
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('streams NDJSON step progress and final result while storing zero raw imageDataUrl', async () => {
    const insertedPayloads: unknown[] = [];
    // Valid 1x1 PNG header bytes (89 50 4E 47 0D 0A 1A 0A + padding)
    const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).toString('base64');

    mock.from.mockImplementation((table: string) => {
      if (table === 'ai_messages') {
        return makeChain({
          insert: (row: { structured_payload: unknown }) => {
            insertedPayloads.push(row.structured_payload);
            return makeChain();
          },
        });
      }
      return makeChain();
    });
    mock.rpc.mockImplementation(async (name: string) => {
      if (name === 'verify_business_subscription') {
        return { data: { organization_id: ORG, active: true, plan_id: PLAN_ORDER[2], server_time: '2026-12-15T00:00:00Z' }, error: null };
      }
      if (name === 'reserve_ai_job') return { data: '90000000-0000-0000-0000-000000000001', error: null };
      return { data: 'ok', error: null };
    });

    const res = await chatPost(new Request('http://localhost/api/ai/chat', {
      method: 'POST',
      headers: { Accept: 'application/x-ndjson' },
      body: JSON.stringify({
        message: 'Read this invoice photo',
        inputMode: 'file',
        attachment: {
          kind: 'image',
          imageDataUrl: `data:image/png;base64,${validPng}`,
          fileName: 'receipt.png',
        },
      }),
    }));

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/x-ndjson');
    const lines = (await res.text()).trim().split('\n').map(l => JSON.parse(l));
    expect(lines.some(l => l.type === 'step')).toBe(true);
    expect(lines.some(l => l.type === 'staging_rows')).toBe(true);
    expect(lines.some(l => l.type === 'delta')).toBe(true);
    expect(lines.at(-1)?.type).toBe('final');
    expect(JSON.stringify(insertedPayloads)).not.toContain(validPng);
    expect(JSON.stringify(insertedPayloads)).toContain('"attachmentMeta"');
  });

  it('excludes the newly inserted user message from working memory to prevent duplicate user turns and supports PDF + speedMode', async () => {
    let insertedUserMsgId = '';
    const runToolStep = vi.fn(async (input: { messages: Array<{ role: string; parts: Array<{ text?: string }> }>; speedMode?: string }) => {
      // Must NOT duplicate the current user message in messages[]
      const userMsgs = input.messages.filter(m => m.role === 'user');
      expect(userMsgs).toHaveLength(2); // 1 prior user turn + 1 current user turn
      expect(input.speedMode).toBe('deep');
      return {
        kind: 'final' as const,
        reply: 'Done',
        usage: { inputTokens: 10, outputTokens: 5, thoughtTokens: 0 },
      };
    });

    mock.provider.mockReturnValue({
      name: 'gemini',
      stub: false,
      mapInventory: async () => [],
      insights: async () => [],
      runToolStep,
    });

    mock.from.mockImplementation((table: string) => {
      if (table === 'ai_messages') {
        return makeChain({
          insert: (row: { id?: string; role?: string }) => {
            if (row.role === 'user' && row.id) insertedUserMsgId = row.id;
            return makeChain();
          },
          then: (resolve: (v: { data: unknown[]; count: number; error: null }) => void) =>
            resolve({
              data: [
                { id: insertedUserMsgId || 'missing', role: 'user', content: 'Current question', created_at: '2026-12-17T10:02:00Z' },
                { id: 'prior-a', role: 'assistant', content: 'Prior answer', created_at: '2026-12-17T10:01:00Z' },
                { id: 'prior-u', role: 'user', content: 'Prior question', created_at: '2026-12-17T10:00:00Z' },
              ],
              count: 3,
              error: null,
            }),
        });
      }
      return makeChain();
    });

    const res = await chatPost(new Request('http://localhost/api/ai/chat', {
      method: 'POST',
      body: JSON.stringify({
        conversationId: CONV_ID,
        message: 'Current question',
        speedMode: 'deep',
      }),
    }));
    expect(res.status).toBe(200);
    expect(runToolStep).toHaveBeenCalledTimes(1);

    // Rejects invalid PDF attachment before DB writes
    const badPdfRes = await chatPost(new Request('http://localhost/api/ai/chat', {
      method: 'POST',
      body: JSON.stringify({
        message: 'Read PDF',
        inputMode: 'file',
        attachment: { kind: 'pdf', pdfDataUrl: 'data:application/pdf;base64,YWJj', fileName: 'bad.pdf' },
      }),
    }));
    expect(badPdfRes.status).toBe(400);
  });
});

describe('/api/ai/inventory-updates route', () => {
  it('maps conflict to 409 STALE_PREVIEW and expired to 409 APPROVAL_EXPIRED', async () => {
    mock.rpc.mockImplementation(async (name: string) => {
      if (name === 'verify_business_subscription') {
        return { data: { organization_id: ORG, active: true, plan_id: PLAN_ORDER[2], server_time: '2026-12-15T00:00:00Z' }, error: null };
      }
      return { data: sampleOp('conflict'), error: null };
    });

    const conflictRes = await invPost(new Request('http://localhost/api/ai/inventory-updates', {
      method: 'POST',
      body: JSON.stringify({ action: 'execute', operationId: OP_ID, reviewDigest: DIGEST, confirm: true }),
    }));
    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.json()).toMatchObject({ code: 'STALE_PREVIEW' });

    mock.rpc.mockImplementation(async (name: string) => {
      if (name === 'verify_business_subscription') {
        return { data: { organization_id: ORG, active: true, plan_id: PLAN_ORDER[2], server_time: '2026-12-15T00:00:00Z' }, error: null };
      }
      return { data: sampleOp('expired'), error: null };
    });
    const expiredRes = await invPost(new Request('http://localhost/api/ai/inventory-updates', {
      method: 'POST',
      body: JSON.stringify({ action: 'approve', operationId: OP_ID, reviewDigest: DIGEST }),
    }));
    expect(expiredRes.status).toBe(409);
    expect(await expiredRes.json()).toMatchObject({ code: 'APPROVAL_EXPIRED' });
  });

  it('allows status and GET recovery without active subscription while blocking preview without entitlement', async () => {
    mock.rpc.mockImplementation(async (name: string) => {
      if (name === 'verify_business_subscription') {
        return { data: { organization_id: ORG, active: false, plan_id: PLAN_ORDER[0], server_time: '2026-12-15T00:00:00Z' }, error: null };
      }
      return { data: sampleOp('executed'), error: null };
    });

    const getRes = await invGet(new Request(`http://localhost/api/ai/inventory-updates?operationId=${OP_ID}`));
    expect(getRes.status).toBe(200);

    const statusRes = await invPost(new Request('http://localhost/api/ai/inventory-updates', {
      method: 'POST',
      body: JSON.stringify({ action: 'status', operationId: OP_ID }),
    }));
    expect(statusRes.status).toBe(200);

    const previewRes = await invPost(new Request('http://localhost/api/ai/inventory-updates', {
      method: 'POST',
      body: JSON.stringify({
        action: 'preview',
        operationId: OP_ID,
        items: [{ kind: 'reorder_level_update', productId: PRODUCT_ID, warehouseId: WAREHOUSE_ID, newMinStockLevel: 10 }],
      }),
    }));
    expect(previewRes.status).toBe(403);
  });
});

describe('/api/ai/conversations & /api/ai/memory routes', () => {
  it('handles conversations CRUD and memory CRUD with Cache-Control: private, no-store', async () => {
    const listRes = await convListGet(new Request('http://localhost/api/ai/conversations'));
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get('cache-control')).toBe('private, no-store');

    const createRes = await convListPost(new Request('http://localhost/api/ai/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: 'Weekly review' }),
    }));
    expect(createRes.status).toBe(201);

    const detailRes = await convGet(
      new Request(`http://localhost/api/ai/conversations/${CONV_ID}`),
      { params: Promise.resolve({ id: CONV_ID }) },
    );
    expect(detailRes.status).toBe(200);

    const patchRes = await convPatch(
      new Request(`http://localhost/api/ai/conversations/${CONV_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({ title: 'Renamed', archived: true }),
      }),
      { params: Promise.resolve({ id: CONV_ID }) },
    );
    expect(patchRes.status).toBe(200);

    mock.from.mockImplementation(() => makeChain({
      then: (resolve: (v: { data: unknown[]; error: null }) => void) => resolve({ data: [{ id: CONV_ID }], error: null }),
    }));
    const delRes = await convDelete(
      new Request(`http://localhost/api/ai/conversations/${CONV_ID}`, { method: 'DELETE' }),
      { params: Promise.resolve({ id: CONV_ID }) },
    );
    expect(delRes.status).toBe(200);

    const memListRes = await memGet(new Request('http://localhost/api/ai/memory'));
    expect(memListRes.status).toBe(200);

    mock.from.mockImplementation(() => makeChain({
      maybeSingle: async () => ({ data: null, error: null }),
      single: async () => ({
        data: {
          id: '70000000-0000-0000-0000-000000000001',
          category: 'warehouse_default',
          memory_key: 'default',
          memory_value: 'Main Warehouse',
          metadata: {},
          source: 'user_explicit',
          updated_at: '2026-12-15T12:00:00Z',
        },
        error: null,
      }),
      then: (resolve: (v: { data: unknown[]; count: number; error: null }) => void) => resolve({ data: [{ id: '70000000-0000-0000-0000-000000000001' }], count: 1, error: null }),
    }));
    const memPostRes = await memPost(new Request('http://localhost/api/ai/memory', {
      method: 'POST',
      body: JSON.stringify({ category: 'warehouse_default', memoryKey: 'default', memoryValue: 'Main Warehouse' }),
    }));
    expect(memPostRes.status).toBe(200);

    const memDelRes = await memDelete(new Request('http://localhost/api/ai/memory?id=70000000-0000-0000-0000-000000000001', { method: 'DELETE' }));
    expect(memDelRes.status).toBe(200);
  });
});
