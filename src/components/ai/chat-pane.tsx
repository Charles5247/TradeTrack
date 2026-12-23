'use client';

import * as React from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  LayoutPanelLeft,
  Volume2,
  VolumeX,
  WifiOff,
  ArrowRight,
} from 'lucide-react';
import { useCopy } from '@/i18n/text';
import type { CanvasViewState } from '@/lib/ai/harness/types';
import type { MarketPriceItemResult } from '@/lib/ai/market-price-contract';
import { isSpeechSupported, speakText, stopSpeech } from '@/lib/ai/speech-playback';
import { playUiCue } from '@/lib/ai/ui-sound';
import { cn } from '@/lib/utils/cn';
import type {
  ChatAttachmentDraft,
  ChatPaneMessage,
  ChatPaneProps,
  SendChatMessageInput,
} from '@/components/ai/chat-types';
import { AIComposer } from '@/components/ai/ai-composer';
import { LiveHaulPanel } from '@/components/ai/live-haul-panel';
import { RichMarkdown } from '@/components/ai/rich-markdown';
import { ToolCallDisclosure } from '@/components/ai/tool-call-disclosure';
import { VoiceOrb } from '@/components/ai/voice-orb';
import { VoiceRecorder, type VoiceRecorderHandle } from '@/components/ai/voice-recorder';

export type {
  ChatAttachmentDraft,
  ChatPaneMessage,
  ChatPaneProps,
  SendChatMessageInput,
};

const STARTER_CHIPS = [
  {
    label: 'Sales & profit (30 days)',
    prompt: 'Show my sales and profit for the last 30 days',
  },
  {
    label: 'Low stock alerts',
    prompt: 'Which items are low on stock and need restocking?',
  },
  {
    label: 'Receive new stock',
    prompt: 'Help me receive new stock from a supplier list or photo',
  },
  {
    label: 'Adjust stock or price',
    prompt: 'Update stock count or selling price for an item',
  },
] as const;

function canvasButtonLabel(canvas: CanvasViewState): string {
  switch (canvas.type) {
    case 'stock_review':
      return 'Open stock review on Canvas';
    case 'inventory_update':
      return 'Review inventory update on Canvas';
    case 'analytics':
      return 'Open analytics on Canvas';
    case 'invoice_compare':
      return 'Open invoice comparison on Canvas';
    default:
      return 'Open on Canvas';
  }
}

function formatNaira(value: number): string {
  return `₦${Math.round(value).toLocaleString('en-NG')}`;
}

function isSafeHttpsUrl(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

function MarketPriceSummaryCards({
  items,
}: {
  items: MarketPriceItemResult[];
}) {
  const copy = useCopy();
  if (items.length === 0) return null;

  return (
    <div className="mt-2.5 grid gap-2" aria-label={copy('Market price references')}>
      {items.map((item) => {
        const badgeLabel =
          item.status === 'suggested'
            ? copy('Suggested price')
            : item.status === 'observed'
              ? copy('Observed offers')
              : copy('No online offer');

        return (
          <div
            key={item.clientKey}
            className="rounded-xl border border-[var(--c-border)] bg-[var(--c-surface)] p-3 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-[var(--c-text)]">{item.queryUsed}</span>
              <span
                className={cn(
                  'rounded-full px-2 py-0.5 text-[11px] font-medium',
                  item.status === 'no_market_offer'
                    ? 'bg-[var(--c-surfaceAlt)] text-[var(--c-textMuted)]'
                    : 'bg-[color-mix(in_oklch,var(--c-primary)_11%,var(--c-surface))] text-[var(--c-primary)]',
                )}
              >
                {badgeLabel}
              </span>
            </div>

            {(item.suggestedPriceNgn !== null ||
              (item.rangeLowNgn !== null && item.rangeHighNgn !== null)) && (
              <div className="mt-1.5 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                {item.suggestedPriceNgn !== null && (
                  <span className="tt-tabular tabular-nums text-sm font-semibold text-[var(--c-text)]">
                    {formatNaira(item.suggestedPriceNgn)}
                  </span>
                )}
                {item.rangeLowNgn !== null && item.rangeHighNgn !== null && (
                  <span className="tt-tabular tabular-nums text-[var(--c-textMuted)]">
                    {copy('Range:')} {formatNaira(item.rangeLowNgn)} – {formatNaira(item.rangeHighNgn)}
                  </span>
                )}
              </div>
            )}

            {item.offers.length > 0 && (
              <ul className="mt-2 space-y-1 border-t border-[var(--c-border)] pt-2">
                {item.offers.slice(0, 3).map((offer, idx) => (
                  <li
                    key={`${offer.url}-${idx}`}
                    className="flex flex-wrap items-center justify-between gap-2 text-[var(--c-textMuted)]"
                  >
                    <span className="min-w-0 truncate">
                      {isSafeHttpsUrl(offer.url) ? (
                        <a
                          href={offer.url}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="inline-flex items-center gap-1 font-medium text-[var(--c-primary)] underline-offset-2 hover:underline"
                        >
                          <span>{offer.seller}</span>
                          <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                        </a>
                      ) : (
                        <span className="font-medium text-[var(--c-text)]">{offer.seller}</span>
                      )}{' '}
                      · {offer.packLabel} ({offer.observedDate})
                    </span>
                    <span className="tt-tabular tabular-nums font-semibold text-[var(--c-text)]">
                      {formatNaira(offer.observedPriceNgn)}
                    </span>
                  </li>
                ))}
              </ul>
            )}

            <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--c-textMuted)]">
              {item.note} {item.disclaimer}
            </p>
          </div>
        );
      })}
    </div>
  );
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

export function ChatPane({
  scope,
  messages,
  isOnline,
  busy,
  liveSteps,
  streamingText,
  error,
  languageHint = 'auto',
  centered = false,
  speedMode = 'fast',
  onSpeedModeChange,
  marketPriceLookup = false,
  onMarketPriceLookupChange,
  soundEnabled = false,
  onSendMessage,
  onStopStreaming,
  onOpenCanvas,
  onError,
}: ChatPaneProps) {
  const copy = useCopy();
  const [draftText, setDraftText] = React.useState('');
  const [attachment, setAttachment] = React.useState<ChatAttachmentDraft | null>(null);
  const [localNotice, setLocalNotice] = React.useState('');
  const [speakingMessageId, setSpeakingMessageId] = React.useState<string | null>(null);
  const [copiedMessageId, setCopiedMessageId] = React.useState<string | null>(null);
  const [liveHaulOpen, setLiveHaulOpen] = React.useState(false);

  const speechAvailable = React.useSyncExternalStore(subscribeNoop, isSpeechSupported, () => false);
  const reducedMotion = React.useSyncExternalStore(
    subscribeReducedMotion,
    getReducedMotionSnapshot,
    () => false,
  );

  const voiceRecorderRef = React.useRef<VoiceRecorderHandle>(null);
  const threadEndRef = React.useRef<HTMLDivElement>(null);
  const haulQueueRef = React.useRef<string[]>([]);
  const wasBusyRef = React.useRef(busy);
  const prevErrorRef = React.useRef<string | undefined>(error);
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  React.useEffect(() => {
    return () => {
      stopSpeech();
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  React.useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
  }, [messages.length, busy, liveSteps.length, streamingText]);

  // Tactile sound cues on completion or error when soundEnabled is true
  React.useEffect(() => {
    if (wasBusyRef.current && !busy && !error) {
      playUiCue('complete', { enabled: soundEnabled });
    }
    wasBusyRef.current = busy;
  }, [busy, error, soundEnabled]);

  React.useEffect(() => {
    if (error && error !== prevErrorRef.current) {
      playUiCue('error', { enabled: soundEnabled });
    }
    prevErrorRef.current = error;
  }, [error, soundEnabled]);

  const handleToggleSpeech = (messageId: string, text: string) => {
    if (!speechAvailable) return;
    if (speakingMessageId === messageId) {
      stopSpeech();
      setSpeakingMessageId(null);
      return;
    }
    setSpeakingMessageId(messageId);
    speakText(text, (state) => {
      if (state === 'idle') {
        setSpeakingMessageId((current) => (current === messageId ? null : current));
      }
    });
  };

  const handleCopyReply = async (messageId: string, text: string) => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedMessageId(messageId);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedMessageId((cur) => (cur === messageId ? null : cur));
      }, 1800);
    } catch {
      // Ignore clipboard permission denials
    }
  };

  const submitMessage = React.useCallback(
    async (
      textToSend: string,
      inputMode: 'text' | 'voice' | 'file',
      nextAttachment?: ChatAttachmentDraft,
      options?: { liveHaulSegment?: boolean },
    ) => {
      const trimmed = textToSend.trim();
      if (busy || !isOnline) return;
      if (!trimmed && !nextAttachment) return;
      const messageBody = trimmed || (nextAttachment ? `Process ${nextAttachment.fileName}` : '');
      const sent = await onSendMessage({
        message: messageBody,
        inputMode: nextAttachment ? 'file' : inputMode,
        attachment: nextAttachment,
        speedMode: options?.liveHaulSegment ? 'fast' : speedMode,
        marketPriceLookup,
        ...(options?.liveHaulSegment ? { liveHaulSegment: true } : {}),
      });
      if (sent !== false) {
        if (inputMode === 'text') setDraftText('');
        if (nextAttachment) setAttachment(null);
        setLocalNotice('');
      }
    },
    [busy, isOnline, marketPriceLookup, onSendMessage, speedMode],
  );

  // Flush queued Live Haul segments cleanly whenever a turn finishes
  React.useEffect(() => {
    if (busy || !isOnline || haulQueueRef.current.length === 0) return;
    const nextSegment = haulQueueRef.current.shift();
    if (nextSegment) {
      void submitMessage(nextSegment, 'voice', undefined, { liveHaulSegment: true });
    }
  }, [busy, isOnline, submitMessage]);

  const handleHaulSegment = React.useCallback(
    (segmentText: string) => {
      const clean = segmentText.trim();
      if (!clean) return;
      if (busy) {
        haulQueueRef.current.push(clean);
        return;
      }
      void submitMessage(clean, 'voice', undefined, { liveHaulSegment: true });
    },
    [busy, submitMessage],
  );

  const activeStep = liveSteps.length > 0 ? liveSteps[liveSteps.length - 1] : null;
  const hasStreamingText = Boolean(streamingText && streamingText.trim().length > 0);
  const showCenteredEmpty = centered && messages.length === 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[var(--c-surface)]">
      {!isOnline && (
        <div
          role="status"
          className={cn(
            'mx-4 mt-3 flex items-start gap-2.5 rounded-xl border border-[color-mix(in_oklch,var(--c-warn)_38%,var(--c-border))] bg-[color-mix(in_oklch,var(--c-warn)_12%,var(--c-surface))] px-3.5 py-2.5 text-xs leading-relaxed text-[var(--c-warn-ink)]',
            centered && 'mx-auto w-full max-w-[740px]',
          )}
        >
          <WifiOff className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <div>
            <strong>{copy('You’re offline')}</strong>
            <p className="mt-0.5">
              {copy(
                'Saved stock reviews stay on this device. Voice notes queue here and transcribe when you reconnect.',
              )}
            </p>
          </div>
        </div>
      )}

      {/* Scrollable thread */}
      <div
        className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-4 py-5 sm:px-6"
        aria-live="polite"
      >
        <div
          className={cn(
            'flex w-full flex-col gap-5',
            centered && 'mx-auto max-w-[740px]',
            showCenteredEmpty && 'my-auto py-4',
          )}
        >
          {messages.length === 0 ? (
            <div className={cn('flex flex-col gap-4 py-2', centered && 'items-center text-center')}>
              <VoiceOrb
                state={busy ? 'thinking' : 'idle'}
                size={centered ? 48 : 38}
                palette="cobalt"
              />
              <div className={cn('space-y-1.5', centered ? 'max-w-lg' : 'max-w-md')}>
                <h2 className="font-[family-name:var(--font-head)] text-xl font-semibold tracking-tight text-[var(--c-text)] sm:text-[22px]">
                  {copy('Ask or send stock work')}
                </h2>
                <p className="text-sm leading-relaxed text-[var(--c-textMuted)]">
                  {copy(
                    'Type, record a voice note in English, Pidgin, or Hausa, or attach a CSV, Excel, PDF, or invoice photo.',
                  )}
                </p>
              </div>
              <div
                className={cn(
                  'grid w-full gap-2.5 pt-1',
                  centered ? 'max-w-[680px] sm:grid-cols-2' : 'grid-cols-1 sm:grid-cols-2',
                )}
              >
                {STARTER_CHIPS.map((chip) => (
                  <button
                    key={chip.label}
                    type="button"
                    disabled={!isOnline || busy}
                    onClick={() => void submitMessage(chip.prompt, 'text')}
                    className="flex min-h-11 items-center justify-between gap-2.5 rounded-xl border border-[var(--c-border)] bg-[var(--c-bg)] px-3.5 py-2.5 text-left text-[13px] font-medium text-[var(--c-text)] transition-colors hover:border-[var(--c-borderStrong)] hover:bg-[color-mix(in_oklch,var(--c-primary)_7%,var(--c-surface))] disabled:opacity-50"
                  >
                    <span>{copy(chip.label)}</span>
                    <ArrowRight
                      className="h-4 w-4 shrink-0 text-[var(--c-textMuted)]"
                      aria-hidden="true"
                    />
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((msg) => {
              const isUser = msg.role === 'user';
              const isAssistant = msg.role === 'assistant';

              if (isUser) {
                return (
                  <article
                    key={msg.id}
                    data-role={msg.role}
                    className="flex max-w-[88%] flex-col items-end gap-1.5 self-end"
                  >
                    <div className="rounded-2xl rounded-br-sm bg-[var(--c-primary)] px-4 py-2.5 text-[14.5px] leading-[1.5] text-[var(--c-primaryFg)] whitespace-pre-wrap [overflow-wrap:anywhere] dark:bg-[color-mix(in_oklch,var(--c-primary)_48%,var(--c-surface))] dark:text-[var(--c-text)]">
                      {msg.content}
                    </div>
                  </article>
                );
              }

              if (!isAssistant) {
                return (
                  <article
                    key={msg.id}
                    data-role={msg.role}
                    className="self-start rounded-xl border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] px-3.5 py-2 text-xs text-[var(--c-textMuted)]"
                  >
                    {msg.content}
                  </article>
                );
              }

              return (
                <article
                  key={msg.id}
                  data-role={msg.role}
                  className="flex w-full max-w-[96%] flex-col items-start gap-2 self-start"
                >
                  {msg.steps && msg.steps.length > 0 && (
                    <ToolCallDisclosure steps={msg.steps} />
                  )}

                  {/* Unboxed editorial assistant prose */}
                  <div className="w-full">
                    <RichMarkdown content={msg.content} streaming={msg.streaming} />
                    {msg.aborted && (
                      <span className="mt-1 inline-block rounded-full border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] px-2 py-0.5 text-[11px] font-medium text-[var(--c-textMuted)]">
                        {copy('Stopped')}
                      </span>
                    )}
                  </div>

                  {msg.marketPrices && msg.marketPrices.length > 0 && (
                    <MarketPriceSummaryCards items={msg.marketPrices} />
                  )}

                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    {msg.canvasTarget && msg.canvasTarget.type !== 'empty' && (
                      <button
                        type="button"
                        onClick={() => onOpenCanvas(msg.canvasTarget!)}
                        className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] px-3.5 py-1.5 text-xs font-semibold text-[var(--c-text)] transition-colors hover:border-[var(--c-primary)] hover:bg-[color-mix(in_oklch,var(--c-primary)_8%,var(--c-surface))]"
                      >
                        <LayoutPanelLeft
                          className="h-3.5 w-3.5 text-[var(--c-primary)]"
                          aria-hidden="true"
                        />
                        <span>{copy(canvasButtonLabel(msg.canvasTarget))}</span>
                      </button>
                    )}

                    {msg.content.trim().length > 0 && (
                      <button
                        type="button"
                        onClick={() => void handleCopyReply(msg.id, msg.content)}
                        aria-label={copy('Copy reply')}
                        className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-transparent px-2.5 py-1.5 text-xs font-medium text-[var(--c-textMuted)] transition-colors hover:border-[var(--c-border)] hover:bg-[var(--c-surfaceAlt)] hover:text-[var(--c-text)]"
                      >
                        {copiedMessageId === msg.id ? (
                          <>
                            <Check className="h-3.5 w-3.5 text-[var(--c-success-ink)]" aria-hidden="true" />
                            <span>{copy('Copied')}</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{copy('Copy')}</span>
                          </>
                        )}
                      </button>
                    )}

                    {speechAvailable && msg.content.trim().length > 0 && (
                      <button
                        type="button"
                        onClick={() => handleToggleSpeech(msg.id, msg.content)}
                        aria-pressed={speakingMessageId === msg.id}
                        className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-transparent px-2.5 py-1.5 text-xs font-medium text-[var(--c-textMuted)] transition-colors hover:border-[var(--c-border)] hover:bg-[var(--c-surfaceAlt)] hover:text-[var(--c-text)]"
                      >
                        {speakingMessageId === msg.id ? (
                          <>
                            <VolumeX className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{copy('Stop reading')}</span>
                          </>
                        ) : (
                          <>
                            <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{copy('Read aloud')}</span>
                          </>
                        )}
                      </button>
                    )}
                  </div>
                </article>
              );
            })
          )}

          {/* Live tool progress + streaming text reveal */}
          {busy && (
            <div className="flex w-full flex-col items-start gap-2 self-start">
              {liveSteps.length > 0 ? (
                <ToolCallDisclosure steps={liveSteps} isLive />
              ) : (
                <div
                  role="status"
                  className="inline-flex items-center gap-2 rounded-full border border-[var(--c-border)] bg-[color-mix(in_oklch,var(--c-primary)_8%,var(--c-surface))] px-3 py-1.5 text-xs font-medium text-[var(--c-text)]"
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      'h-2 w-2 rounded-full bg-[var(--c-primary)]',
                      !reducedMotion && 'animate-pulse',
                    )}
                  />
                  <span>
                    {activeStep
                      ? `${copy('Step')} ${activeStep.step}/${activeStep.maxSteps} · ${copy(activeStep.label)}`
                      : copy('Working on your request...')}
                  </span>
                </div>
              )}

              {hasStreamingText && (
                <div className="w-full" data-testid="streaming-assistant-prose">
                  <RichMarkdown content={streamingText ?? ''} streaming />
                  <span
                    aria-hidden="true"
                    className={cn(
                      'mt-1 inline-block h-2 w-2 rounded-full bg-[var(--c-primary)]',
                      !reducedMotion && 'animate-pulse',
                    )}
                  />
                </div>
              )}
            </div>
          )}

          <div ref={threadEndRef} />
        </div>
      </div>

      {/* Bottom sticky composer dock */}
      <div className="shrink-0 border-t border-[var(--c-border)] bg-[color-mix(in_oklch,var(--c-surface)_92%,transparent)] px-3 py-3 backdrop-blur-md sm:px-4">
        <div className={cn('flex flex-col gap-2.5', centered && 'mx-auto w-full max-w-[760px]')}>
          {(error || localNotice) && (
            <p
              role="alert"
              className="rounded-xl border border-[color-mix(in_oklch,var(--c-danger)_38%,var(--c-border))] bg-[color-mix(in_oklch,var(--c-danger)_10%,var(--c-surface))] px-3.5 py-2.5 text-sm text-[var(--c-danger-ink)]"
            >
              {error || localNotice}
            </p>
          )}
          {liveHaulOpen && (
            <LiveHaulPanel
              isOnline={isOnline}
              busy={busy}
              languageHint={languageHint}
              onHaulSegment={handleHaulSegment}
              onFinish={() => setLiveHaulOpen(false)}
            />
          )}

          <VoiceRecorder
            ref={voiceRecorderRef}
            hideIdleMic
            disabled={busy}
            isOnline={isOnline}
            scope={scope}
            languageHint={languageHint}
            onTranscriptReady={(result) => {
              if (result.transcript.trim()) {
                void submitMessage(result.transcript, 'voice');
              }
            }}
            onQueuedOffline={() => {
              setLocalNotice(
                copy('Voice note saved on this device. It will transcribe when you reconnect.'),
              );
            }}
            onError={(message) => {
              setLocalNotice(message);
              onError?.(message);
            }}
          />

          <AIComposer
            value={draftText}
            onChange={(nextText) => {
              setDraftText(nextText);
              if (localNotice) setLocalNotice('');
            }}
            attachment={attachment}
            onAttachmentChange={(nextAttachment) => {
              setAttachment(nextAttachment);
              if (nextAttachment) {
                setLocalNotice('');
                onError?.('');
              }
            }}
            onSend={() => void submitMessage(draftText, 'text', attachment ?? undefined)}
            onStopStreaming={onStopStreaming}
            busy={busy}
            isOnline={isOnline}
            speedMode={speedMode}
            onSpeedModeChange={onSpeedModeChange}
            marketPriceLookup={marketPriceLookup}
            onMarketPriceLookupChange={onMarketPriceLookupChange}
            soundEnabled={soundEnabled}
            liveHaulActive={liveHaulOpen}
            onToggleLiveHaul={() => setLiveHaulOpen((open) => !open)}
            onStartMic={() => voiceRecorderRef.current?.start()}
            onError={(message) => {
              setLocalNotice(message);
              onError?.(message);
            }}
          />
        </div>
      </div>
    </div>
  );
}
