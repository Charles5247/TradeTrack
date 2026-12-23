'use client';

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { AnimatePresence, LayoutGroup, MotionConfig, motion } from 'framer-motion';
import {
  ArrowRight,
  Bell,
  BookMarked,
  ChartNoAxesColumnIncreasing,
  Check,
  ClipboardList,
  History,
  LayoutPanelLeft,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  Package,
  ReceiptText,
  Upload,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { Drawer } from 'vaul';
import { useCopy } from '@/i18n/text';
import { useOnlineStatus } from '@/hooks/use-online-status';
import { useAuthStore } from '@/store';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  appendLiveHaulRows,
  clearStockReview,
  createStockReview,
  isStockReviewFullyDone,
  loadStockReview,
  resumeLegacyStockReview,
  type StockReviewDraft,
  type StockReviewRow,
  type StockReviewScope,
} from '@/lib/ai/stock-review-draft';
import { readStockIntakeSpreadsheet } from '@/lib/imports/stock-intake-file';
import type { ImportRow } from '@/lib/imports/preview';
import type {
  AgentStepEvent,
  AgentTurnResult,
  CanvasViewState,
  ChatStreamEvent,
  ConversationMessage,
  OpenStockDraftSummary,
  PendingDraftPatchBundle,
} from '@/lib/ai/harness/types';
import type {
  InventoryOperationRecord,
  InventoryUpdateRequestItem,
} from '@/lib/ai/inventory-update-contract';
import type { BusinessAnalyticsResponse } from '@/lib/ai/analytics-contract';
import type { AISpeedMode } from '@/lib/ai/types';
import { generateId } from '@/lib/utils/id';
import { StockReceivingReview } from '@/components/ai/stock-receiving-review';
import { InvoiceOrderReview } from '@/components/ai/invoice-order-review';
import { AnalyticsCanvas } from '@/components/ai/analytics-canvas';
import { InventoryUpdateReview } from '@/components/ai/inventory-update-review';
import { ChatPane } from '@/components/ai/chat-pane';
import type {
  ChatAttachmentDraft,
  ChatPaneMessage,
  SendChatMessageInput,
} from '@/components/ai/chat-types';
import { SessionHistoryDrawer } from '@/components/ai/session-history-drawer';
import { MemoryInspectorDrawer } from '@/components/ai/memory-inspector-drawer';
import { isSoundEnabled, setSoundEnabled } from '@/lib/ai/ui-sound';
import styles from './assistant-workspace.module.css';

export interface AssistantWorkspaceProps {
  scope: StockReviewScope;
  initialConversationId?: string | null;
}

const DELIVERY_CHANNELS = ['in_app', 'email', 'sms'] as const;
const CHAT_RAIL_STORAGE_KEY = 'trackasuwa.ai.chatRailWidth';
const CHAT_RAIL_DEFAULT = 400;
const CHAT_RAIL_MIN = 320;
const CHAT_RAIL_MAX = 540;
const MAX_PDF_BYTES = 4 * 1024 * 1024;
const SPLIT_SPRING = { type: 'spring' as const, stiffness: 320, damping: 32 };

function parseHashRoute(hash: string): {
  canvas: CanvasViewState | null;
  openDelivery: boolean;
  openHistory: boolean;
} {
  switch (hash) {
    case '#inventory':
      return {
        canvas: { type: 'stock_review', jobId: 'active' },
        openDelivery: false,
        openHistory: false,
      };
    case '#insights':
      return {
        canvas: { type: 'analytics', preset: '30d', warehouseId: 'all', activeTab: 'top' },
        openDelivery: false,
        openHistory: false,
      };
    case '#stock-watch':
      return {
        canvas: { type: 'analytics', preset: '30d', warehouseId: 'all', activeTab: 'low_stock' },
        openDelivery: false,
        openHistory: false,
      };
    case '#invoice-comparison':
      return {
        canvas: { type: 'invoice_compare' },
        openDelivery: false,
        openHistory: false,
      };
    case '#delivery-settings':
      return { canvas: null, openDelivery: true, openHistory: false };
    case '#tasks':
      return { canvas: null, openDelivery: false, openHistory: true };
    default:
      return { canvas: null, openDelivery: false, openHistory: false };
  }
}

function canvasLabel(canvas: CanvasViewState): string {
  switch (canvas.type) {
    case 'stock_review':
      return 'Stock receiving';
    case 'inventory_update':
      return 'Inventory update';
    case 'analytics':
      return 'Business analytics';
    case 'invoice_compare':
      return 'Invoice comparison';
    default:
      return 'Workspace';
  }
}

async function prepareStockImage(file: File): Promise<string> {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
    throw new Error('Choose a JPEG, PNG, or WebP photo.');
  }
  const image = new Image();
  const url = URL.createObjectURL(file);
  try {
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('Could not open this photo.'));
      image.src = url;
    });
    const scale = Math.min(1, 1600 / Math.max(image.width || 1, image.height || 1));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('This device cannot prepare the photo.');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const encoded = canvas.toDataURL('image/jpeg', 0.78);
    const commaIndex = encoded.indexOf(',');
    const base64 = commaIndex >= 0 ? encoded.slice(commaIndex + 1) : encoded;
    if (Math.ceil((base64.length * 3) / 4) > 2_000_000) {
      throw new Error('Photo is too large after resizing. Try a clearer, closer photo.');
    }
    return encoded;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function prepareStockPdf(file: File): Promise<string> {
  if (file.size <= 0 || file.size > MAX_PDF_BYTES) {
    throw new Error('Choose a PDF invoice or stock list up to 4 MB.');
  }
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (
    bytes.length < 5 ||
    bytes[0] !== 0x25 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x44 ||
    bytes[3] !== 0x46 ||
    bytes[4] !== 0x2d
  ) {
    throw new Error('Choose a valid PDF file.');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return `data:application/pdf;base64,${btoa(binary)}`;
}

function clampChatRailWidth(value: number): number {
  if (!Number.isFinite(value)) return CHAT_RAIL_DEFAULT;
  return Math.min(CHAT_RAIL_MAX, Math.max(CHAT_RAIL_MIN, Math.round(value)));
}

function readStoredChatRailWidth(): number {
  if (typeof window === 'undefined') return CHAT_RAIL_DEFAULT;
  try {
    const raw = window.sessionStorage.getItem(CHAT_RAIL_STORAGE_KEY);
    if (!raw) return CHAT_RAIL_DEFAULT;
    return clampChatRailWidth(Number(raw));
  } catch {
    return CHAT_RAIL_DEFAULT;
  }
}

function toChatPaneMessage(msg: ConversationMessage): ChatPaneMessage {
  return {
    id: msg.id,
    role: msg.role,
    inputMode: msg.inputMode,
    content: msg.content,
    createdAt: msg.createdAt,
    canvasTarget: msg.structuredPayload?.activeCanvas ?? null,
    ...(msg.structuredPayload?.steps ? { steps: msg.structuredPayload.steps } : {}),
    ...(msg.structuredPayload?.marketPrices
      ? { marketPrices: msg.structuredPayload.marketPrices }
      : {}),
  };
}

function buildOpenStockDraftSummary(
  proposal: StockReviewDraft | null,
  draftRows: StockReviewRow[],
): OpenStockDraftSummary | undefined {
  if (!proposal) return undefined;
  const rowsToSummarize = draftRows.length > 0 ? draftRows : proposal.rows ?? [];
  return {
    jobId: proposal.job,
    rowCount: rowsToSummarize.length || proposal.sourceRows.length,
    rows: rowsToSummarize.slice(0, 200).map((row, index) => ({
      rowIndex: index,
      name: row.newName || row.source,
      sku: row.newSku || '',
      mode: row.mode,
      productId: row.productId || null,
      warehouseId: row.warehouseId || null,
      quantity: row.quantity || null,
      unitCost: row.unitCost || null,
      sellingPrice: row.sellingPrice || null,
      stockUnit: row.stockUnit || 'piece',
      state: row.state,
      excluded: Boolean(row.resolution),
    })),
  };
}

const subscribeDesktopMatch = (callback: () => void) => {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  const mql = window.matchMedia('(min-width: 1024px)');
  mql.addEventListener?.('change', callback);
  return () => mql.removeEventListener?.('change', callback);
};

const getIsDesktopMatch = () => {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return true;
  }
  return window.matchMedia('(min-width: 1024px)').matches;
};

export function AssistantWorkspace({
  scope,
  initialConversationId = null,
}: AssistantWorkspaceProps) {
  const copy = useCopy();
  const online = useOnlineStatus();

  const isDesktop = useSyncExternalStore(subscribeDesktopMatch, getIsDesktopMatch, () => true);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [mobileHashCanvasMode, setMobileHashCanvasMode] = useState(false);

  const [conversationId, setConversationId] = useState<string | null>(initialConversationId);
  const [conversationTitle, setConversationTitle] = useState('TracKasuwa assistant');
  const [messages, setMessages] = useState<ChatPaneMessage[]>([]);
  const [activeCanvas, setActiveCanvas] = useState<CanvasViewState>({ type: 'empty' });
  const [chatBusy, setChatBusy] = useState(false);
  const [liveSteps, setLiveSteps] = useState<AgentStepEvent[]>([]);
  const [streamingText, setStreamingText] = useState('');
  const [chatError, setChatError] = useState('');
  const [speedMode, setSpeedMode] = useState<AISpeedMode>('fast');
  const [marketPriceLookup, setMarketPriceLookup] = useState(false);
  const [soundEnabled, setSoundState] = useState<boolean>(() => isSoundEnabled());
  const [chatRailWidth, setChatRailWidth] = useState<number>(() => readStoredChatRailWidth());
  const [isDraggingSplit, setIsDraggingSplit] = useState(false);
  const [canvasExpanded, setCanvasExpanded] = useState(false);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [memoryRefreshSignal, setMemoryRefreshSignal] = useState(0);
  const [deliveryOpen, setDeliveryOpen] = useState(false);

  const [status, setStatus] = useState<{
    stub: boolean;
    providerAvailable?: boolean;
    channels: Record<'in_app' | 'email' | 'sms', boolean>;
    capabilities?: {
      inventoryPhoto: boolean;
      invoicePhoto: boolean;
      inventoryVoice: boolean;
      localPrices: boolean;
      priceWrites: boolean;
    };
  } | null>(null);
  const [statusError, setStatusError] = useState('');
  const [preferences, setPreferences] = useState({ in_app: false, email: false, sms: false });
  const [deliveryBusy, setDeliveryBusy] = useState(false);
  const [deliveryNotice, setDeliveryNotice] = useState('');

  const [proposal, setProposal] = useState<StockReviewDraft | null>(null);
  const [proposalAutoClosed, setProposalAutoClosed] = useState(false);
  const [draftRows, setDraftRows] = useState<StockReviewRow[]>([]);
  const [draftLoading, setDraftLoading] = useState(true);
  const [draftError, setDraftError] = useState('');
  const [receiptBusy, setReceiptBusy] = useState(false);
  const [closeBusy, setCloseBusy] = useState(false);
  const [intakeText, setIntakeText] = useState('');
  const [intakeSource, setIntakeSource] = useState<{
    kind: 'csv' | 'xlsx';
    text: string;
    file_name: string;
  } | null>(null);
  const [intakeImage, setIntakeImage] = useState<{ dataUrl: string; fileName: string } | null>(null);
  const [intakePdf, setIntakePdf] = useState<ChatAttachmentDraft | null>(null);
  const [intakeBusy, setIntakeBusy] = useState(false);
  const [intakeNotice, setIntakeNotice] = useState('');
  const [pendingPatchBundle, setPendingPatchBundle] = useState<PendingDraftPatchBundle | null>(null);
  const [pendingDraftCollision, setPendingDraftCollision] = useState<{
    jobId: string;
    rows: ImportRow[];
    existingJobId: string;
    existingRowCount: number;
    canReplace: boolean;
  } | null>(null);
  const [collisionBusy, setCollisionBusy] = useState(false);

  const [operationsById, setOperationsById] = useState<Record<string, InventoryOperationRecord>>({});
  const [operationLoadError, setOperationLoadError] = useState('');
  const [analyticsInitialData, setAnalyticsInitialData] =
    useState<BusinessAnalyticsResponse | null>(null);

  const mounted = useRef(true);
  const draftRequest = useRef(0);
  const chatRunning = useRef(false);
  const chatAbortRef = useRef<AbortController | null>(null);
  const splitRef = useRef<HTMLDivElement>(null);

  const updateChatRailWidth = useCallback((next: number | ((prev: number) => number)) => {
    setChatRailWidth(prev => {
      const target = typeof next === 'function' ? next(prev) : next;
      const clamped = clampChatRailWidth(target);
      try {
        window.sessionStorage.setItem(CHAT_RAIL_STORAGE_KEY, String(clamped));
      } catch {
        /* Ignore sessionStorage restrictions. */
      }
      return clamped;
    });
  }, []);

  const sameAccount = useCallback(() => {
    const current = useAuthStore.getState().user;
    return (
      mounted.current &&
      current?.id === scope.ownerId &&
      current.organization_id === scope.organizationId &&
      current.role === 'business_owner' &&
      current.status === 'active'
    );
  }, [scope.organizationId, scope.ownerId]);

  const restoreDraft = useCallback(async () => {
    const request = ++draftRequest.current;
    const canUpdate = () => request === draftRequest.current && sameAccount();
    try {
      const current = await loadStockReview(scope);
      if (!canUpdate()) return;
      const saved =
        current || (navigator.onLine ? await resumeLegacyStockReview(scope) : null);
      if (!canUpdate()) return;
      setProposal(saved);
      setDraftRows(saved?.rows ?? []);
      setDraftError('');
    } catch (cause) {
      if (canUpdate()) {
        setDraftError(
          cause instanceof Error ? cause.message : 'Could not open the saved stock review.',
        );
      }
    } finally {
      if (canUpdate()) setDraftLoading(false);
    }
  }, [sameAccount, scope]);

  const loadConversation = useCallback(
    async (id: string, signal?: AbortSignal) => {
      if (!online || !navigator.onLine) return;
      try {
        const response = await fetch(`/api/ai/conversations/${encodeURIComponent(id)}`, {
          cache: 'no-store',
          signal,
          headers: {
            'X-Track-Expected-Owner': scope.ownerId,
            'X-Track-Expected-Organization': scope.organizationId,
          },
        });
        const data = await response.json();
        if (!response.ok) {
          throw new Error(data.error || 'Could not load conversation.');
        }
        if (!sameAccount()) return;
        const conv = data.conversation;
        const loadedMessages = Array.isArray(data.messages)
          ? (data.messages as ConversationMessage[]).map(toChatPaneMessage)
          : [];
        setConversationId(conv.id);
        setConversationTitle(conv.title || 'TracKasuwa assistant');
        setMessages(loadedMessages);
        if (conv.activeCanvas && conv.activeCanvas.type !== 'empty') {
          setActiveCanvas(conv.activeCanvas as CanvasViewState);
        }
        const opFromMsgs = (data.messages as ConversationMessage[])
          .map(m => m.structuredPayload?.inventoryOperation as InventoryOperationRecord | undefined)
          .filter((op): op is InventoryOperationRecord => Boolean(op));
        if (opFromMsgs.length > 0) {
          setOperationsById(prev => {
            const next = { ...prev };
            for (const op of opFromMsgs) next[op.operationId] = op;
            return next;
          });
        }
        setChatError('');
      } catch (cause) {
        if (
          sameAccount() &&
          !(cause instanceof DOMException && cause.name === 'AbortError')
        ) {
          setChatError(cause instanceof Error ? cause.message : 'Could not load conversation.');
        }
      }
    },
    [online, sameAccount, scope.organizationId, scope.ownerId],
  );

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    const applyHash = () => {
      const parsed = parseHashRoute(window.location.hash);
      if (parsed.canvas) {
        setActiveCanvas(parsed.canvas);
        setMobileHashCanvasMode(true);
      } else {
        setMobileHashCanvasMode(false);
      }
      if (parsed.openDelivery) setDeliveryOpen(true);
      if (parsed.openHistory) setHistoryOpen(true);
    };

    queueMicrotask(() => {
      if (disposed) return;
      applyHash();
      void restoreDraft();
    });

    const handlePanelReview = () => {
      setActiveCanvas({ type: 'stock_review', jobId: 'active' });
      setMobileHashCanvasMode(true);
      setDraftLoading(true);
      void restoreDraft();
    };

    window.addEventListener('trackasuwa:stock-review-opened', handlePanelReview);
    window.addEventListener('hashchange', applyHash);
    window.addEventListener('popstate', applyHash);
    return () => {
      disposed = true;
      draftRequest.current += 1;
      window.removeEventListener('trackasuwa:stock-review-opened', handlePanelReview);
      window.removeEventListener('hashchange', applyHash);
      window.removeEventListener('popstate', applyHash);
    };
  }, [restoreDraft]);

  useEffect(() => {
    if (!initialConversationId || !online || !navigator.onLine) return;
    const controller = new AbortController();
    queueMicrotask(() => {
      if (!controller.signal.aborted) {
        void loadConversation(initialConversationId, controller.signal);
      }
    });
    return () => controller.abort();
  }, [initialConversationId, loadConversation, online]);

  useEffect(() => {
    if (!online || !navigator.onLine) return;
    const controller = new AbortController();
    void fetch('/api/ai', { signal: controller.signal })
      .then(async res => {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Assistant unavailable');
        if (!controller.signal.aborted && sameAccount()) {
          setStatus(data);
          if (data.preferences) setPreferences(data.preferences);
          setStatusError('');
        }
      })
      .catch(cause => {
        if (!controller.signal.aborted && sameAccount()) {
          setStatusError(cause instanceof Error ? cause.message : 'Assistant unavailable');
        }
      });
    return () => controller.abort();
  }, [online, sameAccount]);

  const activeInventoryOperationId =
    activeCanvas.type === 'inventory_update' ? activeCanvas.operationId : null;

  useEffect(() => {
    if (
      !activeInventoryOperationId ||
      operationsById[activeInventoryOperationId] ||
      !online ||
      !navigator.onLine
    ) {
      return;
    }
    const controller = new AbortController();
    void fetch('/api/ai/inventory-updates', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'X-Track-Expected-Owner': scope.ownerId,
        'X-Track-Expected-Organization': scope.organizationId,
      },
      body: JSON.stringify({
        action: 'status',
        operationId: activeInventoryOperationId,
      }),
    })
      .then(async res => {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not load update preview.');
        if (!controller.signal.aborted && sameAccount() && data.operation) {
          setOperationLoadError('');
          setOperationsById(prev => ({
            ...prev,
            [activeInventoryOperationId]: data.operation as InventoryOperationRecord,
          }));
        }
      })
      .catch(cause => {
        if (!controller.signal.aborted && sameAccount()) {
          setOperationLoadError(
            cause instanceof Error ? cause.message : 'Could not load update preview.',
          );
        }
      });
    return () => controller.abort();
  }, [
    activeInventoryOperationId,
    online,
    operationsById,
    sameAccount,
    scope.organizationId,
    scope.ownerId,
  ]);

  const applyTurnResult = useCallback(
    async (turn: AgentTurnResult, stagedJobIdInTurn: string | null = null) => {
      if (!sameAccount()) return;
      if (turn.conversationId && turn.conversationId !== conversationId) {
        setConversationId(turn.conversationId);
        if (typeof window !== 'undefined') {
          const url = new URL(window.location.href);
          url.searchParams.set('conversationId', turn.conversationId);
          window.history.replaceState(null, '', url.pathname + url.search + url.hash);
        }
      }

      const assistantMsg: ChatPaneMessage = {
        id: turn.assistantMessageId || generateId(),
        role: 'assistant',
        inputMode: 'text',
        content: turn.reply,
        createdAt: new Date().toISOString(),
        canvasTarget: turn.activeCanvas,
        ...(turn.steps?.length ? { steps: turn.steps } : {}),
        ...(turn.marketPrices?.length ? { marketPrices: turn.marketPrices } : {}),
        ...(turn.aborted ? { aborted: true } : {}),
      };
      setMessages(prev => [...prev, assistantMsg]);

      if (turn.memoriesChanged) {
        setMemoryRefreshSignal(prev => prev + 1);
      }

      if (turn.analyticsData) {
        setAnalyticsInitialData(turn.analyticsData);
      }

      if (turn.inventoryOperation) {
        setOperationsById(prev => ({
          ...prev,
          [turn.inventoryOperation!.operationId]: turn.inventoryOperation!,
        }));
      }

      let resolvedCanvas: CanvasViewState | undefined = turn.activeCanvas;

      if (turn.createdStockJob) {
        if (stagedJobIdInTurn === turn.createdStockJob.jobId) {
          resolvedCanvas = { type: 'stock_review', jobId: turn.createdStockJob.jobId };
        } else {
          const existing = await loadStockReview(scope);
          if (!sameAccount()) return;
          let activeExisting = existing;
          if (activeExisting && activeExisting.job !== turn.createdStockJob.jobId && isStockReviewFullyDone(activeExisting)) {
            try {
              await clearStockReview(scope, activeExisting);
              activeExisting = null;
            } catch {
              // Fall through to collision choice if server close fails transiently.
            }
          }
          if (!activeExisting) {
            const created = await createStockReview(
              scope,
              turn.createdStockJob.jobId,
              turn.createdStockJob.rows,
            );
            if (!sameAccount()) return;
            setProposal(created);
            setProposalAutoClosed(false);
            setDraftRows(created.rows ?? []);
            setIntakeNotice('');
            setPendingDraftCollision(null);
            resolvedCanvas = { type: 'stock_review', jobId: created.job };
          } else if (
            turn.createdStockJob.append &&
            !activeExisting.pendingApproval &&
            !activeExisting.conflict &&
            !activeExisting.rows?.some(r => r.state !== 'draft' && r.state !== 'saved')
          ) {
            const updated = await appendLiveHaulRows(scope, activeExisting, turn.createdStockJob.rows);
            if (!sameAccount()) return;
            setProposal(updated);
            setProposalAutoClosed(false);
            setDraftRows(updated.rows ?? []);
            setIntakeNotice('');
            setPendingDraftCollision(null);
            resolvedCanvas = { type: 'stock_review', jobId: updated.job };
          } else if (activeExisting.job === turn.createdStockJob.jobId && !turn.createdStockJob.append) {
            setProposal(activeExisting);
            setDraftRows(activeExisting.rows ?? []);
            resolvedCanvas = { type: 'stock_review', jobId: activeExisting.job };
          } else {
            const canReplace =
              !activeExisting.pendingApproval &&
              !activeExisting.rows?.some(r => Boolean(r.attempt) && r.state !== 'saved');
            setProposal(activeExisting);
            setDraftRows(activeExisting.rows ?? []);
            setPendingDraftCollision({
              jobId: turn.createdStockJob.jobId,
              rows: turn.createdStockJob.rows,
              existingJobId: activeExisting.job,
              existingRowCount: activeExisting.rows?.length ?? activeExisting.sourceRows.length,
              canReplace,
            });
            resolvedCanvas = { type: 'stock_review', jobId: activeExisting.job };
          }
        }
      }

      if (turn.draftPatch) {
        setPendingPatchBundle(turn.draftPatch);
      }

      if (resolvedCanvas && resolvedCanvas.type !== 'empty') {
        setActiveCanvas(resolvedCanvas);
        setCanvasExpanded(false);
      }
    },
    [conversationId, sameAccount, scope],
  );

  const stopStreaming = useCallback(() => {
    chatAbortRef.current?.abort();
  }, []);

  const sendChatTurn = useCallback(
    async (input: SendChatMessageInput): Promise<boolean> => {
      if (chatRunning.current || !online || !navigator.onLine || !sameAccount()) return false;
      chatRunning.current = true;
      const controller = new AbortController();
      chatAbortRef.current = controller;
      setChatBusy(true);
      setChatError('');
      setLiveSteps([]);
      setStreamingText('');

      const optimisticId = `local-${generateId()}`;
      setMessages(prev => [
        ...prev,
        {
          id: optimisticId,
          role: 'user',
          inputMode: input.inputMode,
          content: input.attachment ? `${input.message} (${input.attachment.fileName})` : input.message,
          createdAt: new Date().toISOString(),
        },
      ]);

      let streamedSoFar = '';
      let stagedJobIdInTurn: string | null = null;

      const handleStreamEvent = async (event: ChatStreamEvent): Promise<AgentTurnResult | 'aborted' | null> => {
        if (!sameAccount()) return null;
        if (event.type === 'step') {
          setLiveSteps(prev => {
            const others = prev.filter(item => item.step !== event.step.step);
            return [...others, event.step].sort((a, b) => a.step - b.step);
          });
          return null;
        }
        if (event.type === 'delta') {
          streamedSoFar += event.text;
          setStreamingText(streamedSoFar);
          return null;
        }
        if (event.type === 'staging_rows') {
          let existing = await loadStockReview(scope);
          if (!sameAccount()) return null;
          if (existing && event.jobId && existing.job !== event.jobId && isStockReviewFullyDone(existing)) {
            try {
              await clearStockReview(scope, existing);
              existing = null;
            } catch {
              // Keep existing if close fails transiently
            }
          }
          if (
            existing &&
            (event.mode === 'append' || input.liveHaulSegment) &&
            (!event.jobId || existing.job === event.jobId) &&
            !existing.pendingApproval &&
            !existing.conflict &&
            !existing.rows?.some(r => r.state !== 'draft' && r.state !== 'saved')
          ) {
            const updated = await appendLiveHaulRows(scope, existing, event.rows);
            if (!sameAccount()) return null;
            stagedJobIdInTurn = updated.job;
            setProposal(updated);
            setProposalAutoClosed(false);
            setDraftRows(updated.rows ?? []);
            setActiveCanvas({ type: 'stock_review', jobId: updated.job });
            setCanvasExpanded(false);
          } else if (!existing && event.jobId) {
            const created = await createStockReview(scope, event.jobId, event.rows);
            if (!sameAccount()) return null;
            stagedJobIdInTurn = created.job;
            setProposal(created);
            setProposalAutoClosed(false);
            setDraftRows(created.rows ?? []);
            setActiveCanvas({ type: 'stock_review', jobId: created.job });
            setCanvasExpanded(false);
          } else if (existing && event.jobId && existing.job === event.jobId) {
            stagedJobIdInTurn = existing.job;
            setProposal(existing);
            setProposalAutoClosed(false);
            setDraftRows(existing.rows ?? []);
            setIntakeNotice('');
            setPendingDraftCollision(null);
            setActiveCanvas({ type: 'stock_review', jobId: existing.job });
            setCanvasExpanded(false);
          }
          return null;
        }
        if (event.type === 'final') {
          return event.data;
        }
        if (event.type === 'aborted') {
          if (event.conversationId && event.conversationId !== conversationId) {
            setConversationId(event.conversationId);
          }
          const content = event.partialReply || streamedSoFar;
          if (content) {
            setMessages(prev => [
              ...prev,
              {
                id: generateId(),
                role: 'assistant',
                inputMode: 'text',
                content,
                createdAt: new Date().toISOString(),
                aborted: true,
              },
            ]);
          }
          return 'aborted';
        }
        if (event.type === 'error') {
          throw new Error(event.error || 'Assistant request failed.');
        }
        return null;
      };

      try {
        const openStockDraftSummary = buildOpenStockDraftSummary(proposal, draftRows);
        const response = await fetch('/api/ai/chat', {
          method: 'POST',
          signal: controller.signal,
          headers: {
            Accept: 'application/x-ndjson, application/json',
            'Content-Type': 'application/json',
            'X-Track-Expected-Owner': scope.ownerId,
            'X-Track-Expected-Organization': scope.organizationId,
          },
          body: JSON.stringify({
            ...(conversationId ? { conversationId } : {}),
            message: input.message,
            inputMode: input.inputMode,
            activeCanvas,
            speedMode: input.speedMode ?? speedMode,
            marketPriceLookup: input.marketPriceLookup ?? marketPriceLookup,
            ...(input.liveHaulSegment ? { liveHaulSegment: true } : {}),
            ...(openStockDraftSummary ? { openStockDraftSummary } : {}),
            pageContext: { route: '/assistant' },
            ...(input.attachment ? { attachment: input.attachment } : {}),
          }),
        });

        const contentType = response.headers.get('content-type') || '';
        if (contentType.includes('application/x-ndjson') && response.body) {
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let finalTurn: AgentTurnResult | null = null;
          let wasAborted = false;

          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';
            for (const rawLine of lines) {
              const line = rawLine.trim();
              if (!line) continue;
              const event = JSON.parse(line) as ChatStreamEvent;
              const outcome = await handleStreamEvent(event);
              if (outcome === 'aborted') wasAborted = true;
              else if (outcome) finalTurn = outcome;
            }
          }
          if (buffer.trim()) {
            const event = JSON.parse(buffer.trim()) as ChatStreamEvent;
            const outcome = await handleStreamEvent(event);
            if (outcome === 'aborted') wasAborted = true;
            else if (outcome) finalTurn = outcome;
          }
          if (wasAborted) return true;
          if (!finalTurn) throw new Error('Assistant finished without a response.');
          await applyTurnResult(finalTurn, stagedJobIdInTurn);
          return true;
        }

        const data = await response.json();
        if (!sameAccount()) return false;
        if (!response.ok) {
          throw new Error(data.error || 'Assistant request failed.');
        }
        await applyTurnResult(data as AgentTurnResult, stagedJobIdInTurn);
        return true;
      } catch (cause) {
        if (controller.signal.aborted || (cause instanceof DOMException && cause.name === 'AbortError')) {
          if (sameAccount() && streamedSoFar) {
            setMessages(prev => [
              ...prev,
              {
                id: generateId(),
                role: 'assistant',
                inputMode: 'text',
                content: streamedSoFar,
                createdAt: new Date().toISOString(),
                aborted: true,
              },
            ]);
          }
          return true;
        }
        if (sameAccount()) {
          setChatError(cause instanceof Error ? cause.message : 'Assistant request failed.');
        }
        return false;
      } finally {
        chatAbortRef.current = null;
        chatRunning.current = false;
        if (sameAccount()) {
          setChatBusy(false);
          setLiveSteps([]);
          setStreamingText('');
        }
      }
    },
    [
      activeCanvas,
      applyTurnResult,
      conversationId,
      draftRows,
      marketPriceLookup,
      online,
      proposal,
      sameAccount,
      scope,
      speedMode,
    ],
  );

  const openCanvas = useCallback(
    (next: CanvasViewState) => {
      setActiveCanvas(next);
      if (next.type === 'empty') {
        setCanvasExpanded(false);
      } else if (!isDesktop) {
        setMobileDrawerOpen(true);
      }
    },
    [isDesktop],
  );

  const handleReplaceOldDraft = useCallback(async () => {
    if (!pendingDraftCollision || collisionBusy || !online || !sameAccount()) return;
    setCollisionBusy(true);
    setIntakeNotice('');
    try {
      const existing = await loadStockReview(scope);
      if (!sameAccount()) return;
      if (existing) {
        await clearStockReview(scope, existing);
      }
      if (!sameAccount()) return;
      const created = await createStockReview(
        scope,
        pendingDraftCollision.jobId,
        pendingDraftCollision.rows,
      );
      if (!sameAccount()) return;
      setProposal(created);
      setDraftRows(created.rows ?? []);
      setPendingPatchBundle(null);
      setPendingDraftCollision(null);
      setActiveCanvas({ type: 'stock_review', jobId: created.job });
    } catch (cause) {
      if (sameAccount()) {
        setIntakeNotice(
          cause instanceof Error ? cause.message : 'Could not replace the existing stock draft.',
        );
      }
    } finally {
      if (sameAccount()) setCollisionBusy(false);
    }
  }, [collisionBusy, online, pendingDraftCollision, sameAccount, scope]);

  const closeStockReview = async () => {
    if (!navigator.onLine) {
      setIntakeNotice('Reconnect before closing this review. Your draft remains on this device.');
      return;
    }
    setCloseBusy(true);
    setIntakeNotice('');
    try {
      const current = await loadStockReview(scope);
      if (!sameAccount()) return;
      if (current && current.job !== proposal?.job) {
        throw new Error('Another stock review is now active. Reopen the assistant before closing it.');
      }
      if (current) await clearStockReview(scope, current);
      if (sameAccount()) {
        try {
          if (window.localStorage.getItem('trackasuwa.ai.stockJob') === current?.job) {
            window.localStorage.removeItem('trackasuwa.ai.stockJob');
          }
        } catch {
          /* Scoped IndexedDB remains authoritative. */
        }
        setProposal(null);
        setProposalAutoClosed(false);
        setDraftRows([]);
        setPendingPatchBundle(null);
        setIntakeNotice('Review closed. Completed stock receipts are unchanged.');
      }
    } catch (cause) {
      if (sameAccount()) {
        setIntakeNotice(cause instanceof Error ? cause.message : 'Could not close stock review.');
      }
    } finally {
      if (sameAccount()) setCloseBusy(false);
    }
  };

  const prepareStockFromIntake = async () => {
    if (intakeBusy || !online || !navigator.onLine || !sameAccount() || (proposal && !proposalAutoClosed) || draftLoading || draftError) {
      return;
    }
    if (!intakePdf && !intakeSource && !intakeImage && !intakeText.trim()) return;
    if (intakePdf) {
      const sent = await sendChatTurn({
        message: `Extract stock items from ${intakePdf.fileName}`,
        inputMode: 'file',
        attachment: intakePdf,
      });
      if (sent && sameAccount()) {
        setIntakePdf(null);
      }
      return;
    }
    setIntakeBusy(true);
    setIntakeNotice('');
    try {
      let existing = await loadStockReview(scope);
      if (!sameAccount()) return;
      if (existing && isStockReviewFullyDone(existing)) {
        try {
          await clearStockReview(scope, existing);
          existing = null;
        } catch {
          // Fall through to collision handling if server close fails transiently.
        }
      }
      const body = intakeImage
        ? { action: 'inventory_image', image: intakeImage.dataUrl }
        : intakeSource
          ? { action: 'inventory', source: intakeSource }
          : { action: 'inventory', text: intakeText };
      const response = await fetch('/api/ai', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Track-Expected-Owner': scope.ownerId,
          'X-Track-Expected-Organization': scope.organizationId,
        },
        body: JSON.stringify(body),
      });
      const result = await response.json();
      if (!sameAccount()) return;
      if (!response.ok || !result.job || !Array.isArray(result.rows)) {
        throw new Error(result.error || 'Could not prepare stock draft.');
      }
      if (existing) {
        const canReplace =
          !existing.pendingApproval &&
          !existing.rows?.some(r => Boolean(r.attempt) && r.state !== 'saved');
        setProposal(existing);
        setProposalAutoClosed(false);
        setDraftRows(existing.rows ?? []);
        setPendingDraftCollision({
          jobId: result.job,
          rows: result.rows,
          existingJobId: existing.job,
          existingRowCount: existing.rows?.length ?? existing.sourceRows.length,
          canReplace,
        });
        return;
      }
      const saved = await createStockReview(scope, result.job, result.rows);
      if (!sameAccount()) return;
      setProposal(saved);
      setProposalAutoClosed(false);
      setDraftRows(saved.rows ?? []);
      setIntakeText('');
      setIntakeSource(null);
      setIntakeImage(null);
      setIntakePdf(null);
    } catch (cause) {
      if (sameAccount()) {
        setIntakeNotice(cause instanceof Error ? cause.message : 'Could not prepare stock draft.');
      }
    } finally {
      if (sameAccount()) setIntakeBusy(false);
    }
  };

  const refreshInventoryUpdatePreview = async (items: InventoryUpdateRequestItem[]) => {
    const newOpId = generateId();
    const response = await fetch('/api/ai/inventory-updates', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Track-Expected-Owner': scope.ownerId,
        'X-Track-Expected-Organization': scope.organizationId,
      },
      body: JSON.stringify({
        action: 'preview',
        operationId: newOpId,
        items,
        ...(conversationId ? { conversationId } : {}),
      }),
    });
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error || 'Could not refresh inventory update preview.');
    }
    if (sameAccount() && data.operation) {
      const nextOp = data.operation as InventoryOperationRecord;
      setOperationsById(prev => ({ ...prev, [nextOp.operationId]: nextOp }));
      setActiveCanvas({ type: 'inventory_update', operationId: nextOp.operationId });
    }
  };

  const saveDeliveryPreferences = async () => {
    if (!online || deliveryBusy) return;
    setDeliveryBusy(true);
    setDeliveryNotice('');
    try {
      const response = await fetch('/api/ai', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Track-Expected-Owner': scope.ownerId,
          'X-Track-Expected-Organization': scope.organizationId,
        },
        body: JSON.stringify({
          action: 'preferences',
          ...preferences,
          confirm: true,
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not save delivery preferences.');
      if (sameAccount()) setDeliveryNotice(copy('Delivery preferences saved.'));
    } catch (cause) {
      if (sameAccount()) {
        setDeliveryNotice(cause instanceof Error ? cause.message : 'Could not save delivery preferences.');
      }
    } finally {
      if (sameAccount()) setDeliveryBusy(false);
    }
  };

  const analyticsFilterState: Extract<CanvasViewState, { type: 'analytics' }> = useMemo(() => {
    if (activeCanvas.type === 'analytics') return activeCanvas;
    return { type: 'analytics', preset: '30d', warehouseId: 'all', activeTab: 'top' };
  }, [activeCanvas]);

  const activeInventoryOperation =
    activeCanvas.type === 'inventory_update'
      ? operationsById[activeCanvas.operationId] ?? null
      : null;

  const renderCanvasContent = () => {
    if (activeCanvas.type === 'analytics') {
      return (
        <AnalyticsCanvas
          scope={scope}
          filterState={analyticsFilterState}
          initialData={analyticsInitialData}
          isOnline={online}
          onFilterChange={next => setActiveCanvas(next)}
          onDraftRestock={items => {
            if (!online || chatBusy || items.length === 0) return;
            const summaryList = items
              .map(item => `${item.name} (${item.sku}): ${item.suggestedQty} units`)
              .join(', ');
            setMobileDrawerOpen(false);
            void sendChatTurn({
              message: `Create a restock checklist (check warehouse transfers first, then purchase order quantities — do not mark as received stock yet) for these low-stock items: ${summaryList}`,
              inputMode: 'text',
            });
          }}
        />
      );
    }

    if (activeCanvas.type === 'inventory_update') {
      if (activeInventoryOperation) {
        return (
          <InventoryUpdateReview
            scope={scope}
            operation={activeInventoryOperation}
            isOnline={online}
            onOperationChange={next =>
              setOperationsById(prev => ({ ...prev, [next.operationId]: next }))
            }
            onRefreshPreview={refreshInventoryUpdatePreview}
            onClose={isDesktop ? () => setActiveCanvas({ type: 'empty' }) : undefined}
          />
        );
      }
      return (
        <div className={styles.canvasEmptyCard}>
          <h2>{copy('Loading inventory update preview')}</h2>
          <p>{operationLoadError || copy('Checking the latest inventory update details...')}</p>
        </div>
      );
    }

    if (activeCanvas.type === 'invoice_compare') {
      const invoiceSupported = status?.capabilities?.invoicePhoto ?? status?.stub === false;
      return invoiceSupported || !status ? (
        <InvoiceOrderReview enabled={online && !statusError} />
      ) : (
        <section className="space-y-3 rounded-xl border border-border bg-card p-6">
          <h2 className="tt-section-title">{copy('Compare supplier invoice with a purchase order')}</h2>
          <p className="text-sm text-muted-foreground">
            {copy('Photo comparison needs an online assistant connection with photo support.')}
          </p>
          <Link className="inline-flex min-h-11 items-center text-sm font-medium text-primary underline" href="/purchase-orders">
            {copy('Open purchase orders')}
          </Link>
        </section>
      );
    }

    if (activeCanvas.type === 'stock_review') {
      if (draftLoading) {
        return (
          <div className={styles.canvasEmptyCard} role="status">
            <p>{copy('Opening your saved stock review...')}</p>
          </div>
        );
      }
      if (draftError) {
        return (
          <div className={styles.canvasEmptyCard}>
            <h2>{copy('Could not open saved stock review')}</h2>
            <p role="alert" className="text-[var(--c-danger-ink)]">
              {draftError}
            </p>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setDraftLoading(true);
                setDraftError('');
                void restoreDraft();
              }}
              className="min-h-11 self-start"
            >
              {copy('Try opening saved review again')}
            </Button>
          </div>
        );
      }
      if (proposal) {
        return (
          <div id="inventory" className="space-y-4">
            {pendingDraftCollision && (
              <div
                role="alert"
                data-testid="draft-collision-banner"
                className="space-y-3 rounded-xl border border-[color-mix(in_oklch,var(--c-warn)_45%,var(--c-border))] bg-[color-mix(in_oklch,var(--c-warn)_11%,var(--c-surface))] p-4 text-sm text-[var(--c-text)]"
              >
                <div>
                  <strong className="block font-semibold text-[var(--c-warn-ink)]">
                    {copy('Another stock draft is ready')}
                  </strong>
                  <p className="mt-1 text-xs text-[var(--c-textMuted)]">
                    {copy(
                      `A new stock draft (${pendingDraftCollision.rows.length} items) arrived while an unfinished draft (${pendingDraftCollision.existingRowCount} items) is still saved on this device.`,
                    )}
                  </p>
                  {!pendingDraftCollision.canReplace && (
                    <p className="mt-1 text-xs text-[var(--c-danger-ink)]">
                      {copy('Finish or check pending receipts before replacing the existing draft.')}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    disabled={!online || collisionBusy || !pendingDraftCollision.canReplace}
                    onClick={() => void handleReplaceOldDraft()}
                    className="min-h-11"
                  >
                    {copy(collisionBusy ? 'Replacing draft...' : 'Replace old draft')}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={collisionBusy}
                    onClick={() => setPendingDraftCollision(null)}
                    className="min-h-11"
                  >
                    {copy('Keep existing draft')}
                  </Button>
                </div>
              </div>
            )}
            {intakeNotice && (
              <p role="status" className="rounded-lg border border-border bg-card px-3.5 py-2.5 text-sm text-foreground">
                {intakeNotice}
              </p>
            )}
            <StockReceivingReview
              key={proposal.job}
              job={proposal.job}
              rows={proposal.sourceRows}
              onBusyChange={setReceiptBusy}
              visible
              localPrices={status?.capabilities?.localPrices}
              priceWrites={status?.capabilities?.priceWrites}
              onBackToOverview={() => {
                if (proposalAutoClosed) {
                  setProposal(null);
                  setProposalAutoClosed(false);
                  setDraftRows([]);
                }
                setActiveCanvas({ type: 'empty' });
              }}
              pendingPatchBundle={pendingPatchBundle}
              onPatchApplied={() => setPendingPatchBundle(null)}
              onDraftRowsChange={setDraftRows}
              onReviewAutoClosed={() => {
                setProposalAutoClosed(true);
                setPendingPatchBundle(null);
                setPendingDraftCollision(null);
                try {
                  if (window.localStorage.getItem('trackasuwa.ai.stockJob') === proposal.job) {
                    window.localStorage.removeItem('trackasuwa.ai.stockJob');
                  }
                } catch {
                  /* ignore */
                }
              }}
              onStartNewStockIntake={() => {
                setProposal(null);
                setProposalAutoClosed(false);
                setDraftRows([]);
                setPendingPatchBundle(null);
                setPendingDraftCollision(null);
                setIntakeNotice('');
              }}
            />
            {!proposalAutoClosed && (
              <details className="mx-auto max-w-[850px] rounded-lg border border-border bg-card px-4 py-2 text-sm text-muted-foreground">
                <summary className="min-h-11 cursor-pointer py-2.5 font-medium text-foreground">
                  {copy('Manage this review')}
                </summary>
                <p className="mb-3">
                  {copy('Need to start over with a different list? Closing removes unapplied draft rows while keeping any receipts already saved.')}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  disabled={!online || closeBusy || receiptBusy}
                  onClick={() => void closeStockReview()}
                  className="mb-2 min-h-11"
                >
                  {copy('Close this review')}
                </Button>
              </details>
            )}
          </div>
        );
      }
      return (
        <section id="inventory" className={styles.canvasEmptyCard} aria-label={copy('Receive new stock')}>
          {!online && (
            <div role="status" className={styles.offlineBanner}>
              <div>
                <strong>{copy('You’re offline')}</strong>
                <p>
                  {copy('Saved stock reviews stay on this device. Reconnect to prepare a new stock draft.')}
                </p>
              </div>
            </div>
          )}
          <fieldset
            disabled={!online || intakeBusy || draftLoading || !!draftError || !!proposal}
            className="min-w-0 space-y-4"
          >
            <legend className="sr-only">{copy('Stock source')}</legend>
              <div className="flex items-start justify-between gap-3">
              <div>
                <h2>{copy('Add your invoice or stock list')}</h2>
                <p className="mt-1">
                  {copy('Upload a CSV, Excel, PDF (up to 4 MB), or photo, or paste item lines to prepare a reviewable stock draft.')}
                </p>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={() => {
                  setMobileHashCanvasMode(false);
                  setActiveCanvas({ type: 'empty' });
                }}
                aria-label={copy('Back to workspace overview')}
                className="min-h-11 min-w-11"
              >
                <X className="size-4" aria-hidden="true" />
              </Button>
            </div>

            {intakeNotice && (
              <div
                role="alert"
                className="rounded-xl border border-[color-mix(in_oklch,var(--c-danger)_38%,var(--c-border))] bg-[color-mix(in_oklch,var(--c-danger)_10%,var(--c-surface))] px-3.5 py-2.5 text-sm font-medium text-[var(--c-danger-ink)]"
              >
                {intakeNotice}
              </div>
            )}

            <label className="flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-[var(--c-surfaceAlt)] px-4 py-4 text-sm font-medium hover:bg-[color-mix(in_oklch,var(--c-primary)_8%,var(--c-surface))]">
              <Upload className="size-4 text-[var(--c-primary)]" aria-hidden="true" />
              <span>
                {intakePdf?.fileName ?? intakeImage?.fileName ?? intakeSource?.file_name ?? copy('Choose CSV, Excel, PDF, or stock photo')}
              </span>
              <input
                type="file"
                aria-label={copy('Stock source file')}
                accept=".csv,.xlsx,.pdf,application/pdf,image/jpeg,image/png,image/webp"
                className="sr-only"
                onChange={event => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  if (!file) return;
                  void (async () => {
                    try {
                      setIntakeNotice('');
                      if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
                        const pdfDataUrl = await prepareStockPdf(file);
                        setIntakePdf({ kind: 'pdf', pdfDataUrl, fileName: file.name });
                        setIntakeImage(null);
                        setIntakeSource(null);
                      } else if (file.type.startsWith('image/')) {
                        const dataUrl = await prepareStockImage(file);
                        setIntakeImage({ dataUrl, fileName: file.name });
                        setIntakeSource(null);
                        setIntakePdf(null);
                      } else {
                        const sheet = await readStockIntakeSpreadsheet(file);
                        setIntakeSource(sheet);
                        setIntakeText(sheet.text);
                        setIntakeImage(null);
                        setIntakePdf(null);
                      }
                    } catch (cause) {
                      setIntakeNotice(
                        cause instanceof Error ? cause.message : 'Could not read stock file.',
                      );
                    }
                  })();
                }}
              />
            </label>

            <label className="grid gap-1.5 text-sm font-medium">
              <span>{copy('Or paste supplier items')}</span>
              <Textarea
                rows={4}
                value={intakeText}
                maxLength={200000}
                placeholder={copy('Example: Rice 4 bags at 15000 each')}
                onChange={event => {
                  setIntakeText(event.target.value);
                  setIntakeSource(null);
                  setIntakeImage(null);
                  setIntakePdf(null);
                }}
                className="text-base md:text-sm"
              />
            </label>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <Link href="/imports" className="inline-flex min-h-11 items-center text-sm font-medium text-primary underline">
                {copy('Open manual product imports')}
              </Link>
              <Button
                type="button"
                disabled={!intakePdf && !intakeImage && !intakeSource && !intakeText.trim()}
                onClick={() => void prepareStockFromIntake()}
                className="min-h-11"
              >
                <span>{copy(intakeBusy || (chatBusy && Boolean(intakePdf)) ? 'Preparing draft...' : 'Prepare stock draft')}</span>
                <ArrowRight className="size-4" aria-hidden="true" />
              </Button>
            </div>
          </fieldset>
        </section>
      );
    }

    return (
      <section className={styles.canvasEmptyCard} aria-label={copy('Assistant workspace')}>
        <h2>{copy('Live business canvas')}</h2>
        <p>
          {copy(
            'Results from your chat appear here so you can inspect charts, verify stock receipts, or approve exact inventory updates.',
          )}
        </p>

        {proposal && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[color-mix(in_oklch,var(--c-primary)_35%,var(--c-border))] bg-[color-mix(in_oklch,var(--c-primary)_7%,var(--c-surface))] p-4">
            <div>
              <strong className="block text-sm font-semibold text-foreground">
                {copy('Saved stock receiving review')}
              </strong>
              <span className="tt-tabular text-xs text-muted-foreground">
                {proposal.sourceRows.length} {copy('items saved on this device')}
              </span>
            </div>
            <Button
              type="button"
              onClick={() => openCanvas({ type: 'stock_review', jobId: proposal.job })}
              className="min-h-11"
            >
              <span>{copy('Resume stock review')}</span>
              <ArrowRight className="size-4" aria-hidden="true" />
            </Button>
          </div>
        )}

        <div className={styles.quickLaunchGrid}>
          <button
            type="button"
            onClick={() =>
              openCanvas({
                type: 'analytics',
                preset: '30d',
                warehouseId: 'all',
                activeTab: 'top',
              })
            }
            className={styles.quickLaunchBtn}
          >
            <ChartNoAxesColumnIncreasing className="mt-0.5 size-5 shrink-0 text-[var(--c-primary)]" aria-hidden="true" />
            <div>
              <strong>{copy('Sales & profit analytics')}</strong>
              <small>{copy('Daily trend, payment mix, margins, and slow stock.')}</small>
            </div>
          </button>

          <button
            type="button"
            onClick={() =>
              openCanvas({ type: 'stock_review', jobId: proposal?.job ?? 'active' })
            }
            className={styles.quickLaunchBtn}
          >
            <ReceiptText className="mt-0.5 size-5 shrink-0 text-[var(--c-primary)]" aria-hidden="true" />
            <div>
              <strong>{copy(proposal ? 'Resume stock review' : 'Receive new stock')}</strong>
              <small>{copy('Check CSV, Excel, photos, or supplier lists before saving.')}</small>
            </div>
          </button>

          <button
            type="button"
            onClick={() =>
              openCanvas({
                type: 'analytics',
                preset: '30d',
                warehouseId: 'all',
                activeTab: 'low_stock',
              })
            }
            className={styles.quickLaunchBtn}
          >
            <Package className="mt-0.5 size-5 shrink-0 text-[var(--c-primary)]" aria-hidden="true" />
            <div>
              <strong>{copy('Low stock & reorder watch')}</strong>
              <small>{copy('See days of cover left and draft restock quantities.')}</small>
            </div>
          </button>

          <button
            type="button"
            onClick={() => openCanvas({ type: 'invoice_compare' })}
            className={styles.quickLaunchBtn}
          >
            <ClipboardList className="mt-0.5 size-5 shrink-0 text-[var(--c-primary)]" aria-hidden="true" />
            <div>
              <strong>{copy('Compare supplier invoice')}</strong>
              <small>{copy('Check invoice quantities and costs against a sent order.')}</small>
            </div>
          </button>
        </div>
      </section>
    );
  };

  const activeCanvasTitle = canvasLabel(activeCanvas);
  const isCentered = isDesktop && activeCanvas.type === 'empty';
  const showDesktopCanvas = isDesktop && activeCanvas.type !== 'empty';

  return (
    <MotionConfig reducedMotion="user">
      <div className={styles.shell}>
        <header className={styles.topbar}>
          <div className={styles.topbarBrand}>
            <h1 className={styles.topbarTitle}>{copy(conversationTitle)}</h1>
            <span className={styles.contextPill}>
              <span className={styles.statusDot} data-offline={!online} aria-hidden="true" />
              <span>{copy(online ? 'Online' : 'Offline')}</span>
            </span>
            {activeCanvas.type !== 'empty' && (
              <span className={styles.contextPill}>{copy(activeCanvasTitle)}</span>
            )}
          </div>

          <div className={styles.topbarControls}>
            <button
              type="button"
              aria-pressed={activeCanvas.type === 'analytics'}
              onClick={() =>
                openCanvas({
                  type: 'analytics',
                  preset: '30d',
                  warehouseId: 'all',
                  activeTab: 'top',
                })
              }
              aria-label={copy('Open analytics')}
              className={styles.iconBtn}
            >
              <ChartNoAxesColumnIncreasing className="size-4" aria-hidden="true" />
              <span className="hidden lg:inline">{copy('Analytics')}</span>
            </button>

            <button
              type="button"
              aria-pressed={activeCanvas.type === 'stock_review'}
              onClick={() =>
                openCanvas({ type: 'stock_review', jobId: proposal?.job ?? 'active' })
              }
              aria-label={copy(proposal ? 'Resume stock review' : 'Receive stock')}
              className={styles.iconBtn}
            >
              <ReceiptText className="size-4" aria-hidden="true" />
              <span className="hidden lg:inline">
                {copy(proposal ? 'Resume stock review' : 'Stock review')}
              </span>
            </button>

            <button
              type="button"
              aria-pressed={activeCanvas.type === 'invoice_compare'}
              onClick={() => openCanvas({ type: 'invoice_compare' })}
              aria-label={copy('Invoice check')}
              className={styles.iconBtn}
            >
              <ClipboardList className="size-4" aria-hidden="true" />
              <span className="hidden xl:inline">{copy('Invoice check')}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setConversationId(null);
                setConversationTitle('TracKasuwa assistant');
                setMessages([]);
                setChatError('');
                setCanvasExpanded(false);
                setActiveCanvas({ type: 'empty' });
                if (typeof window !== 'undefined') {
                  const url = new URL(window.location.href);
                  url.searchParams.delete('conversationId');
                  window.history.replaceState(null, '', url.pathname + url.search + url.hash);
                }
              }}
              aria-label={copy('New chat')}
              title={copy('New chat')}
              className={styles.iconBtn}
            >
              <MessageSquarePlus className="size-4" aria-hidden="true" />
              <span className="hidden 2xl:inline">{copy('New chat')}</span>
            </button>

            <button
              type="button"
              onClick={() => setHistoryOpen(true)}
              aria-label={copy('Conversation history')}
              title={copy('History')}
              className={styles.iconBtn}
            >
              <History className="size-4" aria-hidden="true" />
              <span className="hidden 2xl:inline">{copy('History')}</span>
            </button>

            <button
              type="button"
              onClick={() => setMemoryOpen(true)}
              aria-label={copy('Saved shop memory')}
              title={copy('Memory')}
              className={styles.iconBtn}
            >
              <BookMarked className="size-4" aria-hidden="true" />
              <span className="hidden 2xl:inline">{copy('Memory')}</span>
            </button>

            <button
              type="button"
              onClick={() => setDeliveryOpen(true)}
              aria-label={copy('Delivery settings')}
              title={copy('Delivery')}
              className={styles.iconBtn}
            >
              <Bell className="size-4" aria-hidden="true" />
              <span className="hidden 2xl:inline">{copy('Delivery')}</span>
            </button>

            <button
              type="button"
              aria-pressed={soundEnabled}
              onClick={() => {
                const next = !soundEnabled;
                setSoundEnabled(next);
                setSoundState(next);
              }}
              aria-label={copy(soundEnabled ? 'Mute sound cues' : 'Enable sound cues')}
              title={copy(soundEnabled ? 'Sound cues on' : 'Sound cues off')}
              className={styles.iconBtn}
            >
              {soundEnabled ? (
                <Volume2 className="size-4" aria-hidden="true" />
              ) : (
                <VolumeX className="size-4" aria-hidden="true" />
              )}
              <span className="hidden 2xl:inline">
                {copy(soundEnabled ? 'Sound on' : 'Sound off')}
              </span>
            </button>
          </div>
        </header>

      {!isDesktop && mobileHashCanvasMode && activeCanvas.type !== 'empty' ? (
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
          <div className="flex items-center justify-between gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setMobileHashCanvasMode(false);
                if (typeof window !== 'undefined' && window.location.hash) {
                  window.history.replaceState(
                    null,
                    '',
                    window.location.pathname + window.location.search,
                  );
                }
              }}
              className="min-h-11"
            >
              <span>{copy('Open Assistant Chat')}</span>
            </Button>
            <span className={styles.contextPill}>{copy(activeCanvasTitle)}</span>
          </div>
          {renderCanvasContent()}
        </div>
      ) : (
        <>
          <div className={styles.mobileCanvasPillBar}>
            <button
              type="button"
              onClick={() => setMobileDrawerOpen(true)}
              className={styles.mobileCanvasPillBtn}
            >
              <span className="flex items-center gap-2">
                <LayoutPanelLeft className="size-4 text-[var(--c-primary)]" aria-hidden="true" />
                <span>
                  {activeCanvas.type === 'empty'
                    ? copy('Open business workspace')
                    : `${copy('Open Canvas')}: ${copy(activeCanvasTitle)}`}
                </span>
              </span>
              <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
            </button>
          </div>

          <LayoutGroup>
            <div
              ref={splitRef}
              className={styles.split}
              data-centered={isCentered ? 'true' : undefined}
              style={
                isDesktop && !isCentered && !canvasExpanded
                  ? ({ '--ws-chat-w': `${chatRailWidth}px` } as React.CSSProperties)
                  : undefined
              }
            >
              {(!isDesktop || !canvasExpanded || isCentered) && (
                <motion.section
                  layout
                  transition={SPLIT_SPRING}
                  className={styles.chatColumn}
                  aria-label={copy('Assistant conversation')}
                >
                  {(activeCanvas.type !== 'empty' || proposal) && (
                    <div className={styles.mobileCanvasSummaryCard}>
                      <div className="min-w-0">
                        <strong className="block truncate text-sm font-semibold text-foreground">
                          {copy(activeCanvas.type === 'empty' ? 'Saved stock review' : activeCanvasTitle)}
                        </strong>
                        <span className="text-xs text-muted-foreground">
                          {copy('Tap to inspect and approve on Canvas')}
                        </span>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => {
                          if (activeCanvas.type === 'empty' && proposal) {
                            setActiveCanvas({ type: 'stock_review', jobId: proposal.job });
                          }
                          setMobileDrawerOpen(true);
                        }}
                        className="min-h-11 shrink-0"
                      >
                        {copy('Open')}
                      </Button>
                    </div>
                  )}

                  <ChatPane
                    scope={scope}
                    messages={messages}
                    isOnline={online}
                    busy={chatBusy}
                    liveSteps={liveSteps}
                    streamingText={streamingText}
                    error={chatError}
                    centered={isCentered}
                    speedMode={speedMode}
                    onSpeedModeChange={setSpeedMode}
                    marketPriceLookup={marketPriceLookup}
                    onMarketPriceLookupChange={setMarketPriceLookup}
                    soundEnabled={soundEnabled}
                    hasActiveDraft={Boolean(proposal)}
                    onSendMessage={sendChatTurn}
                    onStopStreaming={stopStreaming}
                    onOpenCanvas={openCanvas}
                    onError={setChatError}
                  />
                </motion.section>
              )}

              {showDesktopCanvas && !canvasExpanded && (
                <div
                  role="separator"
                  tabIndex={0}
                  aria-orientation="vertical"
                  aria-label={copy('Resize chat and canvas panels')}
                  aria-valuemin={CHAT_RAIL_MIN}
                  aria-valuemax={CHAT_RAIL_MAX}
                  aria-valuenow={chatRailWidth}
                  data-dragging={isDraggingSplit ? 'true' : undefined}
                  className={styles.resizeHandle}
                  onDoubleClick={() => updateChatRailWidth(CHAT_RAIL_DEFAULT)}
                  onKeyDown={event => {
                    const step = event.shiftKey ? 32 : 16;
                    if (event.key === 'ArrowLeft') {
                      event.preventDefault();
                      updateChatRailWidth(prev => prev - step);
                    } else if (event.key === 'ArrowRight') {
                      event.preventDefault();
                      updateChatRailWidth(prev => prev + step);
                    } else if (event.key === 'Home') {
                      event.preventDefault();
                      updateChatRailWidth(CHAT_RAIL_MIN);
                    } else if (event.key === 'End') {
                      event.preventDefault();
                      updateChatRailWidth(CHAT_RAIL_MAX);
                    }
                  }}
                  onPointerDown={event => {
                    event.preventDefault();
                    setIsDraggingSplit(true);
                    const onMove = (moveEvent: PointerEvent) => {
                      const rect = splitRef.current?.getBoundingClientRect();
                      if (!rect) return;
                      updateChatRailWidth(moveEvent.clientX - rect.left);
                    };
                    const onUp = () => {
                      setIsDraggingSplit(false);
                      window.removeEventListener('pointermove', onMove);
                      window.removeEventListener('pointerup', onUp);
                      window.removeEventListener('pointercancel', onUp);
                    };
                    window.addEventListener('pointermove', onMove);
                    window.addEventListener('pointerup', onUp);
                    window.addEventListener('pointercancel', onUp);
                  }}
                >
                  <span className={styles.resizeGrip} aria-hidden="true" />
                </div>
              )}

              <AnimatePresence initial={false}>
                {showDesktopCanvas && (
                  <motion.section
                    key="desktop-canvas"
                    layout
                    initial={{ opacity: 0, x: 18 }}
                    animate={{ opacity: 1, x: 0 }}
                    exit={{ opacity: 0, x: 18 }}
                    transition={SPLIT_SPRING}
                    className={styles.canvasColumn}
                    aria-label={copy('Interactive workspace canvas')}
                  >
                    <div className={styles.canvasToolbar}>
                      <span className="text-xs font-semibold uppercase tracking-wider text-[var(--c-textMuted)]">
                        {copy(activeCanvasTitle)}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          aria-pressed={canvasExpanded}
                          aria-label={copy(canvasExpanded ? 'Collapse canvas' : 'Expand canvas')}
                          onClick={() => setCanvasExpanded(prev => !prev)}
                          className="min-h-11 px-3 text-xs"
                        >
                          {canvasExpanded ? (
                            <Minimize2 className="size-3.5" aria-hidden="true" />
                          ) : (
                            <Maximize2 className="size-3.5" aria-hidden="true" />
                          )}
                          <span>{copy(canvasExpanded ? 'Show chat' : 'Expand')}</span>
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label={copy('Close canvas')}
                          onClick={() => {
                            setCanvasExpanded(false);
                            setActiveCanvas({ type: 'empty' });
                          }}
                          className="min-h-11 min-w-11"
                        >
                          <X className="size-4" aria-hidden="true" />
                        </Button>
                      </div>
                    </div>
                    {renderCanvasContent()}
                  </motion.section>
                )}
              </AnimatePresence>
            </div>
          </LayoutGroup>
        </>
      )}

      {!isDesktop && !mobileHashCanvasMode && (
        <Drawer.Root open={mobileDrawerOpen} onOpenChange={setMobileDrawerOpen}>
          <Drawer.Portal>
            <Drawer.Overlay className="fixed inset-0 z-40 bg-[color-mix(in_oklch,var(--c-text),transparent_55%)] backdrop-blur-[4px]" />
            <Drawer.Content className="fixed inset-x-0 bottom-0 z-50 flex h-[92dvh] flex-col rounded-t-2xl border-t border-border bg-[var(--c-bg)]">
              <div className="mx-auto mt-2.5 h-1.5 w-12 shrink-0 rounded-full bg-[var(--c-borderStrong)]" />
              <div className="flex items-center justify-between gap-2 border-b border-border bg-card px-4 py-3">
                <div className="min-w-0">
                  <Drawer.Title className="tt-head truncate text-base font-semibold">
                    {copy(activeCanvasTitle)}
                  </Drawer.Title>
                  <Drawer.Description className="text-xs text-muted-foreground">
                    {copy('Review details and approve changes safely.')}
                  </Drawer.Description>
                </div>
                <Drawer.Close asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={copy('Close canvas drawer')}
                    className="min-h-11 min-w-11"
                  >
                    <X className="size-5" aria-hidden="true" />
                  </Button>
                </Drawer.Close>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto p-4">{renderCanvasContent()}</div>
            </Drawer.Content>
          </Drawer.Portal>
        </Drawer.Root>
      )}

      <SessionHistoryDrawer
        open={historyOpen}
        onOpenChange={setHistoryOpen}
        scope={scope}
        isOnline={online}
        activeConversationId={conversationId}
        onSelectConversation={id => {
          void loadConversation(id);
        }}
        onNewConversation={() => {
          setConversationId(null);
          setConversationTitle('TracKasuwa assistant');
          setMessages([]);
          setChatError('');
          setActiveCanvas({ type: 'empty' });
        }}
        onConversationDeleted={deletedId => {
          if (deletedId === conversationId) {
            setConversationId(null);
            setConversationTitle('TracKasuwa assistant');
            setMessages([]);
          }
        }}
        onConversationRenamed={(renamedId, nextTitle) => {
          if (renamedId === conversationId) setConversationTitle(nextTitle);
        }}
      />

      <MemoryInspectorDrawer
        open={memoryOpen}
        onOpenChange={setMemoryOpen}
        scope={scope}
        isOnline={online}
        refreshSignal={memoryRefreshSignal}
      />

      <Dialog open={deliveryOpen} onOpenChange={setDeliveryOpen}>
        <DialogContent aria-label={copy('Delivery settings')}>
          <DialogHeader>
            <DialogTitle>{copy('Delivery settings')}</DialogTitle>
            <DialogDescription>
              {copy('Choose where scheduled or requested insight summaries may be delivered.')}
            </DialogDescription>
          </DialogHeader>

          <fieldset disabled={!online || deliveryBusy} className="space-y-2">
            <legend className="sr-only">{copy('Your delivery opt-ins')}</legend>
            {DELIVERY_CHANNELS.map(option => (
              <label key={option} className="flex min-h-11 items-center gap-3 text-sm">
                <input
                  type="checkbox"
                  className="size-4 shrink-0 accent-primary"
                  checked={preferences[option]}
                  disabled={status ? !status.channels[option] : false}
                  onChange={event =>
                    setPreferences(current => ({ ...current, [option]: event.target.checked }))
                  }
                />
                <span>
                  {copy(option.replace('_', ' '))}
                  {status && !status.channels[option] ? copy(' (unavailable)') : ''}
                </span>
              </label>
            ))}
          </fieldset>

          {deliveryNotice && (
            <p role="status" className="text-sm text-[var(--c-success-ink)]">
              <Check className="mr-1 inline size-4" aria-hidden="true" />
              {deliveryNotice}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
            <Link
              href="/notifications"
              className="inline-flex min-h-11 items-center text-sm text-primary underline underline-offset-4"
            >
              {copy('Open notifications')}
            </Link>
            <Button
              type="button"
              disabled={!online || deliveryBusy}
              onClick={() => void saveDeliveryPreferences()}
              className="min-h-11"
            >
              {copy(deliveryBusy ? 'Saving...' : 'Confirm delivery preferences')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      </div>
    </MotionConfig>
  );
}
