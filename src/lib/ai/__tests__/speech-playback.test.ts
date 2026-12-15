// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isSpeechSupported, speakText, stopSpeech } from '@/lib/ai/speech-playback';

describe('speech-playback', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns safe no-op false when speechSynthesis is unavailable', () => {
    const originalSpeech = (window as { speechSynthesis?: unknown }).speechSynthesis;
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: undefined,
    });
    const onStateChange = vi.fn();

    expect(isSpeechSupported()).toBe(false);
    expect(speakText('Hello world', onStateChange)).toBe(false);
    expect(onStateChange).toHaveBeenCalledWith('idle');
    expect(() => stopSpeech()).not.toThrow();

    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: originalSpeech,
    });
  });

  it('speaks and cancels cleanly when speechSynthesis is available', () => {
    const speak = vi.fn();
    const cancel = vi.fn();

    class FakeUtterance {
      lang = '';
      onstart: (() => void) | null = null;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(public readonly text: string) {}
    }

    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: { speak, cancel },
    });
    Object.defineProperty(globalThis, 'SpeechSynthesisUtterance', {
      configurable: true,
      value: FakeUtterance,
    });

    const states: string[] = [];
    expect(isSpeechSupported()).toBe(true);
    expect(speakText('Net revenue is 190,000 Naira', (s) => states.push(s))).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(speak).toHaveBeenCalledTimes(1);
    expect(states).toEqual(['speaking']);

    stopSpeech();
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(states).toEqual(['speaking', 'idle']);
  });
});
