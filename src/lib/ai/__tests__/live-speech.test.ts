// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isLiveSpeechSupported, startLiveSpeech } from '@/lib/ai/live-speech';

describe('live-speech', () => {
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).SpeechRecognition;
    delete (window as unknown as Record<string, unknown>).webkitSpeechRecognition;
    vi.restoreAllMocks();
  });

  it('reports unsupported cleanly and calls onUnsupported when browser SpeechRecognition is missing', () => {
    expect(isLiveSpeechSupported()).toBe(false);
    const onUnsupported = vi.fn();
    const controller = startLiveSpeech({ onUnsupported });

    expect(onUnsupported).toHaveBeenCalledTimes(1);
    expect(controller.isRunning()).toBe(false);
    expect(() => controller.stop()).not.toThrow();
    expect(() => controller.abort()).not.toThrow();
  });

  it('streams interim and deduplicated final segments with en-NG defaults via webkitSpeechRecognition', () => {
    const startSpy = vi.fn();
    const stopSpy = vi.fn();
    const instance = {
      continuous: false,
      interimResults: false,
      lang: '',
      onresult: null as ((e: unknown) => void) | null,
      onerror: null as ((e: unknown) => void) | null,
      onend: null as (() => void) | null,
      start: startSpy,
      stop: stopSpy,
    };

    const FakeRecognition = vi.fn(function () {
      return instance;
    });

    (window as unknown as Record<string, unknown>).webkitSpeechRecognition = FakeRecognition;
    expect(isLiveSpeechSupported()).toBe(true);

    const onInterim = vi.fn();
    const onFinalSegment = vi.fn();
    const onError = vi.fn();

    const controller = startLiveSpeech({
      onInterim,
      onFinalSegment,
      onError,
    });

    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(controller.isRunning()).toBe(true);
    expect(instance.continuous).toBe(true);
    expect(instance.interimResults).toBe(true);
    expect(instance.lang).toBe('en-NG');

    // Interim words arrive
    instance.onresult?.({
      resultIndex: 0,
      results: [{ isFinal: false, length: 1, 0: { transcript: '10 bags of' } }],
    });
    expect(onInterim).toHaveBeenLastCalledWith('10 bags of');
    expect(onFinalSegment).not.toHaveBeenCalled();

    // Finalized segment arrives (plus duplicate re-emit on next resultIndex check)
    instance.onresult?.({
      resultIndex: 0,
      results: [{ isFinal: true, length: 1, 0: { transcript: '10 bags of rice at 65000' } }],
    });
    expect(onFinalSegment).toHaveBeenCalledTimes(1);
    expect(onFinalSegment).toHaveBeenCalledWith('10 bags of rice at 65000');
    expect(onInterim).toHaveBeenLastCalledWith('');

    // Re-receiving index 0 as final should not duplicate onFinalSegment
    instance.onresult?.({
      resultIndex: 0,
      results: [
        { isFinal: true, length: 1, 0: { transcript: '10 bags of rice at 65000' } },
        { isFinal: false, length: 1, 0: { transcript: '5 cartons Milo' } },
      ],
    });
    expect(onFinalSegment).toHaveBeenCalledTimes(1);
    expect(onInterim).toHaveBeenLastCalledWith('5 cartons Milo');

    // Non-fatal no-speech is ignored
    instance.onerror?.({ error: 'no-speech' });
    expect(onError).not.toHaveBeenCalled();

    controller.stop();
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(controller.isRunning()).toBe(false);
  });
});
