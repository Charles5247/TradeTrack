import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PLAN_ORDER } from '@/lib/ai/entitlement';

const mock = vi.hoisted(() => ({
  context: vi.fn(),
  rpc: vi.fn(),
  from: vi.fn(),
  provider: vi.fn(),
}));

vi.mock('@/lib/auth/api-context', () => ({ apiContext: mock.context }));
vi.mock('@/lib/ai/provider', () => ({ getAIProvider: mock.provider }));

import { POST } from '@/app/api/ai/transcribe/route';

const VALID_WEBM_BYTES = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]);

function makeCountChain(count: number | null, error: unknown = null) {
  const chain = {
    select: vi.fn(),
    eq: vi.fn(),
    gt: vi.fn().mockResolvedValue({ count, error }),
  };
  chain.select.mockReturnValue(chain);
  chain.eq.mockReturnValue(chain);
  return chain;
}

beforeEach(() => {
  vi.resetAllMocks();
  mock.context.mockResolvedValue({
    db: { rpc: mock.rpc, from: mock.from },
    org: 'org-1',
    profile: { id: 'owner-1', organization_id: 'org-1', role: 'business_owner', status: 'active' },
  });
  mock.rpc.mockImplementation(async (name: string) => {
    if (name === 'verify_business_subscription') {
      return { data: { active: true, plan_id: PLAN_ORDER[2], server_time: '2026-12-15T10:00:00Z' }, error: null };
    }
    if (name === 'record_ai_agent_run') {
      return { data: 'run-1', error: null };
    }
    return { data: null, error: null };
  });
  mock.from.mockImplementation(() => makeCountChain(0));
});

function makeJsonRequest(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return new Request('http://localhost/api/ai/transcribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

describe('POST /api/ai/transcribe', () => {
  it('blocks cross-origin requests before authentication', async () => {
    const res = await POST(
      makeJsonRequest(
        { audioDataUrl: 'data:audio/webm;base64,GkXf' },
        { Origin: 'https://evil.example', Host: 'localhost' },
      ),
    );
    expect(res.status).toBe(403);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(mock.context).not.toHaveBeenCalled();
  });

  it('enforces business_owner role, expected account, and AI entitlement', async () => {
    mock.context.mockRejectedValueOnce(new Error('Permission denied'));
    const denied = await POST(makeJsonRequest({ audioDataUrl: 'data:audio/webm;base64,GkXf' }));
    expect(denied.status).toBe(403);
    expect(mock.context).toHaveBeenCalledWith(['business_owner']);

    const accountMismatch = await POST(
      makeJsonRequest(
        { audioDataUrl: 'data:audio/webm;base64,GkXf' },
        { 'X-Track-Expected-Owner': 'other-owner' },
      ),
    );
    expect(accountMismatch.status).toBe(409);
    expect((await accountMismatch.json()).code).toBe('ACCOUNT_CHANGED');

    mock.rpc.mockResolvedValueOnce({
      data: { active: true, plan_id: PLAN_ORDER[0], server_time: '2026-12-15T10:00:00Z' },
      error: null,
    });
    const unentitled = await POST(makeJsonRequest({ audioDataUrl: 'data:audio/webm;base64,GkXf' }));
    expect(unentitled.status).toBe(403);
    expect((await unentitled.json()).code).toBe('AI_ENTITLEMENT_REQUIRED');
  });

  it('rejects spoofed MIME / invalid magic bytes with 400 INVALID_AUDIO before calling provider', async () => {
    const spoofedB64 = Buffer.from('not-webm-payload').toString('base64');
    const res = await POST(
      makeJsonRequest({ audioDataUrl: `data:audio/webm;base64,${spoofedB64}` }),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('INVALID_AUDIO');
    expect(mock.provider).not.toHaveBeenCalled();
  });

  it('enforces 30 transcriptions/hr rate limit via ai_agent_runs', async () => {
    mock.from.mockImplementation(() => makeCountChain(30));
    const b64 = Buffer.from(VALID_WEBM_BYTES).toString('base64');
    const res = await POST(makeJsonRequest({ audioDataUrl: `data:audio/webm;base64,${b64}` }));
    expect(res.status).toBe(429);
    expect((await res.json()).code).toBe('RATE_LIMITED');
    expect(mock.provider).not.toHaveBeenCalled();
  });

  it('transcribes multipart audio, scrubs PII, preserves barcodes, logs run, and never persists audio', async () => {
    const transcribeAudio = vi.fn().mockResolvedValue({
      transcript: 'Add 5 bags Rice 5901234123457 call 0803 123 4567 or mail vendor@shop.ng',
      detectedLanguage: 'pcm',
    });
    mock.provider.mockReturnValue({ name: 'mock', stub: true, transcribeAudio });

    const form = new FormData();
    form.append('audio', new File([VALID_WEBM_BYTES], 'note.webm', { type: 'audio/webm;codecs=opus' }));
    form.append('languageHint', 'pcm');

    const res = await POST(
      new Request('http://localhost/api/ai/transcribe', {
        method: 'POST',
        body: form,
      }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    const body = await res.json();
    expect(body).toMatchObject({
      transcript: 'Add 5 bags Rice 5901234123457 call [phone removed] or mail [email removed]',
      detectedLanguage: 'pcm',
      empty: false,
    });
    expect(typeof body.durationMs).toBe('number');
    expect(transcribeAudio).toHaveBeenCalledWith({
      bytes: expect.any(Uint8Array),
      mimeType: 'audio/webm',
      languageHint: 'pcm',
    });

    // Must record telemetry with intent 'transcribe' and NEVER reserve an ai_jobs row or store audio.
    expect(mock.rpc).not.toHaveBeenCalledWith('reserve_ai_job', expect.anything());
    const runCall = mock.rpc.mock.calls.find(([name]) => name === 'record_ai_agent_run');
    expect(runCall).toBeTruthy();
    expect(runCall?.[1]).toMatchObject({
      p_provider: 'mock',
      p_model: 'mock',
      p_intent: 'transcribe',
      p_outcome: 'completed',
    });
    expect(JSON.stringify(runCall)).not.toContain(Buffer.from(VALID_WEBM_BYTES).toString('base64'));
  });
});
