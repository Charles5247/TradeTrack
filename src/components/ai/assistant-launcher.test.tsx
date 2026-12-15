// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  role: 'business_owner',
  pathname: '/inventory',
  id: 'owner',
  organization_id: 'org',
  status: 'active',
  load: vi.fn(),
  create: vi.fn(),
  panelOpen: false,
  listeners: new Set<() => void>(),
  setPanelOpen(open: boolean) {
    state.panelOpen = open;
    state.listeners.forEach(listener => listener());
  },
}));
vi.mock('@/store', async () => {
  const ReactMod = await import('react');
  return {
    useAuthStore: Object.assign(
      (pick: (value: { user: typeof state }) => unknown) => pick({ user: state }),
      { getState: () => ({ user: state }) },
    ),
    useUIStore: (pick: (value: { assistantPanelOpen: boolean; setAssistantPanelOpen: (open: boolean) => void }) => unknown) => {
      const [, forceUpdate] = ReactMod.useReducer((value: number) => value + 1, 0);
      ReactMod.useEffect(() => {
        state.listeners.add(forceUpdate);
        return () => { state.listeners.delete(forceUpdate); };
      }, []);
      return pick({ assistantPanelOpen: state.panelOpen, setAssistantPanelOpen: state.setPanelOpen });
    },
  };
});
vi.mock('@/lib/ai/stock-review-draft', () => ({ loadStockReview: state.load, createStockReview: state.create }));
vi.mock('next/navigation', () => ({ usePathname: () => state.pathname }));
vi.mock('@/i18n/text', () => ({ useCopy: () => (value: string) => value }));
vi.mock('@/components/ai/voice-recorder', () => ({
  VoiceRecorder: ({
    disabled,
    isOnline,
    onTranscriptReady,
    onQueuedOffline,
  }: {
    disabled?: boolean;
    isOnline: boolean;
    onTranscriptReady: (r: { transcript: string; detectedLanguage: 'en'; durationMs: number }) => void;
    onQueuedOffline?: (id: string) => void;
  }) => (
    <div data-testid="launcher-voice-recorder">
      <button
        type="button"
        disabled={disabled}
        onClick={() => {
          if (!isOnline) {
            onQueuedOffline?.('offline-voice-1');
          } else {
            onTranscriptReady({
              transcript: 'How much did we sell today?',
              detectedLanguage: 'en',
              durationMs: 2200,
            });
          }
        }}
      >
        Simulate voice note
      </button>
    </div>
  ),
}));
import { AssistantLauncher } from './assistant-launcher';

beforeEach(() => {
  Object.assign(state, { role: 'business_owner', pathname: '/inventory', id: 'owner', organization_id: 'org', status: 'active' });
  state.panelOpen = false;
  state.load.mockReset(); state.create.mockReset(); window.localStorage.clear();
});

it('keeps the saved review link available offline and restores launcher focus on Escape', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(() => root.render(<AssistantLauncher />));
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    await act(() => trigger.click());
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Close assistant');
    const draftLink = host.querySelector('a[href="/assistant#inventory"]');
    expect(draftLink?.textContent).toBe('Open a saved stock review');
    expect(Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'Prepare and review stock')?.disabled).toBe(true);
    expect(state.load).not.toHaveBeenCalled();
    await act(() => document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  } finally { await act(() => root.unmount()); host.remove(); online.mockRestore(); }
});

it('opens a contextual floating assistant for the owner only', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    state.role = 'admin';
    await act(() => root.render(<AssistantLauncher />));
    expect(host.querySelector('button')).toBeNull();
    state.role = 'business_owner';
    await act(() => root.render(<AssistantLauncher />));
    await act(() => host.querySelector('button')!.click());
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain('Prepare stock from this area');
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain('Inventory');
    expect(host.querySelector('textarea[aria-label="Paste a stock list"]')).not.toBeNull();
    expect(Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'Prepare and review stock')?.hasAttribute('disabled')).toBe(true);
    expect(host.querySelector('a[href="/assistant#inventory"]')).not.toBeNull();
    expect(host.querySelector('button[aria-expanded]')?.className).toContain('size-12');
    state.pathname = '/pos';
    await act(() => root.render(<AssistantLauncher />));
    expect(host.querySelector('div')?.className).toContain('hidden lg:flex');
  } finally { await act(() => root.unmount()); }
});

it('keeps an existing review and does not generate another job from the launcher', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  state.role = 'business_owner'; state.pathname = '/inventory'; state.load.mockResolvedValue({ job: 'existing-job' });
  const request = vi.fn(); vi.stubGlobal('fetch', request);
  const host = document.createElement('div'); const root = createRoot(host);
  try {
    await act(() => root.render(<AssistantLauncher />));
    await act(() => host.querySelector('button')!.click());
    const input = host.querySelector<HTMLTextAreaElement>('textarea')!;
    await act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Rice 4'); input.dispatchEvent(new Event('input', { bubbles: true })); });
    await act(async () => Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'Prepare and review stock')!.click());
    expect(state.load).toHaveBeenCalledWith({ ownerId: 'owner', organizationId: 'org' });
    expect(request).not.toHaveBeenCalled();
    expect(host.textContent).toContain('An unfinished stock review is already open');
    expect(input.value).toBe('Rice 4');
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

it.each(['role', 'status'] as const)('does not adopt a generated job after the current Owner %s changes', async field => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  state.load.mockResolvedValue(null);
  const request = vi.fn<typeof fetch>(async () => {
    state[field] = field === 'role' ? 'cashier' : 'suspended';
    return Response.json({ job: 'old-owner-job', rows: [{ name: 'Rice' }] });
  });
  vi.stubGlobal('fetch', request);
  const host = document.createElement('div'); const root = createRoot(host);
  try {
    await act(() => root.render(<AssistantLauncher />));
    await act(() => host.querySelector('button')!.click());
    const input = host.querySelector<HTMLTextAreaElement>('textarea')!;
    await act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Rice 4'); input.dispatchEvent(new Event('input', { bubbles: true })); });
    await act(async () => Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'Prepare and review stock')!.click());
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][1]).toMatchObject({ headers: {
      'X-Track-Expected-Owner': 'owner', 'X-Track-Expected-Organization': 'org',
    } });
    expect(window.localStorage.getItem('trackasuwa.ai.stockJob')).toBeNull();
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

it('hides floating launcher on /assistant and coordinates mobile header docking with 16px textarea', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const headerTrigger = document.createElement('button');
  headerTrigger.type = 'button';
  headerTrigger.setAttribute('data-assistant-header-trigger', '');
  document.body.append(headerTrigger, host);
  const root = createRoot(host);
  const matchMediaMock = vi.fn().mockReturnValue({ matches: false });
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: matchMediaMock });
  try {
    state.pathname = '/assistant';
    state.panelOpen = true;
    await act(() => root.render(<AssistantLauncher />));
    expect(host.innerHTML).toBe('');
    expect(state.panelOpen).toBe(false);

    state.pathname = '/inventory';
    await act(() => root.render(<AssistantLauncher />));
    const floatingTrigger = host.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    expect(floatingTrigger.className).toContain('hidden lg:flex');

    await act(async () => { state.setPanelOpen(true); });
    const dialog = host.querySelector('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    const textarea = dialog.querySelector('textarea')!;
    expect(textarea.className).toContain('text-base md:text-sm');

    await act(() => dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(headerTrigger);
  } finally {
    await act(() => root.unmount());
    headerTrigger.remove();
    host.remove();
  }
});

it('sends quick question & voice note with pageContext and updates Open in full workspace link', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  state.pathname = '/sales';
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      conversationId: '00000000-0000-4000-8000-000000000123',
      assistantMessageId: '00000000-0000-4000-8000-000000000124',
      reply: 'Today sales total ₦45,000 across 6 receipts.',
      intent: 'analytics',
      activeCanvas: { type: 'analytics', preset: '7d', warehouseId: 'all' },
      steps: [],
      telemetry: {
        stepCount: 1,
        toolsCalled: ['get_sales_analytics'],
        inputTokens: 100,
        outputTokens: 50,
        thoughtTokens: 0,
        estimatedCostUsd: 0.001,
        latencyMs: 120,
        outcome: 'completed',
      },
    }),
  );
  vi.stubGlobal('fetch', fetchMock);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(() => root.render(<AssistantLauncher />));
    await act(() => host.querySelector('button')!.click());
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain('Sales history');
    expect(host.querySelector('a[href="/assistant"]')?.textContent).toContain('Open in full workspace');

    const voiceBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent === 'Simulate voice note')!;
    await act(async () => voiceBtn.click());

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/ai/chat',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'X-Track-Expected-Owner': 'owner',
          'X-Track-Expected-Organization': 'org',
        }),
      }),
    );
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body).toMatchObject({
      message: 'How much did we sell today?',
      inputMode: 'voice',
      pageContext: { route: '/sales' },
    });
    expect(host.textContent).toContain('Today sales total ₦45,000');
    expect(
      host.querySelector('a[href="/assistant?conversationId=00000000-0000-4000-8000-000000000123"]'),
    ).not.toBeNull();
  } finally {
    await act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
