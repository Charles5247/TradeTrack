'use client';

import * as React from 'react';
import {
  Check,
  Loader2,
  Mic,
  Pause,
  Play,
  RotateCcw,
  Send,
  WifiOff,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils/cn';
import {
  MAX_AUDIO_DURATION_MS,
  dataUrlToBlob,
  isAudioCaptureSupported,
  listOfflineVoiceDrafts,
  removeOfflineVoiceDraft,
  saveOfflineVoiceDraft,
  startAudioCapture,
  type AudioAutoStopReason,
  type AudioCaptureSession,
  type OfflineVoiceDraft,
} from '@/lib/ai/audio-capture';
import {
  isLiveSpeechSupported,
  startLiveSpeech,
  type LiveSpeechController,
} from '@/lib/ai/live-speech';
import { VoiceOrb } from '@/components/ai/voice-orb';
import { transcribeResponseSchema, type DetectedAudioLanguage } from '@/lib/ai/transcribe-contract';

export interface VoiceRecorderHandle {
  start: () => void;
}

export interface VoiceRecorderProps {
  disabled?: boolean;
  isOnline: boolean;
  scope: { ownerId: string; organizationId: string };
  languageHint?: 'en' | 'pcm' | 'ha' | 'auto';
  hideIdleMic?: boolean;
  onTranscriptReady: (result: {
    transcript: string;
    detectedLanguage: 'en' | 'pcm' | 'ha' | 'mixed' | 'unknown';
    durationMs: number;
  }) => void;
  onQueuedOffline?: (draftId: string) => void;
  onError?: (message: string) => void;
  composerLeading?: React.ReactNode;
  composerTrailing?: React.ReactNode;
}

type RecorderPhase =
  | 'idle'
  | 'recording'
  | 'paused'
  | 'transcribing'
  | 'reviewing_transcript';

const BAR_COUNT = 20;
const STATIC_LEVELS = Array.from({ length: BAR_COUNT }, (_, idx) => {
  const wave = [0.24, 0.42, 0.65, 0.5, 0.78, 0.36, 0.58, 0.84, 0.45, 0.62];
  return wave[idx % wave.length];
});

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function mapMicrophoneError(err: unknown): string {
  const name = (err as { name?: string })?.name ?? '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'Microphone permission was denied. Allow microphone access in your browser settings or type your message instead.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No microphone was found on this device. Type your message instead.';
  }
  if (name === 'NotSupportedError') {
    return 'Voice recording is not supported in this browser. Type your message instead.';
  }
  return err instanceof Error && err.message
    ? err.message
    : 'Could not start voice recording. Try again or type your message.';
}

const subscribeNoop = () => () => {};

function subscribeReducedMotion(onStoreChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
  mql.addEventListener?.('change', onStoreChange);
  return () => mql.removeEventListener?.('change', onStoreChange);
}

function getReducedMotionSnapshot(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export const VoiceRecorder = React.forwardRef<VoiceRecorderHandle, VoiceRecorderProps>(
  function VoiceRecorder(
    {
      disabled = false,
      isOnline,
      scope,
      languageHint = 'auto',
      hideIdleMic = false,
      onTranscriptReady,
      onQueuedOffline,
      onError,
      composerLeading,
      composerTrailing,
    },
    ref,
  ) {
  const [phase, setPhase] = React.useState<RecorderPhase>('idle');
  const supported = React.useSyncExternalStore(subscribeNoop, isAudioCaptureSupported, () => true);
  const reducedMotion = React.useSyncExternalStore(
    subscribeReducedMotion,
    getReducedMotionSnapshot,
    () => false,
  );
  const [elapsedMs, setElapsedMs] = React.useState(0);
  const [levels, setLevels] = React.useState<number[]>(() => Array.from({ length: BAR_COUNT }, () => 0.16));
  const [liveInterim, setLiveInterim] = React.useState('');
  const [liveFinals, setLiveFinals] = React.useState<string[]>([]);
  const [transcript, setTranscript] = React.useState('');
  const [detectedLanguage, setDetectedLanguage] = React.useState<DetectedAudioLanguage>('unknown');
  const [recordedDurationMs, setRecordedDurationMs] = React.useState(0);
  const [statusMessage, setStatusMessage] = React.useState<string | null>(null);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [pendingDrafts, setPendingDrafts] = React.useState<OfflineVoiceDraft[]>([]);
  const [activeDraftId, setActiveDraftId] = React.useState<string | null>(null);

  const sessionRef = React.useRef<AudioCaptureSession | null>(null);
  const liveSpeechRef = React.useRef<LiveSpeechController | null>(null);
  const rafRef = React.useRef<number | null>(null);
  const timerRef = React.useRef<ReturnType<typeof setInterval> | null>(null);
  const isOnlineRef = React.useRef(isOnline);
  const scopeRef = React.useRef(scope);
  const languageHintRef = React.useRef(languageHint);
  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);

  React.useEffect(() => {
    isOnlineRef.current = isOnline;
    scopeRef.current = scope;
    languageHintRef.current = languageHint;
  }, [isOnline, scope, languageHint]);

  const stopLiveCaptions = React.useCallback(() => {
    liveSpeechRef.current?.stop();
    liveSpeechRef.current = null;
  }, []);

  const startLiveCaptions = React.useCallback(() => {
    stopLiveCaptions();
    if (!isOnlineRef.current || !isLiveSpeechSupported()) return;
    const lang = languageHintRef.current === 'ha' ? 'ha-NG' : 'en-NG';
    liveSpeechRef.current = startLiveSpeech({
      lang,
      continuous: true,
      interimResults: true,
      autoRestart: true,
      onInterim: (text) => setLiveInterim(text),
      onFinalSegment: (text) => {
        if (text) {
          setLiveFinals((prev) => [...prev, text]);
          setLiveInterim('');
        }
      },
    });
  }, [stopLiveCaptions]);

  const stopLoops = React.useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (timerRef.current !== null) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const refreshPendingDrafts = React.useCallback(async () => {
    const drafts = await listOfflineVoiceDrafts(scopeRef.current);
    setPendingDrafts(drafts);
  }, []);

  React.useEffect(() => {
    let active = true;
    void listOfflineVoiceDrafts(scope).then((drafts) => {
      if (active) setPendingDrafts(drafts);
    });
    return () => {
      active = false;
    };
  }, [scope.ownerId, scope.organizationId, isOnline, scope]);

  React.useEffect(() => {
    return () => {
      stopLoops();
      stopLiveCaptions();
      sessionRef.current?.cancel();
      sessionRef.current = null;
    };
  }, [stopLiveCaptions, stopLoops]);

  const transcribeBlob = React.useCallback(
    async (blob: Blob, mimeType: string, durationMs: number, queuedDraftId?: string) => {
      setPhase('transcribing');
      setErrorMessage(null);
      setStatusMessage(null);

      if (!isOnlineRef.current) {
        try {
          const saved = await saveOfflineVoiceDraft(scopeRef.current, {
            blob,
            mimeType,
            durationMs,
            languageHint: languageHintRef.current,
          });
          setStatusMessage('Saved on this device — will transcribe when online');
          setPhase('idle');
          await refreshPendingDrafts();
          onQueuedOffline?.(saved.id);
        } catch {
          const msg = 'Could not save voice recording offline.';
          setErrorMessage(msg);
          setPhase('idle');
          onError?.(msg);
        }
        return;
      }

      try {
        const formData = new FormData();
        const lowerMime = mimeType.toLowerCase();
        const ext = lowerMime.includes('wav')
          ? 'wav'
          : lowerMime.includes('mp4') || lowerMime.includes('m4a')
            ? 'm4a'
            : lowerMime.includes('ogg')
              ? 'ogg'
              : lowerMime.includes('mpeg') || lowerMime.includes('mp3')
                ? 'mp3'
                : 'webm';
        formData.append('audio', new File([blob], `voice-note.${ext}`, { type: mimeType }));
        formData.append('languageHint', languageHintRef.current);

        const response = await fetch('/api/ai/transcribe', {
          method: 'POST',
          headers: {
            'X-Track-Expected-Owner': scopeRef.current.ownerId,
            'X-Track-Expected-Organization': scopeRef.current.organizationId,
          },
          body: formData,
        });

        const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
        if (!response.ok) {
          const serverError =
            data && typeof data.error === 'string'
              ? data.error
              : 'Could not transcribe voice note. Try again or type instead.';
          throw new Error(serverError);
        }

        const parsed = transcribeResponseSchema.safeParse(data);
        if (!parsed.success) {
          throw new Error('Unexpected transcription response. Try recording again.');
        }

        if (queuedDraftId) {
          await removeOfflineVoiceDraft(scopeRef.current, queuedDraftId);
          await refreshPendingDrafts();
        }

        if (parsed.data.empty || !parsed.data.transcript.trim()) {
          setStatusMessage('Nothing clear was heard. Try recording closer to the mic or type instead.');
          setPhase('idle');
          return;
        }

        setTranscript(parsed.data.transcript);
        setDetectedLanguage(parsed.data.detectedLanguage);
        setRecordedDurationMs(durationMs || parsed.data.durationMs);
        setActiveDraftId(null);
        setPhase('reviewing_transcript');
      } catch (err) {
        if (!isOnlineRef.current || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
          try {
            const saved = await saveOfflineVoiceDraft(scopeRef.current, {
              blob,
              mimeType,
              durationMs,
              languageHint: languageHintRef.current,
            });
            setStatusMessage('Saved on this device — will transcribe when online');
            setPhase('idle');
            await refreshPendingDrafts();
            onQueuedOffline?.(saved.id);
            return;
          } catch {
            // Fall through to normal error display
          }
        }
        const msg = err instanceof Error ? err.message : 'Transcription failed.';
        setErrorMessage(msg);
        setPhase('idle');
        onError?.(msg);
      }
    },
    [onError, onQueuedOffline, refreshPendingDrafts],
  );

  const handleAutoStop = React.useCallback(
    (result: { blob: Blob; mimeType: string; durationMs: number; autoStopReason?: AudioAutoStopReason }) => {
      stopLoops();
      stopLiveCaptions();
      sessionRef.current = null;
      const reasonText =
        result.autoStopReason === 'size'
          ? 'Reached 1.8 MB recording limit — transcribing now.'
          : 'Reached 1:30 recording limit — transcribing now.';
      setStatusMessage(reasonText);
      void transcribeBlob(result.blob, result.mimeType, result.durationMs);
    },
    [stopLiveCaptions, stopLoops, transcribeBlob],
  );

  const startMeterLoops = React.useCallback(
    (session: AudioCaptureSession) => {
      stopLoops();
      timerRef.current = setInterval(() => {
        setElapsedMs(session.getElapsedMs());
      }, 200);

      if (reducedMotion) {
        setLevels(STATIC_LEVELS);
        return;
      }

      const tick = () => {
        const raw = session.sampleLevels(BAR_COUNT);
        setLevels(raw.map((v, i) => Math.max(0.14, Math.min(1, v || STATIC_LEVELS[i] * 0.25))));
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    },
    [reducedMotion, stopLoops],
  );

  const handleStart = React.useCallback(async () => {
    if (disabled) return;
    setErrorMessage(null);
    setStatusMessage(null);
    setLiveInterim('');
    setLiveFinals([]);

    if (!isAudioCaptureSupported()) {
      const msg = 'Voice recording is not supported in this browser. Type your message instead.';
      setErrorMessage(msg);
      onError?.(msg);
      return;
    }

    try {
      const session = await startAudioCapture({
        onAutoStop: handleAutoStop,
        onError: (err) => {
          stopLoops();
          stopLiveCaptions();
          sessionRef.current = null;
          setPhase('idle');
          const msg = mapMicrophoneError(err);
          setErrorMessage(msg);
          onError?.(msg);
        },
      });
      sessionRef.current = session;
      setElapsedMs(0);
      setPhase('recording');
      startMeterLoops(session);
      startLiveCaptions();
    } catch (err) {
      const msg = mapMicrophoneError(err);
      setErrorMessage(msg);
      setPhase('idle');
      onError?.(msg);
    }
  }, [disabled, handleAutoStop, onError, startLiveCaptions, startMeterLoops, stopLiveCaptions, stopLoops]);

  React.useImperativeHandle(
    ref,
    () => ({
      start: () => {
        void handleStart();
      },
    }),
    [handleStart],
  );

  const handlePauseResume = () => {
    const session = sessionRef.current;
    if (!session) return;
    if (phase === 'recording') {
      session.pause();
      stopLoops();
      stopLiveCaptions();
      setElapsedMs(session.getElapsedMs());
      setLevels(STATIC_LEVELS.map((v) => v * 0.35));
      setPhase('paused');
    } else if (phase === 'paused') {
      session.resume();
      setPhase('recording');
      startMeterLoops(session);
      startLiveCaptions();
    }
  };

  const handleCancelRecording = () => {
    stopLoops();
    stopLiveCaptions();
    sessionRef.current?.cancel();
    sessionRef.current = null;
    setElapsedMs(0);
    setLiveInterim('');
    setLiveFinals([]);
    setPhase('idle');
  };

  const handleStopAndTranscribe = async () => {
    const session = sessionRef.current;
    if (!session) return;
    stopLoops();
    stopLiveCaptions();
    sessionRef.current = null;
    try {
      const result = await session.stop();
      if (result.autoStopReason) {
        // Handled by onAutoStop callback
        return;
      }
      if (result.blob.size === 0) {
        setStatusMessage('Recording was empty. Try speaking after tapping the microphone.');
        setPhase('idle');
        return;
      }
      await transcribeBlob(result.blob, result.mimeType, result.durationMs);
    } catch (err) {
      const msg = mapMicrophoneError(err);
      setErrorMessage(msg);
      setPhase('idle');
      onError?.(msg);
    }
  };

  const handleTranscribeQueuedDraft = async (draft: OfflineVoiceDraft) => {
    setActiveDraftId(draft.id);
    const blob = dataUrlToBlob(draft.audioDataUrl, draft.mimeType);
    await transcribeBlob(blob, draft.mimeType, draft.durationMs, draft.id);
  };

  const handleDiscardQueuedDraft = async (draftId: string) => {
    await removeOfflineVoiceDraft(scopeRef.current, draftId);
    await refreshPendingDrafts();
  };

  const handleSendTranscript = () => {
    const trimmed = transcript.trim();
    if (!trimmed) return;
    onTranscriptReady({
      transcript: trimmed,
      detectedLanguage,
      durationMs: recordedDurationMs,
    });
    setTranscript('');
    setStatusMessage(null);
    setErrorMessage(null);
    setPhase('idle');
  };

  const handleRerecord = () => {
    setTranscript('');
    setStatusMessage(null);
    setErrorMessage(null);
    setPhase('idle');
    void handleStart();
  };

  const handleDiscardTranscript = () => {
    setTranscript('');
    setStatusMessage(null);
    setErrorMessage(null);
    setPhase('idle');
  };

  const hasInlineComposer = Boolean(composerLeading || composerTrailing);
  const avgLevel = levels.reduce((sum, val) => sum + val, 0) / Math.max(1, levels.length);
  const liveCaptionText = [...liveFinals, liveInterim].filter(Boolean).join(' ').trim();

  const micButton = (
    <Button
      type="button"
      variant="outline"
      size="icon-lg"
      disabled={disabled || !supported}
      onClick={() => void handleStart()}
      aria-label="Start voice recording"
      title={
        !supported
          ? 'Voice recording is unavailable in this browser'
          : isOnline
            ? 'Record voice note'
            : 'Record offline voice note'
      }
      className="min-h-11 min-w-11 shrink-0 rounded-full border-[var(--c-border)] bg-[var(--c-surface)] text-[var(--c-text)] hover:bg-[var(--c-surfaceAlt)]"
    >
      <Mic className="h-4 w-4" aria-hidden="true" />
    </Button>
  );

  return (
    <div className="flex flex-col gap-2" data-testid="voice-recorder">
      {phase === 'idle' && !hasInlineComposer && !hideIdleMic && (
        <div className="flex flex-wrap items-center gap-2">
          {micButton}
          {!supported && (
            <span className="text-xs text-[var(--c-textMuted)]">
              Voice capture unavailable in this browser — type instead.
            </span>
          )}
        </div>
      )}

      {(phase === 'recording' || phase === 'paused') && (
        <div
          role="region"
          aria-label="Voice recording in progress"
          className="flex flex-col gap-2 rounded-2xl border border-[var(--c-border)] bg-[var(--c-surface)] px-3 py-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <VoiceOrb
                size={28}
                state={phase === 'paused' ? 'muted' : 'listening'}
                level={avgLevel}
                palette="cobalt"
              />
              <span
                aria-hidden="true"
                className={cn(
                  'h-2.5 w-2.5 shrink-0 rounded-full',
                  phase === 'recording' ? 'bg-[var(--c-danger)]' : 'bg-[var(--c-warn)]',
                  phase === 'recording' && !reducedMotion && 'animate-pulse',
                )}
              />
              <div
                aria-hidden="true"
                className="flex h-7 items-center gap-0.5 overflow-hidden"
                data-testid="voice-waveform"
              >
                {levels.map((level, index) => (
                  <span
                    key={index}
                    className={cn(
                      'w-1 rounded-full bg-[var(--c-primary)]',
                      !reducedMotion && 'transition-[height] duration-100',
                    )}
                    style={{ height: `${Math.round(Math.max(0.16, level) * 24)}px` }}
                  />
                ))}
              </div>
              <span className="tt-tabular text-xs font-medium text-[var(--c-text)] whitespace-nowrap">
                {formatDuration(elapsedMs)} / {formatDuration(MAX_AUDIO_DURATION_MS)}
              </span>
              {phase === 'paused' && (
                <span className="text-xs font-medium text-[var(--c-warn-ink)]">Paused</span>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="icon-lg"
                onClick={handlePauseResume}
                aria-label={phase === 'recording' ? 'Pause recording' : 'Resume recording'}
                className="min-h-11 min-w-11 rounded-full"
              >
                {phase === 'recording' ? (
                  <Pause className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Play className="h-4 w-4" aria-hidden="true" />
                )}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-lg"
                onClick={handleCancelRecording}
                aria-label="Cancel recording"
                className="min-h-11 min-w-11 rounded-full text-[var(--c-textMuted)] hover:text-[var(--c-danger-ink)]"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="default"
                size="icon-lg"
                onClick={() => void handleStopAndTranscribe()}
                aria-label="Stop and transcribe"
                className="min-h-11 min-w-11 rounded-full"
              >
                <Check className="h-4 w-4" aria-hidden="true" />
              </Button>
            </div>
          </div>

          {liveCaptionText && (
            <p
              data-testid="voice-live-captions"
              className="rounded-xl bg-[var(--c-surfaceAlt)] px-2.5 py-1.5 text-xs text-[var(--c-text)]"
            >
              {liveCaptionText}
            </p>
          )}
        </div>
      )}

      {phase === 'transcribing' && (
        <div
          role="status"
          aria-live="polite"
          className="flex min-h-11 items-center gap-2.5 rounded-2xl border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] px-3.5 py-2 text-sm text-[var(--c-text)]"
        >
          <Loader2
            className={cn('h-4 w-4 shrink-0 text-[var(--c-primary)]', !reducedMotion && 'animate-spin')}
            aria-hidden="true"
          />
          <span>Transcribing voice note...</span>
        </div>
      )}

      {phase === 'reviewing_transcript' && (
        <div
          role="region"
          aria-label="Check what I heard before sending"
          className="flex flex-col gap-2.5 rounded-2xl border border-[var(--c-border)] bg-[var(--c-surface)] p-3"
        >
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="voice-transcript-review"
              className="text-xs font-semibold text-[var(--c-text)]"
            >
              Check what I heard before sending
            </label>
            <span className="tt-tabular text-xs text-[var(--c-textMuted)]">
              {formatDuration(recordedDurationMs)}
            </span>
          </div>
          <Textarea
            id="voice-transcript-review"
            ref={textareaRef}
            value={transcript}
            onChange={(event) => setTranscript(event.target.value)}
            rows={2}
            className="min-h-11 resize-y text-base md:text-sm"
            placeholder="Edit transcript if needed..."
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => textareaRef.current?.focus()}
                className="min-h-11 px-3"
              >
                Edit
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleRerecord}
                className="min-h-11 px-3"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                Re-record
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={handleDiscardTranscript}
                className="min-h-11 px-3 text-[var(--c-textMuted)]"
              >
                Cancel
              </Button>
            </div>
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={!transcript.trim()}
              onClick={handleSendTranscript}
              className="min-h-11 px-4"
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
              Send
            </Button>
          </div>
        </div>
      )}

      {pendingDrafts.length > 0 && phase === 'idle' && (
        <div
          role="status"
          aria-live="polite"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] px-3 py-2 text-xs text-[var(--c-text)]"
        >
          <span className="flex items-center gap-2">
            {!isOnline && <WifiOff className="h-3.5 w-3.5 text-[var(--c-warn-ink)]" aria-hidden="true" />}
            <span>
              {isOnline
                ? `${pendingDrafts.length} saved voice ${pendingDrafts.length === 1 ? 'note' : 'notes'} ready to transcribe`
                : `${pendingDrafts.length} saved on this device — will transcribe when online`}
            </span>
          </span>
          {isOnline && (
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="default"
                size="sm"
                disabled={activeDraftId !== null}
                onClick={() => void handleTranscribeQueuedDraft(pendingDrafts[0])}
                className="min-h-11 px-3"
              >
                Transcribe now
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => void handleDiscardQueuedDraft(pendingDrafts[0].id)}
                className="min-h-11 px-3 text-[var(--c-textMuted)]"
              >
                Dismiss
              </Button>
            </div>
          )}
        </div>
      )}

      {statusMessage && (
        <p role="status" aria-live="polite" className="text-xs text-[var(--c-textMuted)]">
          {statusMessage}
        </p>
      )}

      {errorMessage && (
        <p role="alert" className="text-xs font-medium text-[var(--c-danger-ink)]">
          {errorMessage}
        </p>
      )}

      {hasInlineComposer && (
        <>
          {phase === 'idle' && !supported && (
            <span className="text-xs text-[var(--c-textMuted)]">
              Voice capture unavailable in this browser — type instead.
            </span>
          )}
          <div className="flex items-end gap-2">
            {composerLeading}
            {phase === 'idle' && !hideIdleMic && micButton}
            {composerTrailing}
          </div>
        </>
      )}
    </div>
  );
});
