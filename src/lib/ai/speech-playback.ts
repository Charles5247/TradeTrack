export type SpeechPlaybackState = 'idle' | 'speaking';

let activeStateCallback: ((state: SpeechPlaybackState) => void) | null = null;

export function isSpeechSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'speechSynthesis' in window &&
    typeof window.speechSynthesis?.speak === 'function' &&
    typeof SpeechSynthesisUtterance !== 'undefined'
  );
}

export function stopSpeech(): void {
  const cb = activeStateCallback;
  activeStateCallback = null;
  if (isSpeechSupported()) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      // Safe no-op when synthesis cannot be cancelled
    }
  }
  cb?.('idle');
}

export function speakText(
  text: string,
  onStateChange?: (state: SpeechPlaybackState) => void,
): boolean {
  stopSpeech();
  const trimmed = text.trim();
  if (!trimmed || !isSpeechSupported()) {
    onStateChange?.('idle');
    return false;
  }

  try {
    const utterance = new SpeechSynthesisUtterance(trimmed);
    utterance.lang = 'en-NG';
    activeStateCallback = onStateChange ?? null;

    const finish = () => {
      if (activeStateCallback === (onStateChange ?? null)) {
        activeStateCallback = null;
      }
      onStateChange?.('idle');
    };

    utterance.onstart = () => {
      onStateChange?.('speaking');
    };
    utterance.onend = finish;
    utterance.onerror = finish;

    onStateChange?.('speaking');
    window.speechSynthesis.speak(utterance);
    return true;
  } catch {
    activeStateCallback = null;
    onStateChange?.('idle');
    return false;
  }
}
