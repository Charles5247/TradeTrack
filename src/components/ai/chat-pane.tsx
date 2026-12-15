'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  ArrowRight,
  ArrowUp,
  LayoutPanelLeft,
  Paperclip,
  Volume2,
  VolumeX,
  WifiOff,
  X,
} from 'lucide-react';
import { useCopy } from '@/i18n/text';
import { readStockIntakeSpreadsheet } from '@/lib/imports/stock-intake-file';
import type { AgentStepEvent, CanvasViewState, LanguageCode } from '@/lib/ai/harness/types';
import { isSpeechSupported, speakText, stopSpeech } from '@/lib/ai/speech-playback';
import { VoiceRecorder } from '@/components/ai/voice-recorder';
import styles from './assistant-workspace.module.css';

export interface ChatPaneMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  inputMode: 'text' | 'voice' | 'file';
  content: string;
  createdAt: string;
  canvasTarget?: CanvasViewState | null;
}

export interface ChatAttachmentDraft {
  kind: 'csv' | 'xlsx' | 'image';
  text?: string;
  imageDataUrl?: string;
  fileName: string;
}

export interface ChatPaneProps {
  scope: { ownerId: string; organizationId: string };
  messages: ChatPaneMessage[];
  isOnline: boolean;
  busy: boolean;
  liveSteps: AgentStepEvent[];
  error?: string;
  languageHint?: LanguageCode;
  onSendMessage: (input: {
    message: string;
    inputMode: 'text' | 'voice' | 'file';
    attachment?: ChatAttachmentDraft;
  }) => Promise<boolean> | boolean | void;
  onOpenCanvas: (canvas: CanvasViewState) => void;
  onError?: (message: string) => void;
}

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

async function prepareImageAttachment(file: File): Promise<string> {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
    throw new Error('Choose a JPEG, PNG, or WebP photo.');
  }
  const image = new Image();
  const objectUrl = URL.createObjectURL(file);
  try {
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('Could not open this photo.'));
      image.src = objectUrl;
    });
    const maxEdge = 1600;
    const scale = Math.min(1, maxEdge / Math.max(image.width || 1, image.height || 1));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('This device cannot prepare the photo. Try a smaller file.');
    }
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const encoded = canvas.toDataURL('image/jpeg', 0.78);
    // Keep decoded base64 size strictly within the 2,000,000 byte server limit.
    const commaIndex = encoded.indexOf(',');
    const base64 = commaIndex >= 0 ? encoded.slice(commaIndex + 1) : encoded;
    if (Math.ceil((base64.length * 3) / 4) > 2_000_000) {
      throw new Error('Photo is still over 2 MB after resizing. Try a closer, simpler photo.');
    }
    return encoded;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

const subscribeNoop = () => () => {};

export function ChatPane({
  scope,
  messages,
  isOnline,
  busy,
  liveSteps,
  error,
  languageHint = 'auto',
  onSendMessage,
  onOpenCanvas,
  onError,
}: ChatPaneProps) {
  const copy = useCopy();
  const [draftText, setDraftText] = useState('');
  const [attachment, setAttachment] = useState<ChatAttachmentDraft | null>(null);
  const [localNotice, setLocalNotice] = useState('');
  const [speakingMessageId, setSpeakingMessageId] = useState<string | null>(null);
  const speechAvailable = useSyncExternalStore(subscribeNoop, isSpeechSupported, () => false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const threadEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    return () => {
      stopSpeech();
    };
  }, []);

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
  }, [messages.length, busy, liveSteps.length]);

  const handleToggleSpeech = (messageId: string, text: string) => {
    if (!speechAvailable) return;
    if (speakingMessageId === messageId) {
      stopSpeech();
      setSpeakingMessageId(null);
      return;
    }
    setSpeakingMessageId(messageId);
    speakText(text, state => {
      if (state === 'idle') {
        setSpeakingMessageId(current => (current === messageId ? null : current));
      }
    });
  };

  const handleFilePicked = async (file: File) => {
    setLocalNotice('');
    try {
      if (file.type.startsWith('image/')) {
        const imageDataUrl = await prepareImageAttachment(file);
        setAttachment({ kind: 'image', imageDataUrl, fileName: file.name });
        return;
      }
      const spreadsheet = await readStockIntakeSpreadsheet(file);
      setAttachment({
        kind: spreadsheet.kind,
        text: spreadsheet.text,
        fileName: spreadsheet.file_name,
      });
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : 'Could not read the selected file.';
      setLocalNotice(msg);
      onError?.(msg);
    }
  };

  const submitMessage = async (
    textToSend: string,
    inputMode: 'text' | 'voice' | 'file',
    nextAttachment?: ChatAttachmentDraft,
  ) => {
    const trimmed = textToSend.trim();
    if (busy || !isOnline) return;
    if (!trimmed && !nextAttachment) return;
    const messageBody = trimmed || (nextAttachment ? `Process ${nextAttachment.fileName}` : '');
    const sent = await onSendMessage({
      message: messageBody,
      inputMode: nextAttachment ? 'file' : inputMode,
      attachment: nextAttachment,
    });
    if (sent !== false) {
      if (inputMode === 'text') setDraftText('');
      if (nextAttachment) setAttachment(null);
      setLocalNotice('');
    }
  };

  const activeStep = liveSteps.length > 0 ? liveSteps[liveSteps.length - 1] : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {!isOnline && (
        <div role="status" className={styles.offlineBanner}>
          <WifiOff className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <div>
            <strong>{copy('You’re offline')}</strong>
            <p>
              {copy(
                'Saved stock reviews stay on this device. Voice notes queue here and transcribe when you reconnect.',
              )}
            </p>
          </div>
        </div>
      )}

      <div className={styles.chatScroll} aria-live="polite">
        {messages.length === 0 ? (
          <div className={styles.emptyHero}>
            <h2>{copy('Ask or send stock work')}</h2>
            <p>
              {copy(
                'Type, record a voice note in English, Pidgin, or Hausa, or attach a supplier list or invoice photo.',
              )}
            </p>
            <div className={styles.starterGrid}>
              {STARTER_CHIPS.map(chip => (
                <button
                  key={chip.label}
                  type="button"
                  disabled={!isOnline || busy}
                  onClick={() => void submitMessage(chip.prompt, 'text')}
                  className={styles.starterChip}
                >
                  <span>{copy(chip.label)}</span>
                  <ArrowRight className="size-4 shrink-0 text-[var(--c-textMuted)]" aria-hidden="true" />
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map(msg => (
            <article key={msg.id} className={styles.messageRow} data-role={msg.role}>
              <div className={styles.bubble}>{msg.content}</div>
              {msg.role === 'assistant' && (
                <div className={styles.messageActions}>
                  {msg.canvasTarget && msg.canvasTarget.type !== 'empty' && (
                    <button
                      type="button"
                      onClick={() => onOpenCanvas(msg.canvasTarget!)}
                      className={styles.actionPill}
                    >
                      <LayoutPanelLeft className="size-4 text-[var(--c-primary)]" aria-hidden="true" />
                      <span>{copy(canvasButtonLabel(msg.canvasTarget))}</span>
                    </button>
                  )}
                  {speechAvailable && (
                    <button
                      type="button"
                      onClick={() => handleToggleSpeech(msg.id, msg.content)}
                      aria-pressed={speakingMessageId === msg.id}
                      className={styles.actionPill}
                    >
                      {speakingMessageId === msg.id ? (
                        <>
                          <VolumeX className="size-4" aria-hidden="true" />
                          <span>{copy('Stop reading')}</span>
                        </>
                      ) : (
                        <>
                          <Volume2 className="size-4" aria-hidden="true" />
                          <span>{copy('Read aloud')}</span>
                        </>
                      )}
                    </button>
                  )}
                </div>
              )}
            </article>
          ))
        )}

        {busy && (
          <div role="status" className={styles.stepPill}>
            <span className={styles.stepDot} aria-hidden="true" />
            <span>
              {activeStep
                ? `${copy('Step')} ${activeStep.step}/${activeStep.maxSteps} · ${copy(activeStep.label)}`
                : copy('Working on your request...')}
            </span>
          </div>
        )}

        {(error || localNotice) && (
          <p
            role="alert"
            className="rounded-lg border border-[color-mix(in_oklch,var(--c-danger),transparent_70%)] bg-[color-mix(in_oklch,var(--c-danger),transparent_92%)] px-3 py-2 text-sm text-[var(--c-danger-ink)]"
          >
            {error || localNotice}
          </p>
        )}

        <div ref={threadEndRef} />
      </div>

      <div className={styles.composerWrap}>
        {attachment && (
          <div className={styles.attachmentChip}>
            <span className="truncate font-medium">{attachment.fileName}</span>
            <button
              type="button"
              onClick={() => setAttachment(null)}
              aria-label={copy('Remove attachment')}
              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-full hover:bg-muted"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </div>
        )}

        <VoiceRecorder
          disabled={busy}
          isOnline={isOnline}
          scope={scope}
          languageHint={languageHint}
          onTranscriptReady={result => {
            if (result.transcript.trim()) {
              void submitMessage(result.transcript, 'voice');
            }
          }}
          onQueuedOffline={() => {
            setLocalNotice(
              copy('Voice note saved on this device. It will transcribe when you reconnect.'),
            );
          }}
          onError={message => {
            setLocalNotice(message);
            onError?.(message);
          }}
          composerLeading={
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,.xlsx,image/jpeg,image/png,image/webp"
                className="sr-only"
                aria-label={copy('Attach spreadsheet or photo')}
                onChange={event => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  if (file) void handleFilePicked(file);
                }}
              />

              <button
                type="button"
                disabled={busy || !isOnline}
                onClick={() => fileInputRef.current?.click()}
                aria-label={copy('Attach file or photo')}
                title={copy('Attach CSV, Excel, or photo')}
                className={styles.iconBtn}
              >
                <Paperclip className="size-4" aria-hidden="true" />
              </button>

              <textarea
                rows={1}
                value={draftText}
                maxLength={10000}
                disabled={busy || !isOnline}
                aria-label={copy('Message the assistant')}
                placeholder={copy(
                  isOnline
                    ? 'Ask about sales, stock, or paste a list...'
                    : 'Reconnect to send a message...',
                )}
                onChange={event => setDraftText(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    void submitMessage(draftText, 'text', attachment ?? undefined);
                  }
                }}
                className={styles.composerInput}
              />
            </>
          }
          composerTrailing={
            <button
              type="button"
              disabled={busy || !isOnline || (!draftText.trim() && !attachment)}
              onClick={() => void submitMessage(draftText, 'text', attachment ?? undefined)}
              aria-label={copy('Send message')}
              className={styles.sendBtn}
            >
              <ArrowUp className="size-4" aria-hidden="true" />
            </button>
          }
        />
      </div>
    </div>
  );
}
