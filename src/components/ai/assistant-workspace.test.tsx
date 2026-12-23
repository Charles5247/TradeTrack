// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PendingDraftPatchBundle } from '@/lib/ai/harness/types';
import type { StockReviewDraft } from '@/lib/ai/stock-review-draft';

const mock = vi.hoisted(() => ({
  user: { id: '00000000-0000-4000-8000-000000000001', organization_id: '00000000-0000-4000-8000-000000000002', role: 'business_owner', status: 'active' },
  load: vi.fn(),
  create: vi.fn(),
  clear: vi.fn(),
  append: vi.fn(),
  speakText: vi.fn().mockReturnValue(true),
  stopSpeech: vi.fn(),
}));

vi.mock('@/store', () => ({
  useAuthStore: Object.assign(
    (pick: (state: { user: typeof mock.user }) => unknown) => pick({ user: mock.user }),
    { getState: () => ({ user: mock.user }) },
  ),
}));
vi.mock('@/lib/ai/stock-review-draft', async importOriginal => ({
  isStockReviewFullyDone: (await importOriginal<typeof import('@/lib/ai/stock-review-draft')>()).isStockReviewFullyDone,
  loadStockReview: mock.load,
  createStockReview: mock.create,
  clearStockReview: mock.clear,
  appendLiveHaulRows: mock.append,
  resumeLegacyStockReview: async () => null,
}));
vi.mock('@/lib/ai/speech-playback', () => ({
  isSpeechSupported: () => true,
  speakText: mock.speakText,
  stopSpeech: mock.stopSpeech,
}));
vi.mock('@/components/ai/voice-recorder', () => ({
  VoiceRecorder: ({
    composerLeading,
    composerTrailing,
  }: {
    composerLeading?: React.ReactNode;
    composerTrailing?: React.ReactNode;
  }) => (
    <div data-testid="workspace-voice-recorder">
      {composerLeading}
      {composerTrailing}
    </div>
  ),
}));
vi.mock('@/components/ai/analytics-canvas', () => ({
  AnalyticsCanvas: ({
    onDraftRestock,
  }: {
    onDraftRestock: (items: Array<{ productId: string; name: string; sku: string; warehouseId: string; suggestedQty: number }>) => void;
  }) => (
    <section aria-label="Analytics canvas">
      <button
        type="button"
        onClick={() =>
          onDraftRestock([
            {
              productId: '00000000-0000-4000-8000-000000000010',
              name: 'Milo Tin',
              sku: 'MILO-400',
              warehouseId: '00000000-0000-4000-8000-000000000011',
              suggestedQty: 12,
            },
          ])
        }
      >
        Draft restock
      </button>
    </section>
  ),
}));
vi.mock('@/components/ai/stock-receiving-review', () => ({
  StockReceivingReview: ({
    job,
    pendingPatchBundle,
  }: {
    job: string;
    pendingPatchBundle?: PendingDraftPatchBundle | null;
  }) => (
    <section aria-label="Stock receiving canvas">
      <span>{job}</span>
      {pendingPatchBundle && <span data-testid="pending-patch">{pendingPatchBundle.summary.join(', ')}</span>}
    </section>
  ),
}));
vi.mock('@/i18n/text', () => ({
  useCopy: () => (text: string) => text,
  TranslatedText: ({ text }: { text: string }) => text,
}));

import { AssistantWorkspace } from './assistant-workspace';

const scope = {
  ownerId: '00000000-0000-4000-8000-000000000001',
  organizationId: '00000000-0000-4000-8000-000000000002',
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function setDesktopMatchMedia(isDesktop: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockReturnValue({
      matches: isDesktop,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
  });
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  setDesktopMatchMedia(true);
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn(),
  });
  window.history.replaceState(null, '', '/assistant');
  mock.load.mockReset().mockResolvedValue(null);
  mock.create.mockReset();
  mock.clear.mockReset();
  mock.append.mockReset();
  mock.speakText.mockClear();
  mock.stopSpeech.mockClear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('streams NDJSON step progress, opens Canvas via pill, triggers Read aloud, and wires Analytics onDraftRestock', async () => {
  const encoder = new TextEncoder();
  const ndjsonBody = [
    JSON.stringify({
      type: 'step',
      step: { step: 1, maxSteps: 6, toolName: 'get_sales_analytics', label: 'Checking sales analytics...', status: 'running' },
    }),
    JSON.stringify({
      type: 'final',
      data: {
        conversationId: '00000000-0000-4000-8000-000000000501',
        assistantMessageId: '00000000-0000-4000-8000-000000000502',
        reply: 'Revenue for the last 30 days is ₦240,000.',
        intent: 'analytics',
        activeCanvas: { type: 'analytics', preset: '30d', warehouseId: 'all', activeTab: 'top' },
        steps: [],
        telemetry: {
          stepCount: 1,
          toolsCalled: ['get_sales_analytics'],
          inputTokens: 120,
          outputTokens: 60,
          thoughtTokens: 0,
          estimatedCostUsd: 0.001,
          latencyMs: 140,
          outcome: 'completed',
        },
      },
    }),
  ].join('\n') + '\n';

  let chatCallIndex = 0;
  const fetchMock = vi.fn<typeof fetch>(async url => {
    if (String(url) === '/api/ai') {
      return Response.json({ stub: true, channels: { in_app: true, email: false, sms: false }, preferences: { in_app: false, email: false, sms: false } });
    }
    if (String(url) === '/api/ai/chat') {
      chatCallIndex += 1;
      const msgId = `00000000-0000-4000-8000-00000000050${chatCallIndex + 1}`;
      const bodyText = chatCallIndex === 1
        ? ndjsonBody
        : JSON.stringify({
            type: 'final',
            data: {
              conversationId: '00000000-0000-4000-8000-000000000501',
              assistantMessageId: msgId,
              reply: 'Prepared restock draft.',
              intent: 'stock_intake',
              activeCanvas: { type: 'analytics', preset: '30d', warehouseId: 'all', activeTab: 'top' },
              steps: [],
              telemetry: {
                stepCount: 1,
                toolsCalled: ['propose_stock_intake'],
                inputTokens: 100,
                outputTokens: 40,
                thoughtTokens: 0,
                estimatedCostUsd: 0.001,
                latencyMs: 90,
                outcome: 'completed',
              },
            },
          }) + '\n';
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(bodyText));
            controller.close();
          },
        }),
        { headers: { 'Content-Type': 'application/x-ndjson' } },
      );
    }
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);

  await act(async () => root.render(<AssistantWorkspace scope={scope} />));

  const starterChip = Array.from(host.querySelectorAll('button')).find(b =>
    b.textContent?.includes('Sales & profit (30 days)'),
  )!;
  await act(async () => starterChip.click());

  expect(host.textContent).toContain('Revenue for the last 30 days is ₦240,000.');
  expect(host.querySelector('[aria-label="Analytics canvas"]')).not.toBeNull();
  expect(host.textContent).toContain('Open analytics on Canvas');

  const readBtn = Array.from(host.querySelectorAll('button')).find(b =>
    b.textContent?.includes('Read aloud'),
  )!;
  await act(async () => readBtn.click());
  expect(mock.speakText).toHaveBeenCalledWith(
    'Revenue for the last 30 days is ₦240,000.',
    expect.any(Function),
  );

  // Trigger Draft restock from AnalyticsCanvas -> calls /api/ai/chat with honest restock checklist prompt
  const restockBtn = Array.from(host.querySelectorAll('button')).find(b =>
    b.textContent?.includes('Draft restock'),
  )!;
  await act(async () => restockBtn.click());
  const chatCalls = fetchMock.mock.calls.filter(([u]) => String(u) === '/api/ai/chat');
  expect(chatCalls).toHaveLength(2);
  const secondBody = JSON.parse(String(chatCalls[1][1]?.body));
  expect(secondBody.message).toContain('Milo Tin (MILO-400): 12 units');
  expect(secondBody.message).toContain('do not mark as received stock yet');
}, 15_000);

it('forwards conversational draftPatch to StockReceivingReview and opens History & Memory drawers', async () => {
  const existingDraft: StockReviewDraft = {
    version: 1,
    revision: 1,
    ownerId: scope.ownerId,
    organizationId: scope.organizationId,
    job: '00000000-0000-4000-8000-000000000777',
    sourceRows: [{ name: 'Rice', opening_stock: '4', cost_price: '15000' }],
    rows: [
      {
        receiptId: '00000000-0000-4000-8000-000000000777:0',
        source: 'Rice',
        mode: 'existing',
        newName: 'Rice',
        newSku: 'RICE',
        stockUnit: 'bag',
        sellingPrice: '',
        productId: '00000000-0000-4000-8000-000000000888',
        warehouseId: '00000000-0000-4000-8000-000000000999',
        quantity: '4',
        unitCost: '15000',
        zeroConfirmed: false,
        state: 'draft',
      },
    ],
  };
  mock.load.mockResolvedValue(existingDraft);

  const fetchMock = vi.fn<typeof fetch>(async url => {
    const u = String(url);
    if (u === '/api/ai') {
      return Response.json({ stub: true, channels: { in_app: true, email: false, sms: false }, preferences: { in_app: false, email: false, sms: false } });
    }
    if (u.startsWith('/api/ai/conversations')) {
      return Response.json({
        conversations: [
          {
            id: '00000000-0000-4000-8000-000000000601',
            title: 'Rice delivery review',
            activeCanvas: { type: 'stock_review', jobId: existingDraft.job },
            summary: null,
            archivedAt: null,
            lastMessageAt: '2026-12-15T10:00:00Z',
            createdAt: '2026-12-15T10:00:00Z',
            updatedAt: '2026-12-15T10:00:00Z',
          },
        ],
        nextCursor: null,
      });
    }
    if (u === '/api/ai/memory') {
      return Response.json({
        memories: [
          {
            id: '00000000-0000-4000-8000-000000000701',
            category: 'warehouse_default',
            memoryKey: 'Main store',
            memoryValue: 'Use Main Store for drinks',
            metadata: {},
            source: 'user_explicit',
            updatedAt: '2026-12-15T10:00:00Z',
          },
        ],
      });
    }
    if (u === '/api/ai/chat') {
      return Response.json({
        conversationId: '00000000-0000-4000-8000-000000000601',
        assistantMessageId: '00000000-0000-4000-8000-000000000602',
        reply: 'Updated Rice quantity to 6.',
        intent: 'patch_draft',
        activeCanvas: { type: 'stock_review', jobId: existingDraft.job },
        steps: [],
        draftPatch: {
          patchId: 'patch-1',
          jobId: existingDraft.job,
          operations: [{ op: 'update_row', rowIndex: 0, patch: { quantity: '6' } }],
          summary: ['Updated Rice: qty -> 6'],
        },
        telemetry: {
          stepCount: 1,
          toolsCalled: ['patch_active_stock_draft'],
          inputTokens: 100,
          outputTokens: 40,
          thoughtTokens: 0,
          estimatedCostUsd: 0.001,
          latencyMs: 90,
          outcome: 'completed',
        },
      });
    }
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);

  await act(async () => root.render(<AssistantWorkspace scope={scope} />));

  const composer = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message the assistant"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      composer,
      'Change Rice quantity to 6',
    );
    composer.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!.click());

  expect(host.querySelector('[data-testid="pending-patch"]')?.textContent).toContain('Updated Rice: qty -> 6');

  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Conversation history"]')!.click());
  expect(document.body.textContent).toContain('Rice delivery review');

  await act(async () => {
    const closeBtn = document.body.querySelector<HTMLButtonElement>('[aria-label="Conversation history"] button');
    closeBtn?.click();
  });

  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Saved shop memory"]')!.click());
  expect(document.body.textContent).toContain('Use Main Store for drinks');
}, 15_000);

it('renders mobile Canvas pill & vaul drawer on <1024px viewports', async () => {
  setDesktopMatchMedia(false);
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      Response.json({
        stub: true,
        channels: { in_app: true, email: false, sms: false },
        preferences: { in_app: false, email: false, sms: false },
      }),
    ),
  );

  await act(async () => root.render(<AssistantWorkspace scope={scope} />));
  const pillBtn = Array.from(host.querySelectorAll('button')).find(b =>
    b.textContent?.includes('Open business workspace'),
  )!;
  expect(pillBtn).not.toBeUndefined();

  await act(async () => pillBtn.click());
  expect(document.body.textContent).toContain('Live business canvas');
});

it('starts centered on desktop with Sound Cues OFF, transitions to Split Canvas with keyboard resize divider and Expand/Collapse', async () => {
  window.sessionStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      Response.json({
        stub: true,
        channels: { in_app: true, email: false, sms: false },
        preferences: { in_app: false, email: false, sms: false },
      }),
    ),
  );

  await act(async () => root.render(<AssistantWorkspace scope={scope} />));

  const splitEl = host.querySelector('[data-centered="true"]');
  expect(splitEl).not.toBeNull();
  expect(host.querySelector('[role="separator"]')).toBeNull();

  const soundBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Enable sound cues"]')!;
  expect(soundBtn).not.toBeNull();
  expect(soundBtn.getAttribute('aria-pressed')).toBe('false');
  await act(async () => soundBtn.click());
  expect(
    host.querySelector<HTMLButtonElement>('button[aria-label="Mute sound cues"]')?.getAttribute('aria-pressed'),
  ).toBe('true');

  // Open Analytics via topbar quick button -> transitions out of centered state into Split Canvas
  await act(async () => {
    host.querySelector<HTMLButtonElement>('button[aria-label="Open analytics"]')?.click();
  });

  expect(host.querySelector('[data-centered="true"]')).toBeNull();
  const separator = host.querySelector<HTMLElement>('[role="separator"]');
  expect(separator).not.toBeNull();
  const initialVal = Number(separator!.getAttribute('aria-valuenow'));

  await act(async () => {
    separator!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  });
  expect(Number(separator!.getAttribute('aria-valuenow'))).toBe(initialVal + 16);
  expect(window.sessionStorage.getItem('trackasuwa.ai.chatRailWidth')).toBe(String(initialVal + 16));

  // 1-tap Expand / Collapse Canvas
  await act(async () => {
    host.querySelector<HTMLButtonElement>('button[aria-label="Expand canvas"]')?.click();
  });
  expect(host.querySelector('[role="separator"]')).toBeNull();
  expect(host.querySelector<HTMLButtonElement>('button[aria-label="Collapse canvas"]')).not.toBeNull();

  await act(async () => {
    host.querySelector<HTMLButtonElement>('button[aria-label="Collapse canvas"]')?.click();
  });
  expect(host.querySelector('[role="separator"]')).not.toBeNull();
}, 15_000);

it('renders Draft Collision Banner with Replace/Keep choices and supports liveHaul append without discarding drafts', async () => {
  const existingDraft: StockReviewDraft = {
    version: 1,
    revision: 1,
    ownerId: scope.ownerId,
    organizationId: scope.organizationId,
    job: '00000000-0000-4000-8000-000000000777',
    sourceRows: [{ name: 'Rice', opening_stock: '4', cost_price: '15000' }],
    rows: [
      {
        receiptId: '00000000-0000-4000-8000-000000000777:0',
        source: 'Rice',
        mode: 'existing',
        newName: 'Rice',
        newSku: 'RICE',
        stockUnit: 'bag',
        sellingPrice: '',
        productId: '00000000-0000-4000-8000-000000000888',
        warehouseId: '00000000-0000-4000-8000-000000000999',
        quantity: '4',
        unitCost: '15000',
        zeroConfirmed: false,
        state: 'draft',
      },
    ],
  };
  mock.load.mockResolvedValue(existingDraft);
  mock.clear.mockResolvedValue(undefined);
  mock.create.mockResolvedValue({
    ...existingDraft,
    job: '00000000-0000-4000-8000-000000000778',
    sourceRows: [{ name: 'Beans', opening_stock: '2', cost_price: '12000' }],
    rows: null,
  });
  mock.append.mockResolvedValue({
    ...existingDraft,
    revision: 2,
    sourceRows: [...existingDraft.sourceRows, { name: 'Sugar', opening_stock: '5', cost_price: '8000' }],
  });

  let callNum = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async url => {
      if (String(url) === '/api/ai') {
        return Response.json({ stub: true, channels: { in_app: true, email: false, sms: false }, preferences: { in_app: false, email: false, sms: false } });
      }
      if (String(url) === '/api/ai/chat') {
        callNum += 1;
        if (callNum === 1) {
          return Response.json({
            conversationId: '00000000-0000-4000-8000-000000000601',
            assistantMessageId: '00000000-0000-4000-8000-000000000602',
            reply: 'Appended Sugar to your open haul.',
            intent: 'stock_intake',
            activeCanvas: { type: 'stock_review', jobId: existingDraft.job },
            steps: [],
            createdStockJob: {
              jobId: existingDraft.job,
              append: true,
              rows: [{ name: 'Sugar', opening_stock: '5', cost_price: '8000' }],
            },
            telemetry: { stepCount: 1, toolsCalled: [], inputTokens: 10, outputTokens: 10, thoughtTokens: 0, estimatedCostUsd: 0, latencyMs: 10, outcome: 'completed' },
          });
        }
        return Response.json({
          conversationId: '00000000-0000-4000-8000-000000000601',
          assistantMessageId: '00000000-0000-4000-8000-000000000603',
          reply: 'Prepared a new draft for Beans.',
          intent: 'stock_intake',
          activeCanvas: { type: 'stock_review', jobId: '00000000-0000-4000-8000-000000000778' },
          steps: [],
          createdStockJob: {
            jobId: '00000000-0000-4000-8000-000000000778',
            rows: [{ name: 'Beans', opening_stock: '2', cost_price: '12000' }],
          },
          telemetry: { stepCount: 1, toolsCalled: [], inputTokens: 10, outputTokens: 10, thoughtTokens: 0, estimatedCostUsd: 0, latencyMs: 10, outcome: 'completed' },
        });
      }
      return Response.json({});
    }),
  );

  await act(async () => root.render(<AssistantWorkspace scope={scope} />));

  const sendMsg = async (text: string) => {
    const composer = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message the assistant"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer, text);
      composer.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!.click());
  };

  // Turn 1: liveHaul append
  await sendMsg('Add Sugar 5 bags at 8000');
  expect(mock.append).toHaveBeenCalledOnce();
  expect(host.querySelector('[data-testid="draft-collision-banner"]')).toBeNull();

  // Turn 2: new job collision -> shows decision banner instead of discarding
  await sendMsg('Beans 2 bags at 12000');
  const banner = host.querySelector('[data-testid="draft-collision-banner"]');
  expect(banner).not.toBeNull();
  expect(banner?.textContent).toContain('Replace old draft');
  expect(banner?.textContent).toContain('Keep existing draft');

  const replaceBtn = Array.from(banner!.querySelectorAll('button')).find(b =>
    b.textContent?.includes('Replace old draft'),
  )!;
  await act(async () => replaceBtn.click());
  expect(mock.clear).toHaveBeenCalledOnce();
  expect(mock.create).toHaveBeenCalledWith(
    scope,
    '00000000-0000-4000-8000-000000000778',
    [{ name: 'Beans', opening_stock: '2', cost_price: '12000' }],
  );
  expect(host.querySelector('[data-testid="draft-collision-banner"]')).toBeNull();
}, 15_000);

it('mounts StockReceivingReview immediately when staging_rows auto-hydrates the newly created jobId and settles tool step pill', async () => {
  const newJobId = '00000000-0000-4000-8000-000000000901';
  const hydratedDraft: StockReviewDraft = {
    version: 1,
    revision: 1,
    ownerId: scope.ownerId,
    organizationId: scope.organizationId,
    job: newJobId,
    sourceRows: [{ name: 'Royal Stallion Rice 50kg', opening_stock: '12', cost_price: '78000' }],
    rows: null,
  };
  // Initial mount sees no saved draft; during staging_rows, loadStockReview auto-hydrates the server's brand-new jobId.
  mock.load.mockResolvedValueOnce(null).mockResolvedValueOnce(hydratedDraft);

  const encoder = new TextEncoder();
  const ndjsonBody = [
    JSON.stringify({
      type: 'step',
      step: { step: 1, maxSteps: 6, toolName: 'propose_stock_intake', label: 'Preparing stock intake draft for review...', status: 'running' },
    }),
    JSON.stringify({
      type: 'staging_rows',
      jobId: newJobId,
      mode: 'replace',
      rows: hydratedDraft.sourceRows,
    }),
    JSON.stringify({
      type: 'step',
      step: { step: 1, maxSteps: 6, toolName: 'propose_stock_intake', label: 'Preparing stock intake draft for review...', status: 'completed', durationMs: 1400 },
    }),
    JSON.stringify({
      type: 'final',
      data: {
        conversationId: '00000000-0000-4000-8000-000000000902',
        assistantMessageId: '00000000-0000-4000-8000-000000000903',
        reply: 'Prepared 1 item(s) from XLSX on the Stock Staging Board.',
        intent: 'stock_intake',
        activeCanvas: { type: 'stock_review', jobId: newJobId },
        createdStockJob: { jobId: newJobId, rows: hydratedDraft.sourceRows, append: false },
        steps: [
          { step: 1, maxSteps: 6, toolName: 'propose_stock_intake', label: 'Preparing stock intake draft for review...', status: 'running' },
          { step: 1, maxSteps: 6, toolName: 'propose_stock_intake', label: 'Preparing stock intake draft for review...', status: 'completed', durationMs: 1400 },
        ],
        telemetry: {
          stepCount: 1,
          toolsCalled: ['propose_stock_intake'],
          inputTokens: 0,
          outputTokens: 0,
          thoughtTokens: 0,
          estimatedCostUsd: 0,
          latencyMs: 1400,
          outcome: 'completed',
        },
      },
    }),
  ].join('\n') + '\n';

  vi.stubGlobal(
    'fetch',
    vi.fn(async url => {
      if (String(url) === '/api/ai') {
        return Response.json({ stub: true, channels: { in_app: true, email: false, sms: false }, preferences: { in_app: false, email: false, sms: false } });
      }
      if (String(url) === '/api/ai/chat') {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(ndjsonBody));
              controller.close();
            },
          }),
          { headers: { 'Content-Type': 'application/x-ndjson' } },
        );
      }
      return Response.json({});
    }),
  );

  await act(async () => root.render(<AssistantWorkspace scope={scope} />));

  const composer = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message the assistant"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer, 'Add this stocks');
    composer.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!.click());

  const canvas = host.querySelector('[aria-label="Stock receiving canvas"]');
  expect(canvas).not.toBeNull();
  expect(canvas?.textContent).toContain(newJobId);
  expect(host.textContent).toContain('Used 1 tool');
}, 15_000);
