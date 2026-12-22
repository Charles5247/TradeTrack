import { autoMap, mapRows } from '@/lib/imports/preview';
import type {
  AIProvider,
  AISpeedMode,
  BusinessAggregate,
  GeminiStepResponse,
  GeminiTokenUsage,
  GeminiToolDeclaration,
  GeminiTurnMessage,
  Insight,
  SupportedAudioMime,
} from './types';

const MAX_PDF_BYTES = 4_000_000;
const MAX_PDF_DATA_URL_LENGTH = 5_600_000;

function createAbortError(): Error {
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

export async function streamMockTextChunks(
  text: string,
  onTextDelta?: (chunk: string) => void,
  abortSignal?: AbortSignal,
): Promise<string> {
  if (abortSignal?.aborted) {
    throw createAbortError();
  }
  if (!onTextDelta || !text) return text;
  const words = text.split(/(\s+)/);
  const chunkSize = 4;
  let emitted = '';
  for (let i = 0; i < words.length; i += chunkSize) {
    if (abortSignal?.aborted) {
      throw createAbortError();
    }
    const chunk = words.slice(i, i + chunkSize).join('');
    if (chunk) {
      emitted += chunk;
      onTextDelta(chunk);
    }
    await Promise.resolve();
  }
  return emitted;
}

export class MockAIProvider implements AIProvider {
  readonly name = 'mock';
  readonly stub = true;

  async mapInventory(text: string) {
    const lines = text.trim().split(/\r?\n/).filter(Boolean);
    if (!lines.length) return [];
    const delimiter = lines[0].includes('\t') ? '\t' : lines[0].includes(';') ? ';' : ',';
    const split = (line: string) => line.split(delimiter).map(s => s.trim());
    const headers = split(lines[0]);
    const mapping = autoMap(headers, 'products');
    if (mapping.name && Object.values(mapping).filter(Boolean).length >= 2) {
      return mapRows(
        lines.slice(1).map(line => Object.fromEntries(split(line).map((value, i) => [headers[i] || String(i), value]))),
        mapping,
      );
    }
    return lines.map((line, i) => {
      const match = /^(.*?)\s+(\d+)\s+(\d+(?:\.\d+)?)$/.exec(line);
      return { name: match?.[1] || line, sku: `DRAFT-${i + 1}`, opening_stock: match?.[2] || '', selling_price: match?.[3] || '', cost_price: '' };
    });
  }

  async mapInventoryImage() {
    return [
      { name: 'Golden Penny Spaghetti', sku: 'MOCK-IMG-1', opening_stock: '12', cost_price: '950.00', selling_price: '1200.00', stock_unit: 'pack' },
    ];
  }

  async mapInventoryPdf(pdfDataUrl: string) {
    const errorMessage = 'Choose a PDF document under 4 MB.';
    if (typeof pdfDataUrl !== 'string' || !pdfDataUrl || pdfDataUrl.length > MAX_PDF_DATA_URL_LENGTH) {
      throw new Error(errorMessage);
    }
    const match = /^data:application\/pdf;base64,([A-Za-z0-9+/]+={0,2})$/i.exec(pdfDataUrl);
    if (!match) throw new Error(errorMessage);
    const bytes = Buffer.from(match[1], 'base64');
    if (
      !bytes.length ||
      bytes.length > MAX_PDF_BYTES ||
      bytes.toString('base64') !== match[1] ||
      bytes.subarray(0, 5).toString('ascii') !== '%PDF-'
    ) {
      throw new Error(errorMessage);
    }
    return [
      {
        name: 'Golden Penny Spaghetti',
        sku: 'MOCK-PDF-1',
        barcode: '',
        opening_stock: '12',
        cost_price: '950.00',
        selling_price: '1200.00',
        stock_unit: 'pack',
        source_reference: 'PDF line 1',
      },
    ];
  }

  async mapInvoiceImage() {
    return [
      { name: 'Golden Penny Spaghetti', sku: 'MOCK-INV-1', barcode: '', opening_stock: '12', cost_price: '950.00', selling_price: '', stock_unit: 'pack' },
    ];
  }

  async transcribeInventoryAudio() {
    return 'Rice 5 bags 45000';
  }

  async transcribeAudio(input: {
    bytes: Uint8Array;
    mimeType: SupportedAudioMime;
    languageHint?: 'en' | 'pcm' | 'ha' | 'auto';
  }): Promise<{
    transcript: string;
    detectedLanguage: 'en' | 'pcm' | 'ha' | 'mixed' | 'unknown';
    usage?: GeminiTokenUsage;
    model?: string;
  }> {
    if (!input.bytes.length || input.bytes.length > 2_000_000) {
      throw new Error('Choose a supported voice recording under 2 MB.');
    }
    const usage: GeminiTokenUsage = { inputTokens: 120, outputTokens: 24, thoughtTokens: 0 };
    const text = new TextDecoder('utf-8', { fatal: false }).decode(input.bytes);
    const marker = /MOCK_TRANSCRIPT:([^\r\n]+)/.exec(text);
    if (marker?.[1]) {
      const detected = input.languageHint && input.languageHint !== 'auto' ? input.languageHint : 'en';
      return { transcript: marker[1].trim(), detectedLanguage: detected, usage, model: 'mock' };
    }
    if (input.languageHint === 'ha') {
      return { transcript: 'Shinkafa buhu 5 a kan Naira 45000 kowanne', detectedLanguage: 'ha', usage, model: 'mock' };
    }
    if (input.languageHint === 'pcm') {
      return { transcript: 'Abeg add 5 bags of Rice for 45000 naira each', detectedLanguage: 'pcm', usage, model: 'mock' };
    }
    return { transcript: 'Add 5 bags of Rice at 45000 Naira each', detectedLanguage: 'en', usage, model: 'mock' };
  }

  async runToolStep(input: {
    systemInstruction: string;
    messages: GeminiTurnMessage[];
    tools: GeminiToolDeclaration[];
    maxOutputTokens: number;
    speedMode?: AISpeedMode;
    abortSignal?: AbortSignal;
    onTextDelta?: (chunk: string) => void;
  }): Promise<GeminiStepResponse> {
    const modeLabel = input.speedMode === 'deep' ? 'deep' : 'fast';
    const reply = `Mock (${modeLabel}) response ready.`;
    await streamMockTextChunks(reply, input.onTextDelta, input.abortSignal);
    return {
      kind: 'final',
      reply,
      intent: 'chat',
      usage: { inputTokens: 80, outputTokens: 12, thoughtTokens: 0 },
    };
  }

  async insights(data: BusinessAggregate): Promise<Insight[]> {
    return [
      { title: 'Stub: product summary', message: `Your business has ${data.productCount} products and ${data.unitsOnHand} units on hand.`, source: 'organization-data-only' },
      { title: 'Stub: inventory review', message: data.lowStock.length ? `Review low stock: ${data.lowStock.map(p => `${p.name} (${p.quantity})`).join(', ')}.` : 'No low-stock items were found in the supplied business data.', source: 'organization-data-only' },
      { title: 'Stub: your-business sales summary', message: `${data.saleCount} recorded sales total ${data.salesTotal.toFixed(2)} in your business currency. No external market data is connected.`, source: 'organization-data-only' },
    ];
  }
}
