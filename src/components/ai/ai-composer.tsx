'use client';

import * as React from 'react';
import { AnimatePresence, MotionConfig, motion, useReducedMotion } from 'framer-motion';
import {
  ArrowUp,
  AudioLines,
  Check,
  ChevronDown,
  FileSpreadsheet,
  FileText,
  Globe,
  Image as ImageIcon,
  Mic,
  Paperclip,
  Plus,
  Sparkles,
  Square,
  X,
  Zap,
} from 'lucide-react';
import { useCopy } from '@/i18n/text';
import type { ChatAttachmentDraft } from '@/components/ai/chat-types';
import { readStockIntakeSpreadsheet } from '@/lib/imports/stock-intake-file';
import type { AISpeedMode } from '@/lib/ai/types';
import { playUiCue } from '@/lib/ai/ui-sound';
import { cn } from '@/lib/utils/cn';

const MAX_PDF_BYTES = 4_000_000;
const MAX_IMAGE_BYTES = 2_000_000;

export interface AIComposerProps {
  value: string;
  onChange: (value: string) => void;
  attachment: ChatAttachmentDraft | null;
  onAttachmentChange: (attachment: ChatAttachmentDraft | null) => void;
  onSend: () => void;
  onStopStreaming?: () => void;
  busy: boolean;
  isOnline: boolean;
  speedMode?: AISpeedMode;
  onSpeedModeChange?: (mode: AISpeedMode) => void;
  marketPriceLookup?: boolean;
  onMarketPriceLookupChange?: (enabled: boolean) => void;
  soundEnabled?: boolean;
  liveHaulActive?: boolean;
  onToggleLiveHaul?: () => void;
  onStartMic?: () => void;
  micDisabled?: boolean;
  onError?: (message: string) => void;
  placeholder?: string;
  className?: string;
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
    const commaIndex = encoded.indexOf(',');
    const base64 = commaIndex >= 0 ? encoded.slice(commaIndex + 1) : encoded;
    if (Math.ceil((base64.length * 3) / 4) > MAX_IMAGE_BYTES) {
      throw new Error('Photo is still over 2 MB after resizing. Try a closer, simpler photo.');
    }
    return encoded;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function preparePdfAttachment(file: File): Promise<string> {
  if (file.size === 0) {
    throw new Error('This PDF file is empty.');
  }
  if (file.size > MAX_PDF_BYTES) {
    throw new Error('PDF files must be 4 MB or smaller.');
  }
  if (typeof file.arrayBuffer === 'function') {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let base64: string;
    if (typeof Buffer !== 'undefined') {
      base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
    } else {
      let binary = '';
      const chunkSize = 0x8000;
      for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
      }
      base64 = btoa(binary);
    }
    const dataUrl = `data:application/pdf;base64,${base64}`;
    if (Math.ceil((base64.length * 3) / 4) > MAX_PDF_BYTES) {
      throw new Error('PDF files must be 4 MB or smaller.');
    }
    return dataUrl;
  }

  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string' && reader.result.startsWith('data:')) {
        resolve(reader.result);
      } else {
        reject(new Error('Could not read the selected PDF.'));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the selected PDF.'));
    reader.readAsDataURL(file);
  });
}

export async function prepareChatAttachment(file: File): Promise<ChatAttachmentDraft> {
  const lowerName = file.name.toLowerCase();
  if (file.type.startsWith('image/')) {
    const imageDataUrl = await prepareImageAttachment(file);
    return { kind: 'image', imageDataUrl, fileName: file.name };
  }
  if (file.type === 'application/pdf' || lowerName.endsWith('.pdf')) {
    const pdfDataUrl = await preparePdfAttachment(file);
    return { kind: 'pdf', pdfDataUrl, fileName: file.name };
  }
  const spreadsheet = await readStockIntakeSpreadsheet(file);
  return {
    kind: spreadsheet.kind,
    text: spreadsheet.text,
    fileName: spreadsheet.file_name,
  };
}

function AttachmentIcon({ kind }: { kind: ChatAttachmentDraft['kind'] }) {
  switch (kind) {
    case 'pdf':
      return <FileText className="h-4 w-4 text-[var(--c-danger-ink)]" aria-hidden="true" />;
    case 'image':
      return <ImageIcon className="h-4 w-4 text-[var(--c-primary)]" aria-hidden="true" />;
    default:
      return <FileSpreadsheet className="h-4 w-4 text-[var(--c-success-ink)]" aria-hidden="true" />;
  }
}

/**
 * Elevated rounded AI Composer adapted from 21st.dev 46504 using Track Kasuwa --c-* tokens.
 * Supports auto-growing textarea, CSV/XLSX/PDF/image drag-and-drop & attach menu,
 * Fast/Deep model mode selector, Market prices toggle, Mic & Live Haul triggers, and Stop ring.
 */
export function AIComposer({
  value,
  onChange,
  attachment,
  onAttachmentChange,
  onSend,
  onStopStreaming,
  busy,
  isOnline,
  speedMode = 'fast',
  onSpeedModeChange,
  marketPriceLookup = false,
  onMarketPriceLookupChange,
  soundEnabled = false,
  liveHaulActive = false,
  onToggleLiveHaul,
  onStartMic,
  micDisabled = false,
  onError,
  placeholder,
  className,
}: AIComposerProps) {
  const copy = useCopy();
  const reduceMotion = Boolean(useReducedMotion());
  const uid = React.useId().replace(/:/g, '');
  const rootRef = React.useRef<HTMLDivElement>(null);
  const textareaRef = React.useRef<HTMLTextAreaElement>(null);
  const docInputRef = React.useRef<HTMLInputElement>(null);
  const imageInputRef = React.useRef<HTMLInputElement>(null);

  const [menu, setMenu] = React.useState<'add' | 'mode' | null>(null);
  const [dragging, setDragging] = React.useState(false);

  // Auto-grow textarea up to ~6 lines cleanly
  React.useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = '0px';
    const nextHeight = Math.min(156, Math.max(44, el.scrollHeight));
    el.style.height = `${nextHeight}px`;
  }, [value]);

  // Close popovers on Escape or outside pointerdown
  React.useEffect(() => {
    if (!menu) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target?.closest?.(`[data-composer-menu="${uid}"]`)) {
        setMenu(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenu(null);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menu, uid]);

  const handlePickedFile = async (file: File) => {
    try {
      const prepared = await prepareChatAttachment(file);
      onAttachmentChange(prepared);
      playUiCue('pop', { enabled: soundEnabled });
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : 'Could not read the selected file.';
      onError?.(msg);
      playUiCue('error', { enabled: soundEnabled });
    }
  };

  const canSend = busy || (isOnline && (Boolean(value.trim()) || Boolean(attachment)));

  const handlePrimaryAction = () => {
    if (busy) {
      onStopStreaming?.();
      return;
    }
    if (!canSend) return;
    playUiCue('send', { enabled: soundEnabled });
    onSend();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (!busy && canSend) {
        handlePrimaryAction();
      }
    }
  };

  const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (busy || !isOnline) return;
    const file = event.dataTransfer.files?.[0];
    if (file) {
      void handlePickedFile(file);
    }
  };

  return (
    <MotionConfig reducedMotion="user">
      <div
        ref={rootRef}
        onDragEnter={(event) => {
          if (!busy && isOnline && Array.from(event.dataTransfer.types).includes('Files')) {
            event.preventDefault();
            setDragging(true);
          }
        }}
        onDragOver={(event) => {
          if (dragging) event.preventDefault();
        }}
        onDragLeave={(event) => {
          if (!rootRef.current?.contains(event.relatedTarget as Node)) {
            setDragging(false);
          }
        }}
        onDrop={handleDrop}
        className={cn(
          'relative rounded-[22px] border bg-[var(--c-surface)] transition-shadow',
          dragging
            ? 'border-[var(--c-primary)] ring-4 ring-[color-mix(in_oklch,var(--c-primary)_16%,transparent)]'
            : 'border-[var(--c-border)] shadow-[0_8px_24px_-16px_rgba(20,36,56,0.18)] focus-within:border-[var(--c-borderStrong)]',
          className,
        )}
      >
        {/* Attachment chip */}
        <AnimatePresence initial={false}>
          {attachment && (
            <motion.div
              initial={reduceMotion ? { opacity: 1 } : { opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={reduceMotion ? { opacity: 0 } : { opacity: 0, height: 0 }}
              className="overflow-hidden"
            >
              <div className="flex flex-wrap items-center gap-2 px-3.5 pt-3">
                <div className="inline-flex max-w-full items-center gap-2 rounded-xl border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] py-1 pl-2.5 pr-1 text-xs text-[var(--c-text)]">
                  <AttachmentIcon kind={attachment.kind} />
                  <span className="max-w-[200px] truncate font-medium">{attachment.fileName}</span>
                  <button
                    type="button"
                    onClick={() => onAttachmentChange(null)}
                    aria-label={copy('Remove attachment')}
                    className="inline-flex min-h-11 min-w-11 -my-2 items-center justify-center rounded-lg text-[var(--c-textMuted)] hover:text-[var(--c-text)]"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Auto-growing textarea */}
        <div className="px-3.5 pt-3">
          <textarea
            ref={textareaRef}
            rows={1}
            value={value}
            maxLength={10000}
            disabled={busy || !isOnline}
            aria-label={copy('Message the assistant')}
            placeholder={
              placeholder ??
              copy(
                isOnline
                  ? 'Ask about sales, stock, or drop a CSV, Excel, PDF, or photo...'
                  : 'Reconnect to send a message...',
              )
            }
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={handleKeyDown}
            className="block min-h-11 w-full resize-none bg-transparent py-2 text-base leading-[1.45] text-[var(--c-text)] outline-none placeholder:text-[var(--c-textMuted)] disabled:opacity-60 md:text-sm"
          />
        </div>

        {/* Bottom action toolbar */}
        <div className="flex flex-wrap items-center gap-1.5 px-2.5 pb-2.5 pt-1">
          {/* + Attach menu */}
          <div className="relative" data-composer-menu={uid}>
            <button
              type="button"
              disabled={busy || !isOnline}
              aria-label={copy('Attach file or photo')}
              aria-expanded={menu === 'add'}
              onClick={() => setMenu((cur) => (cur === 'add' ? null : 'add'))}
              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-full text-[var(--c-text)] transition-colors hover:bg-[var(--c-surfaceAlt)] disabled:opacity-45"
            >
              <motion.span
                animate={{ rotate: menu === 'add' ? 45 : 0 }}
                transition={reduceMotion ? { duration: 0 } : { type: 'spring', stiffness: 480, damping: 28 }}
                className="inline-flex"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
              </motion.span>
            </button>

            <AnimatePresence>
              {menu === 'add' && (
                <motion.div
                  role="menu"
                  initial={reduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.94, y: 6 }}
                  animate={{ opacity: 1, scale: 1, y: 0 }}
                  exit={reduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: 4 }}
                  transition={reduceMotion ? { duration: 0 } : { duration: 0.15 }}
                  className="absolute bottom-[calc(100%+8px)] left-0 z-40 w-60 rounded-2xl border border-[var(--c-border)] bg-[var(--c-surface)] p-1.5 shadow-lg"
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenu(null);
                      docInputRef.current?.click();
                    }}
                    className="flex min-h-11 w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-xs font-medium text-[var(--c-text)] hover:bg-[var(--c-surfaceAlt)]"
                  >
                    <Paperclip className="h-4 w-4 text-[var(--c-textMuted)]" aria-hidden="true" />
                    <span>{copy('Upload CSV, Excel, or PDF')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenu(null);
                      imageInputRef.current?.click();
                    }}
                    className="flex min-h-11 w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-xs font-medium text-[var(--c-text)] hover:bg-[var(--c-surfaceAlt)]"
                  >
                    <ImageIcon className="h-4 w-4 text-[var(--c-textMuted)]" aria-hidden="true" />
                    <span>{copy('Add stock or invoice photo')}</span>
                  </button>
                </motion.div>
              )}
            </AnimatePresence>

            <input
              ref={docInputRef}
              type="file"
              accept=".csv,.xlsx,.pdf,application/pdf,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              className="sr-only"
              aria-label={copy('Attach CSV, Excel, or PDF')}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void handlePickedFile(file);
              }}
            />
            <input
              ref={imageInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              className="sr-only"
              aria-label={copy('Attach stock or invoice photo')}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void handlePickedFile(file);
              }}
            />
          </div>

          {/* Fast / Deep mode toggle pill */}
          {onSpeedModeChange && (
            <div className="relative" data-composer-menu={uid}>
              <button
                type="button"
                aria-haspopup="listbox"
                aria-expanded={menu === 'mode'}
                aria-label={copy('Model speed mode')}
                onClick={() => setMenu((cur) => (cur === 'mode' ? null : 'mode'))}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] px-3 text-xs font-medium text-[var(--c-text)] transition-colors hover:border-[var(--c-borderStrong)]"
              >
                {speedMode === 'deep' ? (
                  <Sparkles className="h-3.5 w-3.5 text-[var(--c-primary)]" aria-hidden="true" />
                ) : (
                  <Zap className="h-3.5 w-3.5 text-[var(--c-primary)]" aria-hidden="true" />
                )}
                <span>{speedMode === 'deep' ? copy('Deep') : copy('Fast')}</span>
                <ChevronDown className="h-3 w-3 text-[var(--c-textMuted)]" aria-hidden="true" />
              </button>

              <AnimatePresence>
                {menu === 'mode' && (
                  <motion.div
                    role="listbox"
                    aria-label={copy('Choose model speed')}
                    initial={reduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.94, y: 6 }}
                    animate={{ opacity: 1, scale: 1, y: 0 }}
                    exit={reduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: 4 }}
                    transition={reduceMotion ? { duration: 0 } : { duration: 0.15 }}
                    className="absolute bottom-[calc(100%+8px)] left-0 z-40 w-64 rounded-2xl border border-[var(--c-border)] bg-[var(--c-surface)] p-1.5 shadow-lg"
                  >
                    {(
                      [
                        {
                          id: 'fast' as const,
                          label: 'Fast',
                          note: 'Quick answers & market haul',
                          icon: Zap,
                        },
                        {
                          id: 'deep' as const,
                          label: 'Deep',
                          note: 'Handwriting, tricky invoices & analysis',
                          icon: Sparkles,
                        },
                      ] as const
                    ).map((opt) => {
                      const selected = speedMode === opt.id;
                      const Icon = opt.icon;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          onClick={() => {
                            onSpeedModeChange(opt.id);
                            setMenu(null);
                            playUiCue('pop', { enabled: soundEnabled });
                          }}
                          className={cn(
                            'flex min-h-11 w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors',
                            selected ? 'bg-[var(--c-surfaceAlt)]' : 'hover:bg-[var(--c-surfaceAlt)]',
                          )}
                        >
                          <Icon className="h-4 w-4 shrink-0 text-[var(--c-primary)]" aria-hidden="true" />
                          <span className="min-w-0 flex-1">
                            <span className="block text-xs font-semibold text-[var(--c-text)]">
                              {copy(opt.label)}
                            </span>
                            <span className="block truncate text-[11px] text-[var(--c-textMuted)]">
                              {copy(opt.note)}
                            </span>
                          </span>
                          {selected && (
                            <Check className="h-4 w-4 shrink-0 text-[var(--c-primary)]" aria-hidden="true" />
                          )}
                        </button>
                      );
                    })}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          )}

          {/* Market prices toggle pill */}
          {onMarketPriceLookupChange && (
            <button
              type="button"
              aria-pressed={marketPriceLookup}
              aria-label={copy('Market prices lookup')}
              onClick={() => {
                onMarketPriceLookupChange(!marketPriceLookup);
                playUiCue('pop', { enabled: soundEnabled });
              }}
              className={cn(
                'inline-flex min-h-11 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors',
                marketPriceLookup
                  ? 'border-[color-mix(in_oklch,var(--c-primary)_45%,var(--c-border))] bg-[color-mix(in_oklch,var(--c-primary)_11%,var(--c-surface))] text-[var(--c-primary)]'
                  : 'border-[var(--c-border)] bg-transparent text-[var(--c-textMuted)] hover:bg-[var(--c-surfaceAlt)] hover:text-[var(--c-text)]',
              )}
            >
              <Globe className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="hidden sm:inline">{copy('Market prices')}</span>
            </button>
          )}

          {/* Right controls: Live Haul, Mic, Send / Stop */}
          <div className="ml-auto flex items-center gap-1.5">
            {onToggleLiveHaul && (
              <button
                type="button"
                disabled={!isOnline}
                aria-pressed={liveHaulActive}
                aria-label={copy('Toggle Live Haul dictation')}
                onClick={() => {
                  onToggleLiveHaul();
                  playUiCue('pop', { enabled: soundEnabled });
                }}
                className={cn(
                  'inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors disabled:opacity-45',
                  liveHaulActive
                    ? 'border-[color-mix(in_oklch,var(--c-success)_45%,var(--c-border))] bg-[color-mix(in_oklch,var(--c-success)_12%,var(--c-surface))] text-[var(--c-success-ink)]'
                    : 'border-[var(--c-border)] bg-transparent text-[var(--c-text)] hover:bg-[var(--c-surfaceAlt)]',
                )}
              >
                <AudioLines className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="hidden sm:inline">{copy('Live Haul')}</span>
              </button>
            )}

            {onStartMic && (
              <button
                type="button"
                disabled={busy || micDisabled}
                aria-label={copy('Start voice recording')}
                title={copy(isOnline ? 'Record voice note' : 'Record offline voice note')}
                onClick={onStartMic}
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-full border border-[var(--c-border)] bg-transparent text-[var(--c-text)] transition-colors hover:bg-[var(--c-surfaceAlt)] disabled:opacity-45"
              >
                <Mic className="h-4 w-4" aria-hidden="true" />
              </button>
            )}

            <button
              type="button"
              disabled={!canSend}
              aria-label={busy ? copy('Stop response') : copy('Send message')}
              onClick={handlePrimaryAction}
              className={cn(
                'relative inline-flex min-h-11 min-w-11 items-center justify-center rounded-full transition-colors disabled:opacity-45',
                busy
                  ? 'bg-[var(--c-text)] text-[var(--c-surface)]'
                  : 'bg-[var(--c-primary)] text-[var(--c-primaryFg)] hover:bg-[var(--c-primaryHover)]',
              )}
            >
              {busy && !reduceMotion && (
                <motion.svg
                  viewBox="0 0 48 48"
                  className="pointer-events-none absolute -inset-1 h-[calc(100%+8px)] w-[calc(100%+8px)]"
                  animate={{ rotate: 360 }}
                  transition={{ duration: 1.1, repeat: Infinity, ease: 'linear' }}
                  aria-hidden="true"
                >
                  <circle
                    cx="24"
                    cy="24"
                    r="21"
                    fill="none"
                    stroke="var(--c-primary)"
                    strokeWidth="2.25"
                    strokeLinecap="round"
                    strokeDasharray="34 100"
                  />
                </motion.svg>
              )}
              {busy ? (
                <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
              ) : (
                <ArrowUp className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>

        {/* Drag-and-drop overlay */}
        <AnimatePresence>
          {dragging && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="pointer-events-none absolute inset-0 grid place-items-center rounded-[22px] bg-[color-mix(in_oklch,var(--c-primary)_8%,transparent)] backdrop-blur-[2px]"
            >
              <span className="inline-flex items-center gap-2 rounded-full border border-[var(--c-primary)] bg-[var(--c-surface)] px-4 py-2 text-xs font-semibold text-[var(--c-primary)] shadow-md">
                <Paperclip className="h-3.5 w-3.5" aria-hidden="true" />
                {copy('Drop CSV, Excel, PDF, or photo to attach')}
              </span>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </MotionConfig>
  );
}
