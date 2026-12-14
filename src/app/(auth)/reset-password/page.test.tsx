// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  exchangeCodeForSession: vi.fn(),
  getSession: vi.fn(),
  verifyOtp: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock('@/components/layout/auth-shell', () => ({ AuthShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ auth: {
    ...mocks,
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }),
  } }),
}));
import ResetPasswordPage from './page';

afterEach(() => {
  vi.clearAllMocks();
  window.history.replaceState({}, '', '/');
});

it('exchanges a recovery code even when another account already has a session', async () => {
  window.history.replaceState({}, '', '/reset-password?code=recovery-code');
  mocks.getSession.mockResolvedValue({ data: { session: { access_token: 'old-account' } }, error: null });
  mocks.exchangeCodeForSession.mockResolvedValue({ data: { session: { access_token: 'recovered-account' } }, error: null });
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => { root.render(<ResetPasswordPage />); });
  expect(mocks.exchangeCodeForSession).toHaveBeenCalledWith('recovery-code');
  expect(mocks.getSession).not.toHaveBeenCalled();
  expect(container.textContent).toContain('Set a new password');
  await act(async () => root.unmount());
});

it('verifies a token hash from a cross-device recovery email', async () => {
  window.history.replaceState({}, '', '/reset-password?token_hash=hash-value&type=recovery');
  mocks.verifyOtp.mockResolvedValue({ data: { session: { access_token: 'recovered-account' } }, error: null });
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => { root.render(<ResetPasswordPage />); });
  expect(mocks.verifyOtp).toHaveBeenCalledWith({ token_hash: 'hash-value', type: 'recovery' });
  expect(mocks.getSession).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});
