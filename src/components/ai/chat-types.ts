import type { AgentStepEvent, CanvasViewState, ChatAttachmentKind, LanguageCode } from '@/lib/ai/harness/types';
import type { MarketPriceItemResult } from '@/lib/ai/market-price-contract';
import type { AISpeedMode } from '@/lib/ai/types';

export interface ChatPaneMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  inputMode: 'text' | 'voice' | 'file';
  content: string;
  createdAt: string;
  canvasTarget?: CanvasViewState | null;
  steps?: AgentStepEvent[];
  marketPrices?: MarketPriceItemResult[];
  streaming?: boolean;
  aborted?: boolean;
}

export interface ChatAttachmentDraft {
  kind: ChatAttachmentKind;
  text?: string;
  imageDataUrl?: string;
  pdfDataUrl?: string;
  fileName: string;
}

export interface SendChatMessageInput {
  message: string;
  inputMode: 'text' | 'voice' | 'file';
  attachment?: ChatAttachmentDraft;
  speedMode?: AISpeedMode;
  marketPriceLookup?: boolean;
  liveHaulSegment?: boolean;
}

export interface ChatPaneProps {
  scope: { ownerId: string; organizationId: string };
  messages: ChatPaneMessage[];
  isOnline: boolean;
  busy: boolean;
  liveSteps: AgentStepEvent[];
  streamingText?: string;
  error?: string;
  languageHint?: LanguageCode;
  centered?: boolean;
  speedMode?: AISpeedMode;
  onSpeedModeChange?: (mode: AISpeedMode) => void;
  marketPriceLookup?: boolean;
  onMarketPriceLookupChange?: (enabled: boolean) => void;
  soundEnabled?: boolean;
  hasActiveDraft?: boolean;
  onSendMessage: (input: SendChatMessageInput) => Promise<boolean> | boolean | void;
  onStopStreaming?: () => void;
  onOpenCanvas: (canvas: CanvasViewState) => void;
  onError?: (message: string) => void;
}
