import type { ImportRow } from '@/lib/imports/preview';

export type AISpeedMode = 'fast' | 'deep';

export type SupportedAudioMime =
  | 'audio/webm'
  | 'audio/mp4'
  | 'audio/m4a'
  | 'audio/ogg'
  | 'audio/wav'
  | 'audio/mpeg';

export interface BusinessAggregate {
  productCount: number;
  unitsOnHand: number;
  stockCost: number;
  salesTotal: number;
  saleCount: number;
  lowStock: { name: string; quantity: number }[];
  comparison?: {
    current: { from: string; to: string; sales: number; revenue: number };
    previous: { from: string; to: string; sales: number; revenue: number };
    changePercent: number | null;
    missingItemSales: number;
    topProducts: { name: string; units: number; revenue: number }[];
  };
  analysis?: {
    windowDays: number;
    observedDays: number;
    salesTotal: number;
    saleCount: number;
    products: { name: string; stock: number; unitsSold: number; dailyUnits: number; estimatedDaysLeft: number | null }[];
    staff: { label: string; salesTotal: number; transactions: number; averageSale: number }[];
    limitations: string[];
  };
}

export interface Insight {
  title: string;
  message: string;
  source: 'organization-data-only';
}

export interface GeminiToolDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type GeminiTurnPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mime_type: string; data: string }
  | { type: 'document'; mime_type: 'application/pdf'; data: string }
  | { type: 'thought'; signature?: string }
  | { type: 'function_call'; id?: string; name: string; arguments: Record<string, unknown> }
  | { type: 'function_result'; call_id?: string; name: string; result: unknown; is_error?: boolean };

export interface GeminiTurnMessage {
  role: 'user' | 'model';
  parts: GeminiTurnPart[];
}

export interface GeminiTokenUsage {
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
}

export interface GeminiToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type GeminiStepResponse =
  | {
      kind: 'tool_calls';
      calls: GeminiToolCall[];
      thoughtSignatures?: string[];
      usage: GeminiTokenUsage;
    }
  | {
      kind: 'final';
      reply: string;
      intent?: string;
      usage: GeminiTokenUsage;
    };

export interface AIProvider {
  readonly name: string;
  readonly stub: boolean;
  mapInventory(text: string): Promise<ImportRow[]>;
  mapInventoryImage?(image: string): Promise<ImportRow[]>;
  mapInventoryPdf?(pdfDataUrl: string): Promise<ImportRow[]>;
  mapInvoiceImage?(image: string): Promise<ImportRow[]>;
  transcribeInventoryAudio?(audio: string): Promise<string>;
  transcribeAudio?(input: {
    bytes: Uint8Array;
    mimeType: SupportedAudioMime;
    languageHint?: 'en' | 'pcm' | 'ha' | 'auto';
  }): Promise<{
    transcript: string;
    detectedLanguage: 'en' | 'pcm' | 'ha' | 'mixed' | 'unknown';
    usage?: GeminiTokenUsage;
    model?: string;
  }>;
  runToolStep?(input: {
    systemInstruction: string;
    messages: GeminiTurnMessage[];
    tools: GeminiToolDeclaration[];
    maxOutputTokens: number;
    speedMode?: AISpeedMode;
    abortSignal?: AbortSignal;
    onTextDelta?: (chunk: string) => void;
  }): Promise<GeminiStepResponse>;
  insights(data: BusinessAggregate, question?: string): Promise<Insight[]>;
}

export interface DeliveryAdapter {
  readonly enabled: boolean;
  send(input: { recipient: string; title: string; message: string; idempotencyKey: string }): Promise<void>;
}
