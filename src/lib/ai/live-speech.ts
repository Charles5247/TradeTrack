export interface LiveSpeechController {
  stop: () => void;
  abort: () => void;
  isRunning: () => boolean;
}

export interface StartLiveSpeechOptions {
  lang?: string;
  continuous?: boolean;
  interimResults?: boolean;
  autoRestart?: boolean;
  onInterim?: (text: string) => void;
  onFinalSegment?: (text: string) => void;
  onUnsupported?: () => void;
  onError?: (code: string, message: string) => void;
  onEnd?: () => void;
}

interface SpeechAlternativeLike {
  transcript: string;
}

interface SpeechResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex?: number;
  results: ArrayLike<SpeechResultLike>;
}

interface SpeechRecognitionErrorEventLike {
  error?: string;
  message?: string;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort?: () => void;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

function getSpeechRecognitionConstructor(): SpeechRecognitionConstructor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

/**
 * Returns true when browser Web Speech API live captions are supported.
 */
export function isLiveSpeechSupported(): boolean {
  return getSpeechRecognitionConstructor() !== null;
}

function mapSpeechErrorMessage(code: string): string {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Microphone permission is blocked for live captions.';
    case 'audio-capture':
      return 'No microphone was found for live captions.';
    case 'network':
      return 'Live browser captions need a network connection.';
    default:
      return 'Live captions stopped unexpectedly.';
  }
}

/**
 * Starts continuous Nigerian-English (`en-NG`) speech recognition with interim
 * word updates (<500ms) and finalized segment callbacks. Falls back cleanly
 * via `onUnsupported` on Firefox and unsupported environments.
 */
export function startLiveSpeech(options: StartLiveSpeechOptions = {}): LiveSpeechController {
  const Ctor = getSpeechRecognitionConstructor();
  if (!Ctor) {
    options.onUnsupported?.();
    return {
      stop: () => {},
      abort: () => {},
      isRunning: () => false,
    };
  }

  let recognition: SpeechRecognitionLike;
  try {
    recognition = new Ctor();
  } catch {
    options.onUnsupported?.();
    return {
      stop: () => {},
      abort: () => {},
      isRunning: () => false,
    };
  }

  recognition.continuous = options.continuous ?? true;
  recognition.interimResults = options.interimResults ?? true;
  recognition.lang = options.lang ?? 'en-NG';

  let running = true;
  let manuallyStopped = false;
  let lastFinalIndex = -1;
  let fatalError = false;
  let consecutiveRestarts = 0;

  recognition.onresult = (event: SpeechRecognitionEventLike) => {
    consecutiveRestarts = 0;
    const results = event.results;
    const startIdx = typeof event.resultIndex === 'number' ? Math.max(0, event.resultIndex) : 0;
    let interimBuffer = '';

    for (let i = startIdx; i < results.length; i += 1) {
      const result = results[i];
      if (!result || result.length === 0) continue;
      const chunk = (result[0]?.transcript ?? '').trim();
      if (!chunk) continue;

      if (result.isFinal) {
        if (i > lastFinalIndex) {
          lastFinalIndex = i;
          options.onFinalSegment?.(chunk);
        }
      } else {
        interimBuffer = interimBuffer ? `${interimBuffer} ${chunk}` : chunk;
      }
    }

    options.onInterim?.(interimBuffer.trim());
  };

  recognition.onerror = (event: SpeechRecognitionErrorEventLike) => {
    const code = event.error || 'unknown';
    // `no-speech` and `aborted` are non-fatal pauses during continuous dictation.
    if (code === 'no-speech' || (code === 'aborted' && manuallyStopped)) {
      return;
    }
    if (code === 'not-allowed' || code === 'service-not-allowed' || code === 'audio-capture') {
      fatalError = true;
      running = false;
    }
    options.onError?.(code, event.message || mapSpeechErrorMessage(code));
  };

  recognition.onend = () => {
    if (!manuallyStopped && options.autoRestart && !fatalError && consecutiveRestarts < 5) {
      consecutiveRestarts += 1;
      lastFinalIndex = -1;
      try {
        recognition.start();
        return;
      } catch {
        // Fall through to mark stopped
      }
    }
    running = false;
    options.onEnd?.();
  };

  try {
    recognition.start();
  } catch (cause) {
    running = false;
    options.onError?.(
      'start-failed',
      cause instanceof Error ? cause.message : 'Could not start live speech recognition.',
    );
    return {
      stop: () => {},
      abort: () => {},
      isRunning: () => false,
    };
  }

  return {
    stop() {
      if (manuallyStopped) return;
      manuallyStopped = true;
      running = false;
      try {
        recognition.stop();
      } catch {
        // Ignore already-stopped errors
      }
    },
    abort() {
      if (manuallyStopped) return;
      manuallyStopped = true;
      running = false;
      try {
        if (typeof recognition.abort === 'function') {
          recognition.abort();
        } else {
          recognition.stop();
        }
      } catch {
        // Ignore already-aborted errors
      }
    },
    isRunning() {
      return running;
    },
  };
}
