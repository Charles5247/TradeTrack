import { z } from 'zod';
import { localPriceAreaSchema } from '@/lib/ai/local-price-contract';

/**
 * Strictly public product identity fields ONLY.
 * Buying cost, supplier names, invoice IDs, phone numbers, emails, and org IDs
 * are structurally forbidden from this contract and never sent over the wire
 * to `/api/ai/market-prices` or any external search provider.
 */
export const publicProductDescriptorSchema = z.object({
  clientKey: z.string().trim().min(1).max(120),
  name: z.string().trim().min(1).max(160),
  brand: z.string().trim().max(80).optional(),
  packSize: z.string().trim().max(60).optional(),
  stockUnit: z.string().trim().min(1).max(48).default('piece'),
  unitsPerPack: z.number().int().positive().max(10_000).optional(),
}).strict();

export type PublicProductDescriptor = z.infer<typeof publicProductDescriptorSchema>;

export const marketPriceBatchRequestSchema = z.object({
  area: localPriceAreaSchema,
  items: z.array(publicProductDescriptorSchema).min(1).max(20),
}).strict();

export type MarketPriceBatchRequest = z.infer<typeof marketPriceBatchRequestSchema>;

export const marketPriceOfferSchema = z.object({
  seller: z.string().min(1).max(120),
  url: z.string().url().refine(u => u.startsWith('https://'), 'HTTPS URL required'),
  observedPriceNgn: z.number().finite().positive().max(999_999_999),
  packLabel: z.string().min(1).max(120),
  location: z.string().min(1).max(120),
  observedDate: z.string().min(4).max(40),
  matchQuality: z.enum(['exact', 'approximate']),
  deliveryFeeNgn: z.number().finite().nonnegative().nullable().optional(),
  sourceTier: z.enum(['approved_feed', 'web_search']),
}).strict();

export type MarketPriceOffer = z.infer<typeof marketPriceOfferSchema>;

export const marketPriceItemResultSchema = z.object({
  clientKey: z.string().min(1).max(120),
  queryUsed: z.string().min(1).max(260),
  status: z.enum(['suggested', 'observed', 'no_market_offer']),
  tierUsed: z.enum(['approved_feed', 'web_search', 'local_fallback']),
  suggestedPriceNgn: z.number().finite().positive().nullable(),
  rangeLowNgn: z.number().finite().positive().nullable(),
  rangeHighNgn: z.number().finite().positive().nullable(),
  offers: z.array(marketPriceOfferSchema).max(5),
  storeAverageMarginPercent: z.number().finite().min(0).max(500).nullable(),
  note: z.string().min(1).max(320),
  disclaimer: z.string().min(1).max(240),
}).strict();

export type MarketPriceItemResult = z.infer<typeof marketPriceItemResultSchema>;

export const marketPriceBatchResponseSchema = z.object({
  area: localPriceAreaSchema,
  results: z.array(marketPriceItemResultSchema),
}).strict();

export type MarketPriceBatchResponse = z.infer<typeof marketPriceBatchResponseSchema>;

export const MARKET_PRICE_DISCLAIMER =
  'Online asking prices only — verify pack size and local market conditions before setting your price.';
