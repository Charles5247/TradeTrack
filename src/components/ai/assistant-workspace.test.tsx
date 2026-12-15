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
  speakText: vi.fn().mockReturnValue(true),
  stopSpeech: vi.fn(),
}));

vi.mock('@/store', () => ({
  useAuthStore: Object.assign(
    (pick: (state: { user: typeof mock.user }) => unknown) => pick({ user: mock.user }),
    { getState: () => ({ user: mock.user }) },
  ),
}));
vi.mock('@/lib/ai/stock-review-draft', () => ({
  loadStockReview: mock.load,
  createStockReview: mock.create,
  clearStockReview: mock.clear,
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

  // Trigger Draft restock from AnalyticsCanvas -> calls /api/ai/chat
  const restockBtn = Array.from(host.querySelectorAll('button')).find(b =>
    b.textContent?.includes('Draft restock'),
  )!;
  await act(async () => restockBtn.click());
  const chatCalls = fetchMock.mock.calls.filter(([u]) => String(u) === '/api/ai/chat');
  expect(chatCalls).toHaveLength(2);
  expect(JSON.parse(String(chatCalls[1][1]?.body)).message).toContain('Milo Tin (MILO-400): 12 units');
});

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
});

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
