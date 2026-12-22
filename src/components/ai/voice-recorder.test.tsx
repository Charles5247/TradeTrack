// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearOfflineVoiceDrafts, hasPendingOfflineVoiceDrafts } from '@/lib/ai/audio-capture';
import { VoiceRecorder } from './voice-recorder';

class FakeMediaRecorder {
  static isTypeSupported = vi.fn((mime: string): boolean => mime === 'audio/webm;codecs=opus');
  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(_stream: MediaStream, options?: { mimeType?: string }) {
    this.mimeType = options?.mimeType || 'audio/webm';
  }

  start() {
    this.state = 'recording';
  }

  pause() {
    this.state = 'paused';
  }

  resume() {
    this.state = 'recording';
  }

  stop() {
    this.state = 'inactive';
    const chunk = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f])], {
      type: this.mimeType,
    });
    this.ondataavailable?.({ data: chunk });
    this.onstop?.();
  }
}

const SCOPE = { ownerId: 'owner-1', organizationId: 'org-1' };

describe('VoiceRecorder', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let stopTrackSpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    await clearOfflineVoiceDrafts();
    stopTrackSpy = vi.fn();

    Object.defineProperty(globalThis, 'MediaRecorder', {
      configurable: true,
      writable: true,
      value: FakeMediaRecorder,
    });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: stopTrackSpy }],
        }),
      },
    });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockReturnValue({
        matches: true,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    });

    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
    await clearOfflineVoiceDrafts();
  });

  it('records, pauses/resumes, transcribes, allows transcript editing, and enforces >=44px targets', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          transcript: 'Add 5 bags of Rice',
          detectedLanguage: 'en',
          durationMs: 1200,
          empty: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const onTranscriptReady = vi.fn();

    await act(async () => {
      root.render(
        <VoiceRecorder
          isOnline={true}
          scope={SCOPE}
          onTranscriptReady={onTranscriptReady}
        />,
      );
    });

    const startBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Start voice recording"]');
    expect(startBtn).not.toBeNull();
    expect(startBtn!.className).toContain('min-h-11');

    await act(async () => {
      startBtn!.click();
    });

    // Recording pill with 20 waveform bars, timer, pause, cancel, and stop
    expect(host.querySelectorAll('[data-testid="voice-waveform"] > span')).toHaveLength(20);
    expect(host.textContent).toContain('/ 1:30');

    const pauseBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Pause recording"]');
    expect(pauseBtn).not.toBeNull();
    await act(async () => {
      pauseBtn!.click();
    });
    expect(host.textContent).toContain('Paused');

    const resumeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Resume recording"]');
    await act(async () => {
      resumeBtn!.click();
    });

    const stopBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Stop and transcribe"]');
    await act(async () => {
      stopBtn!.click();
    });

    expect(stopTrackSpy).toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/ai/transcribe',
      expect.objectContaining({
        method: 'POST',
        headers: {
          'X-Track-Expected-Owner': SCOPE.ownerId,
          'X-Track-Expected-Organization': SCOPE.organizationId,
        },
      }),
    );

    const textarea = host.querySelector<HTMLTextAreaElement>('#voice-transcript-review');
    expect(textarea?.value).toBe('Add 5 bags of Rice');
    expect(textarea?.className).toContain('text-base');

    const sendBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Send'),
    );
    expect(sendBtn).toBeDefined();
    await act(async () => {
      sendBtn!.click();
    });

    expect(onTranscriptReady).toHaveBeenCalledWith({
      transcript: 'Add 5 bags of Rice',
      detectedLanguage: 'en',
      durationMs: expect.any(Number),
    });
  });

  it('queues voice notes in IndexedDB when offline and exposes pending draft bridge helpers', async () => {
    const onQueuedOffline = vi.fn();
    const fetchMock = vi.spyOn(globalThis, 'fetch');

    await act(async () => {
      root.render(
        <VoiceRecorder
          isOnline={false}
          scope={SCOPE}
          onTranscriptReady={vi.fn()}
          onQueuedOffline={onQueuedOffline}
        />,
      );
    });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="Start voice recording"]')!.click();
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="Stop and transcribe"]')!.click();
      await vi.waitFor(() => {
        expect(onQueuedOffline).toHaveBeenCalledTimes(1);
      });
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Saved on this device');
    expect(await hasPendingOfflineVoiceDrafts(SCOPE)).toBe(true);

    await clearOfflineVoiceDrafts(SCOPE);
    expect(await hasPendingOfflineVoiceDrafts(SCOPE)).toBe(false);
  });

  it('shows a helpful fallback message when microphone permission is denied', async () => {
    (navigator.mediaDevices.getUserMedia as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }),
    );
    const onError = vi.fn();

    await act(async () => {
      root.render(
        <VoiceRecorder
          isOnline={true}
          scope={SCOPE}
          onTranscriptReady={vi.fn()}
          onError={onError}
        />,
      );
    });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="Start voice recording"]')!.click();
    });

    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Microphone permission');
    expect(onError).toHaveBeenCalled();
  });

  it('sends voice-note.wav when mimeType is audio/wav and displays live browser captions during recording', async () => {
    class WavMediaRecorder extends FakeMediaRecorder {
      static override isTypeSupported = vi.fn((): boolean => false);
      constructor(stream: MediaStream) {
        super(stream, { mimeType: 'audio/wav' });
        this.mimeType = 'audio/wav';
      }
    }
    Object.defineProperty(globalThis, 'MediaRecorder', {
      configurable: true,
      writable: true,
      value: WavMediaRecorder,
    });

    const recInstance = {
      onresult: null as ((e: unknown) => void) | null,
      onerror: null as ((e: unknown) => void) | null,
      onend: null as (() => void) | null,
      start: vi.fn(),
      stop: vi.fn(),
    };
    const FakeSpeechRecognition = vi.fn(function () {
      return recInstance;
    });
    (window as unknown as Record<string, unknown>).SpeechRecognition = FakeSpeechRecognition;

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          transcript: 'Add 10 bags of rice',
          detectedLanguage: 'en',
          durationMs: 1400,
          empty: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    try {
      await act(async () => {
        root.render(
          <VoiceRecorder
            isOnline={true}
            scope={SCOPE}
            onTranscriptReady={vi.fn()}
          />,
        );
      });

      await act(async () => {
        host.querySelector<HTMLButtonElement>('button[aria-label="Start voice recording"]')!.click();
      });

      await act(async () => {
        recInstance?.onresult?.({
          resultIndex: 0,
          results: [{ isFinal: false, length: 1, 0: { transcript: 'Add 10 bags' } }],
        });
      });

      expect(host.querySelector('[data-testid="voice-live-captions"]')?.textContent).toContain(
        'Add 10 bags',
      );

      await act(async () => {
        host.querySelector<HTMLButtonElement>('button[aria-label="Stop and transcribe"]')!.click();
      });

      const [, init] = fetchMock.mock.calls[0];
      const formData = init?.body as FormData;
      const uploaded = formData.get('audio') as File;
      expect(uploaded).toBeInstanceOf(File);
      expect(uploaded.name).toBe('voice-note.wav');
    } finally {
      delete (window as unknown as Record<string, unknown>).SpeechRecognition;
    }
  });
});
