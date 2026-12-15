// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { StockReviewDraft } from '@/lib/ai/stock-review-draft';

const mock = vi.hoisted(() => ({
  user: { id: 'owner', organization_id: 'org', role: 'business_owner', status: 'active' },
  load: vi.fn(),
  create: vi.fn(),
  clear: vi.fn(),
  fetch: vi.fn(),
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
vi.mock('@/components/shared/access-guard', () => ({
  AccessGuard: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/components/ai/stock-receiving-review', () => ({
  StockReceivingReview: ({ job }: { job: string }) => (
    <section aria-label="Recovered review">{job}</section>
  ),
}));
vi.mock('@/components/ai/analytics-canvas', () => ({
  AnalyticsCanvas: ({ filterState }: { filterState: { activeTab?: string } }) => (
    <section aria-label="Analytics canvas">{filterState.activeTab || 'top'}</section>
  ),
}));
vi.mock('@/components/ai/invoice-order-review', () => ({
  InvoiceOrderReview: () => <section aria-label="Invoice comparison canvas">Invoice check</section>,
}));
vi.mock('@/components/ai/voice-recorder', () => ({
  VoiceRecorder: ({
    composerLeading,
    composerTrailing,
  }: {
    composerLeading?: React.ReactNode;
    composerTrailing?: React.ReactNode;
  }) => (
    <div data-testid="mock-voice-recorder">
      {composerLeading}
      {composerTrailing}
    </div>
  ),
}));
vi.mock('@/i18n/text', () => ({
  useCopy: () => (text: string) => text,
  TranslatedText: ({ text }: { text: string }) => text,
}));

import AssistantPage from './page';

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const saved: StockReviewDraft = {
  version: 1,
  revision: 1,
  ownerId: 'owner',
  organizationId: 'org',
  job: 'saved-job',
  sourceRows: [{ name: 'Rice', opening_stock: 4, cost_price: 100 }],
  rows: null,
};

const button = (label: string) =>
  Array.from(host.querySelectorAll('button')).find(
    item => item.textContent?.trim() === label || item.querySelector('strong')?.textContent === label,
  )!;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockReturnValue({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
  });
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn(),
  });
  window.history.replaceState(null, '', '/assistant');
  mock.user = { id: 'owner', organization_id: 'org', role: 'business_owner', status: 'active' };
  mock.load.mockReset().mockResolvedValue(null);
  mock.create.mockReset().mockResolvedValue(saved);
  mock.clear.mockReset().mockResolvedValue(undefined);
  mock.fetch.mockReset().mockResolvedValue(
    Response.json({
      stub: false,
      capabilities: {
        inventoryPhoto: true,
        invoicePhoto: true,
        inventoryVoice: true,
        localPrices: true,
        priceWrites: true,
      },
      channels: { in_app: true, email: false, sms: false },
      preferences: { in_app: false, email: false, sms: false },
    }),
  );
  vi.stubGlobal('fetch', mock.fetch);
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

it('supports backwards-compatible hashes (#inventory, #insights, #stock-watch, #invoice-comparison, #delivery-settings) with zero dead-end placeholders', async () => {
  window.history.replaceState(null, '', '/assistant#insights');
  await act(async () => root.render(<AssistantPage />));
  expect(host.querySelector('[aria-label="Analytics canvas"]')?.textContent).toBe('top');

  await act(async () => {
    window.location.hash = '#stock-watch';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  expect(host.querySelector('[aria-label="Analytics canvas"]')?.textContent).toBe('low_stock');

  await act(async () => {
    window.location.hash = '#invoice-comparison';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  expect(host.querySelector('[aria-label="Invoice comparison canvas"]')).not.toBeNull();

  await act(async () => {
    window.location.hash = '#delivery-settings';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  expect(document.body.querySelector('[aria-label="Delivery settings"]')).not.toBeNull();

  await act(async () => {
    window.location.hash = '#inventory';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  expect(host.querySelector('#inventory fieldset')).not.toBeNull();
  expect(host.textContent).not.toContain('not available in this workspace yet');
}, 15_000);

it('reopens saved stock review offline and protects against closing pending or newer-tab jobs', async () => {
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  mock.load.mockResolvedValue(saved);
  window.history.replaceState(null, '', '/assistant#inventory');

  try {
    await act(async () => root.render(<AssistantPage />));
    expect(mock.load).toHaveBeenCalledWith({ ownerId: 'owner', organizationId: 'org' });
    expect(host.querySelector('[aria-label="Recovered review"]')?.textContent).toBe('saved-job');
    expect(mock.fetch).not.toHaveBeenCalled();

    online.mockReturnValue(true);
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    mock.load.mockResolvedValueOnce({ ...saved, job: 'newer-job' });
    await act(async () => button('Close this review').click());
    expect(mock.clear).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Another stock review is now active');
  } finally {
    online.mockRestore();
  }
});

it('ignores a late intake proposal after the current Owner changes', async () => {
  let respond!: (res: Response) => void;
  window.history.replaceState(null, '', '/assistant#inventory');
  await act(async () => root.render(<AssistantPage />));

  mock.fetch.mockImplementationOnce(() => new Promise<Response>(resolve => { respond = resolve; }));
  const textarea = host.querySelector<HTMLTextAreaElement>('#inventory textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      textarea,
      'Rice 4 bags at 100',
    );
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });

  await act(async () => button('Prepare stock draft').click());
  mock.user = { ...mock.user, id: 'other-owner' };
  await act(async () => root.render(<AssistantPage />));
  await act(async () =>
    respond(Response.json({ job: 'old-owner-job', rows: [{ name: 'Rice' }] })),
  );

  expect(mock.create).not.toHaveBeenCalled();
  expect(host.querySelector('[aria-label="Recovered review"]')).toBeNull();
});
