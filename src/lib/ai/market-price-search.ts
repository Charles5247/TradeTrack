import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { isLocalPriceSearchEnabled, lookupLocalPrice } from '@/lib/ai/local-price';
import type { LocalPriceArea } from '@/lib/ai/local-price-contract';
import {
  MARKET_PRICE_DISCLAIMER,
  marketPriceItemResultSchema,
  marketPriceOfferSchema,
  publicProductDescriptorSchema,
  type MarketPriceItemResult,
  type MarketPriceOffer,
  type PublicProductDescriptor,
} from '@/lib/ai/market-price-contract';
import { scrubStockIntakePii } from '@/lib/ai/pii-scrub';

const MAX_BATCH_ITEMS = 20;
const MAX_CONCURRENCY = 3;
const EXTERNAL_SEARCH_TIMEOUT_MS = 7_000;
const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const GEMINI_API_REVISION = '2026-05-20';

const SENSITIVE_CLAUSE_KEYWORDS =
  '(?:bought\\s+from|got\\s+from|purchased\\s+from|supplied\\s+by|from|cost(?:\\s*price)?|buying(?:\\s*(?:cost|price))?|supplier|vendor|seller|invoice(?:\\s*(?:no|number|#))?|inv|ref(?:erence)?|receipt|org(?:anization)?[_\\s-]*id)';

const SENSITIVE_FIELD_PATTERNS: RegExp[] = [
  /\[email removed\]/gi,
  /\[phone removed\]/gi,
  /[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi,
  /\+\d[\d\s()-]{6,}/g,
  /\b0[789][01]\d[\s-]?\d{3}[\s-]?\d{4}\b/g,
  /₦\s*[\d,.]+/g,
  /\b(?:ngn|naira)\s*[:=]?\s*[\d,.]+/gi,
  /\b[\d,.]+\s*(?:ngn|naira)\b/gi,
  new RegExp(`\\([^)]*\\b${SENSITIVE_CLAUSE_KEYWORDS}\\b[^)]*\\)`, 'gi'),
  new RegExp(`\\[[^\\]]*\\b${SENSITIVE_CLAUSE_KEYWORDS}\\b[^\\]]*\\]`, 'gi'),
  /\b(?:inv|ref|po|rcpt)[-#:]?\s*\d[\w-]*\b/gi,
  new RegExp(`\\b${SENSITIVE_CLAUSE_KEYWORDS}\\b(?:[^;\\n|)]|,(?!\\s))+`, 'gi'),
];

function sanitizePublicSegment(raw?: string | null): string {
  if (!raw) return '';
  let text = scrubStockIntakePii(raw).replace(/[\x00-\x1f\x7f]/g, ' ');
  for (const re of SENSITIVE_FIELD_PATTERNS) {
    text = text.replace(re, ' ');
  }
  return text.replace(/[,;:\s]+$/g, '').replace(/^[,;:\s]+/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * Construct a strictly public Nigerian retail search query from public product
 * descriptors and market area only. Never includes buying costs, suppliers,
 * invoice IDs, contact details, or organization identifiers.
 */
export function buildPublicPriceQuery(
  rawItem: PublicProductDescriptor,
  area: LocalPriceArea,
): string {
  const item = publicProductDescriptorSchema.parse(rawItem);
  const parts = [
    sanitizePublicSegment(item.brand),
    sanitizePublicSegment(item.name),
    sanitizePublicSegment(item.packSize),
    item.stockUnit && item.stockUnit.toLowerCase() !== 'piece'
      ? sanitizePublicSegment(item.stockUnit)
      : '',
    sanitizePublicSegment(area.city),
    sanitizePublicSegment(area.state),
    'NGN',
  ].filter(Boolean);

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const key = part.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(part);
    }
  }

  const query = deduped.join(' ').replace(/\s+/g, ' ').trim().slice(0, 240);
  return query || `${sanitizePublicSegment(area.state) || 'Nigeria'} retail price NGN`;
}

/**
 * Compute merchant's average gross margin % strictly server-local from costed
 * active non-medical products. This value is NEVER transmitted externally.
 */
export async function computeStoreAverageMarginPercent(
  db: SupabaseClient,
  organizationId: string,
): Promise<number | null> {
  try {
    const { data, error } = await db
      .from('products')
      .select('selling_price,cost_price,medical_stock_managed')
      .eq('organization_id', organizationId)
      .eq('status', 'active')
      .gt('cost_price', 0)
      .gt('selling_price', 0)
      .limit(200);

    if (error || !data?.length) return null;

    let sumMargin = 0;
    let count = 0;
    for (const row of data) {
      if (row.medical_stock_managed) continue;
      const selling = Number(row.selling_price);
      const cost = Number(row.cost_price);
      if (!Number.isFinite(selling) || !Number.isFinite(cost) || selling <= 0 || cost <= 0) continue;
      const margin = ((selling - cost) / selling) * 100;
      if (Number.isFinite(margin) && margin >= 0 && margin <= 500) {
        sumMargin += margin;
        count++;
      }
    }

    if (count === 0) return null;
    return Math.round((sumMargin / count) * 10) / 10;
  } catch {
    return null;
  }
}

function medianPrice(prices: number[]): number | null {
  if (prices.length === 0) return null;
  const sorted = [...prices].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return Math.round(sorted[mid] * 100) / 100;
  return Math.round(((sorted[mid - 1] + sorted[mid]) / 2) * 100) / 100;
}

function koboStringToNgn(kobo: string): number {
  const numeric = Number(BigInt(kobo)) / 100;
  return Math.round(numeric * 100) / 100;
}

function extractNgnPricesFromSnippet(text: string): number[] {
  const matches: number[] = [];
  const priceRe = /(?:₦|NGN)\s*([1-9]\d{0,2}(?:,\d{3})*(?:\.\d{1,2})?|[1-9]\d{1,8}(?:\.\d{1,2})?)/gi;
  let m: RegExpExecArray | null;
  while ((m = priceRe.exec(text)) !== null) {
    const val = Number(m[1].replaceAll(',', ''));
    if (Number.isFinite(val) && val >= 50 && val <= 999_999_999) {
      matches.push(Math.round(val * 100) / 100);
    }
  }
  return matches;
}

function hostnameSeller(urlStr: string, fallback = 'Nigerian Retailer'): string {
  try {
    const url = new URL(urlStr);
    return url.hostname.replace(/^www\./, '').slice(0, 100) || fallback;
  } catch {
    return fallback;
  }
}

function combineSignals(
  externalSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal,
): AbortSignal {
  if (!externalSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([externalSignal, timeoutSignal]);
  }
  return timeoutSignal;
}

async function searchWithTavily(
  queryUsed: string,
  item: PublicProductDescriptor,
  area: LocalPriceArea,
  abortSignal?: AbortSignal,
): Promise<MarketPriceOffer[]> {
  const apiKey = process.env.TAVILY_API_KEY?.trim();
  if (!apiKey) return [];

  const response = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: combineSignals(abortSignal, AbortSignal.timeout(EXTERNAL_SEARCH_TIMEOUT_MS)),
    body: JSON.stringify({
      api_key: apiKey,
      query: queryUsed,
      search_depth: 'basic',
      max_results: 6,
      include_answer: false,
    }),
  });
  if (!response.ok) return [];

  const json = (await response.json()) as {
    results?: Array<{ title?: string; url?: string; content?: string; published_date?: string }>;
  };

  const today = new Date().toISOString().slice(0, 10);
  const offers: MarketPriceOffer[] = [];
  for (const r of json.results ?? []) {
    if (!r.url || !r.url.startsWith('https://')) continue;
    const prices = extractNgnPricesFromSnippet(`${r.title ?? ''} ${r.content ?? ''}`);
    if (prices.length === 0) continue;
    const candidate = marketPriceOfferSchema.safeParse({
      seller: hostnameSeller(r.url),
      url: r.url,
      observedPriceNgn: prices[0],
      packLabel: item.packSize ? `${item.packSize} (${item.stockUnit})` : item.stockUnit,
      location: [area.city, area.state].filter(Boolean).join(', '),
      observedDate: (r.published_date && r.published_date.length >= 4 ? r.published_date.slice(0, 10) : today),
      matchQuality: item.packSize && `${r.title ?? ''} ${r.content ?? ''}`.toLowerCase().includes(item.packSize.toLowerCase())
        ? 'exact'
        : 'approximate',
      sourceTier: 'web_search',
    });
    if (candidate.success) offers.push(candidate.data);
    if (offers.length >= 5) break;
  }
  return offers;
}

async function searchWithSerper(
  queryUsed: string,
  item: PublicProductDescriptor,
  area: LocalPriceArea,
  abortSignal?: AbortSignal,
): Promise<MarketPriceOffer[]> {
  const apiKey = process.env.SERPER_API_KEY?.trim();
  if (!apiKey) return [];

  const response = await fetch('https://google.serper.dev/search', {
    method: 'POST',
    headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' },
    signal: combineSignals(abortSignal, AbortSignal.timeout(EXTERNAL_SEARCH_TIMEOUT_MS)),
    body: JSON.stringify({ q: queryUsed, gl: 'ng', num: 6 }),
  });
  if (!response.ok) return [];

  const json = (await response.json()) as {
    organic?: Array<{ title?: string; link?: string; snippet?: string; date?: string }>;
  };

  const today = new Date().toISOString().slice(0, 10);
  const offers: MarketPriceOffer[] = [];
  for (const r of json.organic ?? []) {
    if (!r.link || !r.link.startsWith('https://')) continue;
    const prices = extractNgnPricesFromSnippet(`${r.title ?? ''} ${r.snippet ?? ''}`);
    if (prices.length === 0) continue;
    const candidate = marketPriceOfferSchema.safeParse({
      seller: hostnameSeller(r.link),
      url: r.link,
      observedPriceNgn: prices[0],
      packLabel: item.packSize ? `${item.packSize} (${item.stockUnit})` : item.stockUnit,
      location: [area.city, area.state].filter(Boolean).join(', '),
      observedDate: (r.date && r.date.length >= 4 ? r.date.slice(0, 40) : today),
      matchQuality: item.packSize && `${r.title ?? ''} ${r.snippet ?? ''}`.toLowerCase().includes(item.packSize.toLowerCase())
        ? 'exact'
        : 'approximate',
      sourceTier: 'web_search',
    });
    if (candidate.success) offers.push(candidate.data);
    if (offers.length >= 5) break;
  }
  return offers;
}

const geminiOfferEnvelopeSchema = z.object({
  offers: z.array(z.object({
    seller: z.string().min(1).max(120),
    url: z.string().min(8).max(2048),
    observedPriceNgn: z.number().finite().positive().max(999_999_999),
    packLabel: z.string().min(1).max(120),
    location: z.string().min(1).max(120),
    observedDate: z.string().min(4).max(40),
    matchQuality: z.enum(['exact', 'approximate']),
  })).max(5),
});

async function searchWithGeminiGrounding(
  queryUsed: string,
  item: PublicProductDescriptor,
  area: LocalPriceArea,
  abortSignal?: AbortSignal,
): Promise<MarketPriceOffer[]> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return [];

  const model = process.env.GEMINI_FAST_MODEL?.trim() || 'gemini-3.5-flash-lite';
  if (!/^gemini-[a-z0-9][a-z0-9.-]{0,63}$/.test(model)) return [];

  const today = new Date().toISOString().slice(0, 10);
  const publicDescriptor = {
    query: queryUsed,
    name: sanitizePublicSegment(item.name),
    brand: sanitizePublicSegment(item.brand) || undefined,
    packSize: sanitizePublicSegment(item.packSize) || undefined,
    stockUnit: sanitizePublicSegment(item.stockUnit) || 'piece',
    area: {
      state: sanitizePublicSegment(area.state),
      ...(area.city ? { city: sanitizePublicSegment(area.city) } : {}),
    },
  };

  const response = await fetch(GEMINI_ENDPOINT, {
    method: 'POST',
    headers: {
      'x-goog-api-key': apiKey,
      'Content-Type': 'application/json',
      'Api-Revision': GEMINI_API_REVISION,
    },
    redirect: 'error',
    signal: combineSignals(abortSignal, AbortSignal.timeout(EXTERNAL_SEARCH_TIMEOUT_MS)),
    body: JSON.stringify({
      model,
      store: false,
      system_instruction: 'Find public Nigerian retail asking prices in NGN for the supplied public product descriptor. Return ONLY verified HTTPS URLs and NGN prices observed from search results. If no verified NGN listing is found, return {"offers":[]}.',
      input: [{ type: 'text', text: JSON.stringify(publicDescriptor) }],
      tools: [{ type: 'google_search' }],
      generation_config: {
        max_output_tokens: 1200,
        thinking_level: 'low',
      },
    }),
  });

  if (!response.ok) return [];

  const data = (await response.json()) as {
    status?: string;
    steps?: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }>;
  };

  if (data.status !== 'completed' || !Array.isArray(data.steps)) return [];
  const rawText = data.steps
    .filter(s => s.type === 'model_output' && Array.isArray(s.content))
    .flatMap(s => s.content ?? [])
    .filter(b => b.type === 'text' && typeof b.text === 'string')
    .map(b => b.text ?? '')
    .join('\n');

  if (!rawText.trim()) return [];

  // Attempt structured JSON extraction first
  const jsonMatch = /\{[\s\S]*"offers"[\s\S]*\}/.exec(rawText);
  if (jsonMatch) {
    try {
      const parsed = geminiOfferEnvelopeSchema.safeParse(JSON.parse(jsonMatch[0]));
      if (parsed.success) {
        const offers: MarketPriceOffer[] = [];
        for (const o of parsed.data.offers) {
          const valid = marketPriceOfferSchema.safeParse({
            ...o,
            observedDate: o.observedDate || today,
            sourceTier: 'web_search',
          });
          if (valid.success) offers.push(valid.data);
          if (offers.length >= 5) break;
        }
        return offers;
      }
    } catch {
      // Fall through cleanly
    }
  }

  return [];
}

async function runTier2WebSearch(
  queryUsed: string,
  item: PublicProductDescriptor,
  area: LocalPriceArea,
  abortSignal?: AbortSignal,
): Promise<MarketPriceOffer[]> {
  try {
    if (process.env.TAVILY_API_KEY?.trim()) {
      const tavilyOffers = await searchWithTavily(queryUsed, item, area, abortSignal);
      if (tavilyOffers.length > 0) return tavilyOffers;
    }
  } catch {
    // Tier 2 external failure must degrade cleanly to next provider / Tier 3 fallback.
  }

  try {
    if (process.env.SERPER_API_KEY?.trim()) {
      const serperOffers = await searchWithSerper(queryUsed, item, area, abortSignal);
      if (serperOffers.length > 0) return serperOffers;
    }
  } catch {
    // Ignore transient search error
  }

  try {
    if (process.env.GEMINI_API_KEY?.trim()) {
      const geminiOffers = await searchWithGeminiGrounding(queryUsed, item, area, abortSignal);
      if (geminiOffers.length > 0) return geminiOffers;
    }
  } catch {
    // Ignore 429 / timeout / network error gracefully
  }

  return [];
}

export async function lookupMarketPriceForItem(input: {
  item: PublicProductDescriptor;
  area: LocalPriceArea;
  storeAverageMarginPercent: number | null;
  abortSignal?: AbortSignal;
}): Promise<MarketPriceItemResult> {
  const item = publicProductDescriptorSchema.parse(input.item);
  const queryUsed = buildPublicPriceQuery(item, input.area);

  // Tier 1: Approved Nigerian retail feeds
  if (isLocalPriceSearchEnabled()) {
    try {
      const feedResult = await lookupLocalPrice(
        {
          name: item.name,
          make: item.brand ?? null,
          barcode: null,
          variantSize: item.packSize ?? null,
          variantColour: null,
          model: null,
          stockUnit: item.stockUnit,
          unitsPerPack: item.unitsPerPack ?? 1,
        },
        input.area,
      );

      if ((feedResult.status === 'suggested' || feedResult.status === 'observed') && feedResult.offers.length > 0) {
        const offers: MarketPriceOffer[] = [];
        for (const o of feedResult.offers.slice(0, 5)) {
          const observedPriceNgn = koboStringToNgn(o.priceMinor);
          const feeNgn = o.feeMinor !== undefined ? koboStringToNgn(o.feeMinor) : null;
          const valid = marketPriceOfferSchema.safeParse({
            seller: o.seller,
            url: o.url,
            observedPriceNgn,
            packLabel: o.pack,
            location: o.location,
            observedDate: o.checkedAt.slice(0, 10),
            matchQuality: 'exact',
            ...(feeNgn !== null ? { deliveryFeeNgn: feeNgn } : {}),
            sourceTier: 'approved_feed',
          });
          if (valid.success) offers.push(valid.data);
        }

        if (offers.length > 0) {
          const prices = offers.map(o => o.observedPriceNgn);
          const suggested =
            feedResult.status === 'suggested'
              ? koboStringToNgn(feedResult.suggestedPriceMinor)
              : medianPrice(prices);
          return marketPriceItemResultSchema.parse({
            clientKey: item.clientKey,
            queryUsed,
            status: offers.length >= 2 ? 'suggested' : 'observed',
            tierUsed: 'approved_feed',
            suggestedPriceNgn: suggested,
            rangeLowNgn: Math.min(...prices),
            rangeHighNgn: Math.max(...prices),
            offers,
            storeAverageMarginPercent: input.storeAverageMarginPercent,
            note: `Observed ${offers.length} approved Nigerian retail offer(s) in ${input.area.state}.`,
            disclaimer: MARKET_PRICE_DISCLAIMER,
          });
        }
      }
    } catch {
      // Tier 1 unavailable -> fall through cleanly to Tier 2
    }
  }

  // Tier 2: Live web market search (public descriptors only; catches 429/timeout cleanly)
  const webOffers = await runTier2WebSearch(queryUsed, item, input.area, input.abortSignal);
  if (webOffers.length > 0) {
    const sorted = [...webOffers].sort((a, b) => a.observedPriceNgn - b.observedPriceNgn).slice(0, 5);
    const prices = sorted.map(o => o.observedPriceNgn);
    return marketPriceItemResultSchema.parse({
      clientKey: item.clientKey,
      queryUsed,
      status: sorted.length >= 2 ? 'suggested' : 'observed',
      tierUsed: 'web_search',
      suggestedPriceNgn: medianPrice(prices),
      rangeLowNgn: Math.min(...prices),
      rangeHighNgn: Math.max(...prices),
      offers: sorted,
      storeAverageMarginPercent: input.storeAverageMarginPercent,
      note: `Found ${sorted.length} public Nigerian online asking price(s). Verify pack size before applying.`,
      disclaimer: MARKET_PRICE_DISCLAIMER,
    });
  }

  // Tier 3: Honest local fallback using strictly server-local catalog margin history
  const marginNote = input.storeAverageMarginPercent !== null
    ? `No live Nigerian market offer was available right now. Your store average gross margin is ${input.storeAverageMarginPercent}% — tap a markup preset (+10%, +15%, +20%, +25%) or enter your local price.`
    : 'No live Nigerian market offer was available right now. Tap a markup preset (+10%, +15%, +20%, +25%) or enter your local price.';

  return marketPriceItemResultSchema.parse({
    clientKey: item.clientKey,
    queryUsed,
    status: 'no_market_offer',
    tierUsed: 'local_fallback',
    suggestedPriceNgn: null,
    rangeLowNgn: null,
    rangeHighNgn: null,
    offers: [],
    storeAverageMarginPercent: input.storeAverageMarginPercent,
    note: marginNote,
    disclaimer: MARKET_PRICE_DISCLAIMER,
  });
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function runWorker() {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => runWorker());
  await Promise.all(workers);
  return results;
}

export async function searchMarketPricesBatch(input: {
  db: SupabaseClient;
  organizationId: string;
  area: LocalPriceArea;
  items: PublicProductDescriptor[];
  abortSignal?: AbortSignal;
}): Promise<MarketPriceItemResult[]> {
  const boundedItems = input.items.slice(0, MAX_BATCH_ITEMS).map(item => publicProductDescriptorSchema.parse(item));
  const storeAverageMarginPercent = await computeStoreAverageMarginPercent(input.db, input.organizationId);

  return mapWithConcurrency(boundedItems, MAX_CONCURRENCY, item =>
    lookupMarketPriceForItem({
      item,
      area: input.area,
      storeAverageMarginPercent,
      abortSignal: input.abortSignal,
    }),
  );
}
