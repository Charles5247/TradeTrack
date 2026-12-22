'use client';

import * as React from 'react';
import { Mic, MicOff, Pause, Play, Square, WifiOff } from 'lucide-react';
import { MotionConfig, motion, useReducedMotion } from 'framer-motion';
import { useCopy } from '@/i18n/text';
import { Button } from '@/components/ui/button';
import { VoiceOrb, type VoiceOrbState } from '@/components/ai/voice-orb';
import {
  isLiveSpeechSupported,
  startLiveSpeech,
  type LiveSpeechController,
} from '@/lib/ai/live-speech';
import type { LanguageCode } from '@/lib/ai/harness/types';
import { cn } from '@/lib/utils/cn';

export interface LiveHaulPanelProps {
  isOnline: boolean;
  busy?: boolean;
  languageHint?: LanguageCode;
  onHaulSegment: (segmentText: string) => void;
  onFinish: () => void;
}

function getSpeechLang(hint?: LanguageCode): string {
  if (hint === 'ha') return 'ha-NG';
  return 'en-NG';
}

const subscribeNoop = () => () => {};

/**
 * Continuous multi-item dictation bar for "Live Haul" stock receiving.
 * Streams interim captions (<500ms) and dispatches finalized spoken segments
 * incrementally to the Stock Staging Board.
 */
export function LiveHaulPanel({
  isOnline,
  busy = false,
  languageHint = 'auto',
  onHaulSegment,
  onFinish,
}: LiveHaulPanelProps) {
  const copy = useCopy();
  const reduceMotion = Boolean(useReducedMotion());

  const speechSupported = React.useSyncExternalStore(
    subscribeNoop,
    isLiveSpeechSupported,
    () => false,
  );
  const [paused, setPaused] = React.useState(false);
  const [muted, setMuted] = React.useState(false);
  const [runtimeUnsupported, setRuntimeUnsupported] = React.useState(false);
  const [speechError, setSpeechError] = React.useState<string | null>(null);
  const [interimText, setInterimText] = React.useState('');
  const [lastSegment, setLastSegment] = React.useState('');
  const [segmentCount, setSegmentCount] = React.useState(0);
  const [micLevel, setMicLevel] = React.useState(0);

  const speechRef = React.useRef<LiveSpeechController | null>(null);
  const onHaulSegmentRef = React.useRef(onHaulSegment);
  React.useEffect(() => {
    onHaulSegmentRef.current = onHaulSegment;
  }, [onHaulSegment]);

  const unsupported = !speechSupported || runtimeUnsupported;
  const activeListening = isOnline && !paused && !muted && !unsupported;

  // Manage live speech recognition lifecycle
  React.useEffect(() => {
    speechRef.current?.stop();
    speechRef.current = null;

    if (!speechSupported || !isOnline || paused || muted) {
      return;
    }

    const controller = startLiveSpeech({
      lang: getSpeechLang(languageHint),
      continuous: true,
      interimResults: true,
      autoRestart: true,
      onInterim: (text) => {
        setInterimText(text);
      },
      onFinalSegment: (text) => {
        const clean = text.trim();
        if (!clean) return;
        setInterimText('');
        setLastSegment(clean);
        setSegmentCount((c) => c + 1);
        onHaulSegmentRef.current(clean);
      },
      onUnsupported: () => {
        setRuntimeUnsupported(true);
      },
      onError: (_code, message) => {
        setSpeechError(message);
      },
    });
    speechRef.current = controller;

    return () => {
      controller.stop();
      if (speechRef.current === controller) {
        speechRef.current = null;
      }
    };
  }, [isOnline, languageHint, muted, paused, speechSupported]);

  // Optional mic level analyser for VoiceOrb reactivity
  React.useEffect(() => {
    if (!activeListening || reduceMotion) {
      return;
    }
    if (
      typeof window === 'undefined' ||
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      return;
    }

    const win = window as unknown as {
      AudioContext?: typeof AudioContext;
      webkitAudioContext?: typeof AudioContext;
    };
    const AudioCtx = win.AudioContext ?? win.webkitAudioContext;
    if (!AudioCtx) return;

    let cancelled = false;
    let raf = 0;
    let stream: MediaStream | null = null;
    let ctx: AudioContext | null = null;

    void navigator.mediaDevices
      .getUserMedia({ audio: true })
      .then((mediaStream) => {
        if (cancelled) {
          mediaStream.getTracks().forEach((t) => t.stop());
          return;
        }
        stream = mediaStream;
        ctx = new AudioCtx();
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 128;
        ctx.createMediaStreamSource(mediaStream).connect(analyser);
        const buf = new Uint8Array(analyser.fftSize);
        let lastUpdate = 0;

        const tick = (now: number) => {
          if (cancelled) return;
          if (now - lastUpdate >= 60) {
            lastUpdate = now;
            analyser.getByteTimeDomainData(buf);
            let sum = 0;
            for (let i = 0; i < buf.length; i += 1) {
              const v = (buf[i] - 128) / 128;
              sum += v * v;
            }
            const rms = Math.min(1, Math.sqrt(sum / buf.length) * 4.5);
            setMicLevel(rms);
          }
          raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
      })
      .catch(() => {
        // Live Speech still works even if level analyser cannot open a second stream
      });

    return () => {
      cancelled = true;
      if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
      stream?.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {
          // Ignore track cleanup errors
        }
      });
      if (ctx) void ctx.close().catch(() => {});
    };
  }, [activeListening, reduceMotion]);

  const orbState: VoiceOrbState = !isOnline || muted
    ? 'muted'
    : paused
      ? 'idle'
      : busy
        ? 'thinking'
        : 'listening';

  const effectiveMicLevel = activeListening && !reduceMotion ? micLevel : 0;
  const visibleInterimText = activeListening ? interimText : '';

  const handleFinish = () => {
    speechRef.current?.stop();
    speechRef.current = null;
    onFinish();
  };

  return (
    <MotionConfig reducedMotion="user">
      <motion.section
        aria-label={copy('Live Haul dictation')}
        initial={reduceMotion ? false : { opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 8 }}
        transition={{ duration: 0.2 }}
        className="rounded-2xl border border-[color-mix(in_oklch,var(--c-primary)_32%,var(--c-border))] bg-[var(--c-surface)] p-3.5 shadow-sm"
        data-testid="live-haul-panel"
      >
        <div className="flex flex-col gap-2.5">
          <div className="flex items-start gap-3">
            <VoiceOrb
              state={orbState}
              level={effectiveMicLevel}
              size={40}
              palette={busy ? 'cobalt' : 'emerald'}
            />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="whitespace-nowrap text-sm font-semibold text-[var(--c-text)]">
                  {copy('Live Haul')}
                </span>
                <span
                  className={cn(
                    'whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium',
                    muted
                      ? 'bg-[var(--c-surfaceAlt)] text-[var(--c-textMuted)]'
                      : paused
                        ? 'bg-[color-mix(in_oklch,var(--c-warn)_14%,var(--c-surface))] text-[var(--c-warn-ink)]'
                        : 'bg-[color-mix(in_oklch,var(--c-success)_14%,var(--c-surface))] text-[var(--c-success-ink)]',
                  )}
                >
                  {!isOnline
                    ? copy('Offline')
                    : muted
                      ? copy('Muted')
                      : paused
                        ? copy('Paused')
                        : busy
                          ? copy('Adding rows...')
                          : copy('Listening')}
                </span>
                <span
                  className="tt-tabular whitespace-nowrap tabular-nums text-xs text-[var(--c-textMuted)]"
                  data-testid="live-haul-count"
                >
                  {segmentCount} {segmentCount === 1 ? copy('segment') : copy('segments')}
                </span>
              </div>

              <p className="mt-1 text-xs leading-relaxed text-[var(--c-textMuted)]">
                {copy("Say items naturally — say 'change Rice to 45 bags' to correct")}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!unsupported && (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!isOnline}
                  aria-label={paused ? copy('Resume Live Haul') : copy('Pause Live Haul')}
                  onClick={() => setPaused((p) => !p)}
                  className="min-h-11 min-w-11 whitespace-nowrap px-3"
                >
                  {paused ? (
                    <>
                      <Play className="h-4 w-4" aria-hidden="true" />
                      <span>{copy('Resume')}</span>
                    </>
                  ) : (
                    <>
                      <Pause className="h-4 w-4" aria-hidden="true" />
                      <span>{copy('Pause')}</span>
                    </>
                  )}
                </Button>

                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!isOnline}
                  aria-label={muted ? copy('Unmute microphone') : copy('Mute microphone')}
                  aria-pressed={muted}
                  onClick={() => setMuted((m) => !m)}
                  className={cn(
                    'min-h-11 min-w-11 whitespace-nowrap px-3',
                    muted && 'border-[var(--c-danger)] text-[var(--c-danger-ink)]',
                  )}
                >
                  {muted ? (
                    <>
                      <MicOff className="h-4 w-4" aria-hidden="true" />
                      <span>{copy('Unmute')}</span>
                    </>
                  ) : (
                    <>
                      <Mic className="h-4 w-4" aria-hidden="true" />
                      <span>{copy('Mute')}</span>
                    </>
                  )}
                </Button>
              </>
            )}

            <Button
              type="button"
              variant="default"
              size="sm"
              aria-label={copy('Finish Live Haul')}
              onClick={handleFinish}
              className="ml-auto min-h-11 whitespace-nowrap px-4"
            >
              <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
              <span>{copy('Finish')}</span>
            </Button>
          </div>
        </div>

        {!isOnline && (
          <div
            role="status"
            className="mt-2.5 flex items-center gap-2 rounded-xl border border-[color-mix(in_oklch,var(--c-warn)_40%,var(--c-border))] bg-[color-mix(in_oklch,var(--c-warn)_12%,var(--c-surface))] px-3 py-2 text-xs text-[var(--c-warn-ink)]"
          >
            <WifiOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{copy('Live Haul paused while offline. Reconnect to continue streaming items.')}</span>
          </div>
        )}

        {unsupported ? (
          <p
            role="status"
            className="mt-2.5 rounded-xl border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] px-3 py-2 text-xs text-[var(--c-textMuted)]"
          >
            {copy(
              'Live browser captions are unavailable in this browser. Tap Finish and use the regular Mic button to record and transcribe voice notes, or type your stock list.',
            )}
          </p>
        ) : (
          <div
            role="status"
            aria-live="polite"
            className="mt-2.5 min-h-[38px] rounded-xl border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] px-3 py-2 text-sm text-[var(--c-text)]"
            data-testid="live-haul-ticker"
          >
            {visibleInterimText ? (
              <span className="text-[var(--c-text)]">{visibleInterimText}</span>
            ) : lastSegment ? (
              <span className="text-[var(--c-textMuted)]">
                {copy('Last sent:')} {lastSegment}
              </span>
            ) : (
              <span className="text-[var(--c-textMuted)]">
                {paused
                  ? copy('Dictation paused — tap Resume when ready.')
                  : muted
                    ? copy('Microphone muted.')
                    : copy('Speak your items clearly (e.g. "10 bags Royal Stallion rice at 65000")...')}
              </span>
            )}
          </div>
        )}

        {speechError && (
          <p role="alert" className="mt-2 text-xs font-medium text-[var(--c-danger-ink)]">
            {speechError}
          </p>
        )}
      </motion.section>
    </MotionConfig>
  );
}
