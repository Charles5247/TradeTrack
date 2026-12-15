import { autoMap, mapRows } from '@/lib/imports/preview';
import type { AIProvider, BusinessAggregate, Insight, SupportedAudioMime } from './types';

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
  }): Promise<{ transcript: string; detectedLanguage: 'en' | 'pcm' | 'ha' | 'mixed' | 'unknown' }> {
    if (!input.bytes.length || input.bytes.length > 2_000_000) {
      throw new Error('Choose a supported voice recording under 2 MB.');
    }
    const text = new TextDecoder('utf-8', { fatal: false }).decode(input.bytes);
    const marker = /MOCK_TRANSCRIPT:([^\r\n]+)/.exec(text);
    if (marker?.[1]) {
      const detected = input.languageHint && input.languageHint !== 'auto' ? input.languageHint : 'en';
      return { transcript: marker[1].trim(), detectedLanguage: detected };
    }
    if (input.languageHint === 'ha') {
      return { transcript: 'Shinkafa buhu 5 a kan Naira 45000 kowanne', detectedLanguage: 'ha' };
    }
    if (input.languageHint === 'pcm') {
      return { transcript: 'Abeg add 5 bags of Rice for 45000 naira each', detectedLanguage: 'pcm' };
    }
    return { transcript: 'Add 5 bags of Rice at 45000 Naira each', detectedLanguage: 'en' };
  }

  async insights(data: BusinessAggregate): Promise<Insight[]> {
    return [
      { title: 'Stub: product summary', message: `Your business has ${data.productCount} products and ${data.unitsOnHand} units on hand.`, source: 'organization-data-only' },
      { title: 'Stub: inventory review', message: data.lowStock.length ? `Review low stock: ${data.lowStock.map(p => `${p.name} (${p.quantity})`).join(', ')}.` : 'No low-stock items were found in the supplied business data.', source: 'organization-data-only' },
      { title: 'Stub: your-business sales summary', message: `${data.saleCount} recorded sales total ${data.salesTotal.toFixed(2)} in your business currency. No external market data is connected.`, source: 'organization-data-only' },
    ];
  }
}
