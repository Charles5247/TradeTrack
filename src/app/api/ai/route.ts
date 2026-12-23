import { apiContext } from '@/lib/auth/api-context';
import { hasAIEntitlement } from '@/lib/ai/entitlement';
import { getAIProvider } from '@/lib/ai/provider';
import { isLocalPriceSearchEnabled } from '@/lib/ai/local-price';
import { deliveryAdapter } from '@/lib/ai/delivery';
import { getBusinessAnalytics } from '@/lib/ai/analytics-engine';
import { z } from 'zod';
import { assertExpectedAccount } from '@/lib/auth/expected-account';
import { sameRequestOrigin } from '@/lib/auth/same-origin';
import { scrubStockIntakePii } from '@/lib/ai/pii-scrub';
import { AIApiError, mapAIRpcError, toAIApiErrorResponse } from '@/lib/ai/api-error';
import type { Database } from '@/lib/supabase/types';
import { prepareStockSpreadsheet } from '@/lib/ai/stock-spreadsheet';
import { stockSpreadsheetTextLimit } from '@/lib/imports/stock-intake-file';
import { retrySupabaseRpc } from '@/lib/ai/transient-retry';

const intakeSourceSchema = z.object({
  kind: z.enum(['text', 'csv', 'xlsx']), text: z.string().min(1).max(stockSpreadsheetTextLimit), file_name: z.string().max(255).optional(),
}).strict();
type ActionFunction = 'reserve_ai_job' | 'finish_ai_job' | 'approve_ai_job'
  | 'set_ai_preferences' | 'reserve_ai_delivery' | 'complete_ai_delivery' | 'attach_ai_stock_source';

async function context(request: Request) {
  if (!sameRequestOrigin(request)) {
    throw new AIApiError(403, 'FORBIDDEN', 'Open the assistant from this application.');
  }
  const ctx = await apiContext(['business_owner']);
  const db = ctx.db;
  const { data, error } = await retrySupabaseRpc(async () => db.rpc('verify_business_subscription'));
  if (error) {
    throw new AIApiError(503, 'AI_UNAVAILABLE', 'Assistant service is unavailable right now.');
  }
  if (!data || !hasAIEntitlement(data)) {
    throw new AIApiError(403, 'AI_ENTITLEMENT_REQUIRED', 'AI requires an active introductory period or Growth plan and above.');
  }
  const rpc = async <Name extends ActionFunction>(name: Name, args: Database['public']['Functions'][Name]['Args']) => {
    const idempotent = name === 'attach_ai_stock_source' || name === 'finish_ai_job' || name === 'set_ai_preferences' || name === 'approve_ai_job';
    const result = idempotent
      ? await retrySupabaseRpc(async () => db.rpc(name, args))
      : await db.rpc(name, args);
    if (result.error) throw mapAIRpcError(result.error.message);
    return result.data;
  };
  return { ...ctx, db, rpc };
}

export async function GET(request: Request) {
  try {
    const { db, org, profile } = await context(request);
    const { data, error } = await db.from('ai_preferences').select('in_app,email,sms').eq('organization_id', org).eq('user_id', profile.id).maybeSingle();
    if (error) throw new AIApiError(503, 'AI_UNAVAILABLE', 'Assistant service is unavailable right now.');
    let provider: ReturnType<typeof getAIProvider> | undefined;
    try { provider = getAIProvider(); }
    catch { /* File intake with recognized headers remains available. */ }
    return Response.json({
      preferences: data || { in_app: false, email: false, sms: false },
      channels: { in_app: true, email: deliveryAdapter('email').enabled, sms: deliveryAdapter('sms').enabled },
      provider: provider?.name ?? 'unavailable', providerAvailable: !!provider, stub: provider?.stub ?? false,
      capabilities: {
        inventoryPhoto: typeof provider?.mapInventoryImage === 'function',
        invoicePhoto: typeof provider?.mapInvoiceImage === 'function',
        inventoryVoice: typeof provider?.transcribeInventoryAudio === 'function',
        localPrices: isLocalPriceSearchEnabled(),
        priceWrites: process.env.AI_PRICE_WRITES_ENABLED !== 'false',
      },
    }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (e) { return failure(e); }
}

export async function POST(request: Request) {
  try {
    const { db, org, profile, rpc } = await context(request);
    assertExpectedAccount(request, profile);
    const body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new AIApiError(400, 'INVALID_REQUEST', 'Send a valid assistant request.');
    }
    if (['approve', 'preferences', 'deliver'].includes(body.action) && body.confirm !== true) {
      throw new AIApiError(400, 'CONFIRMATION_REQUIRED', 'Review the preview and explicitly confirm first.');
    }
    if (body.action === 'preferences') {
      await rpc('set_ai_preferences', { in_app_enabled: body.in_app === true, email_enabled: body.email === true, sms_enabled: body.sms === true });
      return Response.json({ saved: true });
    }
    if (body.action === 'approve') {
      await rpc('approve_ai_job', { job: body.job, batch: body.batch || null });
      return Response.json({ approved: true });
    }
    if (body.action === 'deliver') {
      if (!['in_app', 'email', 'sms'].includes(body.channel)) {
        throw new AIApiError(400, 'INVALID_REQUEST', 'Choose a delivery channel.');
      }
      const { data: job, error } = await db.from('ai_jobs').select('*').eq('id', body.job).eq('organization_id', org).eq('user_id', profile.id).single();
      if (error || !job || job.kind !== 'insights') {
        throw new AIApiError(400, 'INVALID_REQUEST', 'Insight not found.');
      }
      const channel = body.channel as 'in_app' | 'email' | 'sms';
      const adapter = channel === 'in_app' ? null : deliveryAdapter(channel);
      const recipient = channel === 'email' ? profile.email : profile.phone;
      if (adapter && (!adapter.enabled || !recipient)) {
        throw new AIApiError(400, 'INVALID_REQUEST', 'Channel is disabled or your profile has no delivery address.');
      }
      await rpc('approve_ai_job', { job: job.id, batch: null });
      const delivery = await rpc('reserve_ai_delivery', { job: job.id, delivery_channel: channel });
      try {
        if (adapter) await adapter.send({ recipient: recipient!, title: 'TracKasuwa business insights',
          message: z.object({ summary: z.string() }).parse(job.result).summary, idempotencyKey: delivery });
      } catch (e) { await rpc('complete_ai_delivery', { delivery, succeeded: false }); throw e; }
      await rpc('complete_ai_delivery', { delivery, succeeded: true });
      return Response.json({ delivered: true });
    }
    if (!['inventory', 'inventory_image', 'invoice_image', 'inventory_audio', 'insights'].includes(body.action)) {
      throw new AIApiError(400, 'INVALID_REQUEST', 'Unknown assistant action.');
    }
    if (['inventory_image', 'invoice_image'].includes(body.action)
      && (typeof body.image !== 'string' || !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(body.image) || body.image.length > 3_000_000)) {
      throw new AIApiError(400, 'INVALID_REQUEST', 'Choose a JPEG, PNG or WebP photo under 2 MB.');
    }
    if (body.action === 'inventory_audio' && (typeof body.audio !== 'string' || body.audio.length > 3_000_000)) {
      throw new AIApiError(400, 'INVALID_REQUEST', 'Choose a voice recording under 2 MB.');
    }
    if (body.question !== undefined && (typeof body.question !== 'string' || body.question.length > 2000)) {
      throw new AIApiError(400, 'INVALID_REQUEST', 'Keep your business question under 2,000 characters.');
    }
    const suppliedSource = body.action === 'inventory' && body.source !== undefined ? intakeSourceSchema.parse(body.source) : null;
    const rawInventoryText = suppliedSource?.text ?? body.text;
    const inventoryText = typeof rawInventoryText === 'string' ? scrubStockIntakePii(rawInventoryText) : rawInventoryText;
    const spreadsheet = suppliedSource && suppliedSource.kind !== 'text' && typeof inventoryText === 'string'
      ? prepareStockSpreadsheet(suppliedSource.kind, inventoryText) : null;
    if (body.action === 'inventory' && !spreadsheet
      && (typeof inventoryText !== 'string' || !inventoryText.trim() || inventoryText.length > stockSpreadsheetTextLimit)) {
      throw new AIApiError(400, 'INVALID_REQUEST', 'Paste between 1 and 200,000 characters of product data.');
    }
    const deterministicRows = spreadsheet && 'rows' in spreadsheet ? spreadsheet.rows : null;
    let provider: ReturnType<typeof getAIProvider> | null = null;
    if (!deterministicRows) {
      try {
        provider = getAIProvider();
      } catch {
        throw new AIApiError(503, 'AI_UNAVAILABLE', 'Assistant provider unavailable.');
      }
    }
    const job = z.string().parse(await rpc('reserve_ai_job', { job_kind: body.action === 'insights' ? 'insights' : 'inventory' }));
    try {
      if (body.action !== 'insights') {
        const kind = body.action === 'inventory' ? suppliedSource?.kind || 'text'
          : body.action === 'inventory_audio' ? 'audio' : 'image';
        const content = body.action === 'inventory' ? inventoryText
          : body.action === 'inventory_audio' ? body.audio : body.image;
        await rpc('attach_ai_stock_source', { p_job_id: job, p_kind: kind, p_content: content,
          p_metadata: { purpose: body.action === 'invoice_image' ? 'po_compare' : 'stock_intake',
            ...(suppliedSource?.file_name ? { file_name: suppliedSource.file_name } : {}) } });
      }
      let output;
      if (deterministicRows) {
        output = { rows: deterministicRows, stub: false };
      } else if (!provider) {
        throw new AIApiError(503, 'AI_UNAVAILABLE', 'Assistant provider unavailable.');
      } else if (body.action === 'invoice_image') {
        if (!provider.mapInvoiceImage) throw new AIApiError(503, 'AI_UNAVAILABLE', 'Invoice extraction requires a configured live AI provider.');
        output = { rows: await provider.mapInvoiceImage(body.image), source: 'invoice', stub: false };
      } else if (body.action === 'inventory_image') {
        if (!provider.mapInventoryImage) throw new AIApiError(503, 'AI_UNAVAILABLE', 'Photo extraction requires a configured live AI provider.');
        output = { rows: await provider.mapInventoryImage(body.image), stub: false };
      } else if (body.action === 'inventory_audio') {
        if (!provider.transcribeInventoryAudio) throw new AIApiError(503, 'AI_UNAVAILABLE', 'Voice extraction requires a configured live AI provider.');
        const transcript = scrubStockIntakePii(await provider.transcribeInventoryAudio(body.audio));
        output = { rows: await provider.mapInventory(transcript), transcript, stub: false };
      } else if (body.action === 'inventory') {
        // Product-only input: recognizable contact details are scrubbed pre-storage and pre-provider.
        const fallback = spreadsheet && 'providerText' in spreadsheet ? spreadsheet : null;
        const input = fallback?.providerText ?? inventoryText;
        const text = scrubStockIntakePii(input);
        const rows = await provider.mapInventory(text);
        output = { rows: fallback ? fallback.validateProviderRows(rows) : rows, stub: provider.stub };
      } else {
        const analytics = await getBusinessAnalytics(db, org, { preset: '30d', warehouseId: 'all', compare: true });
        const productIds = new Set([
          ...analytics.topProducts.map(p => p.productId),
          ...analytics.slowProducts.map(p => p.productId),
          ...analytics.lowStockItems.map(p => p.productId),
        ]);
        const slowStockById = new Map(analytics.slowProducts.map(p => [p.productId, p.stock]));
        const lowStockById = new Map(analytics.lowStockItems.map(p => [p.productId, p.stock]));
        const comparison = {
          current: {
            from: analytics.period.from,
            to: analytics.period.to,
            sales: analytics.kpis.transactionCount,
            revenue: analytics.kpis.netRevenue,
          },
          previous: {
            from: analytics.comparisonPeriod?.from ?? '',
            to: analytics.comparisonPeriod?.to ?? '',
            sales: 0,
            revenue: 0,
          },
          changePercent: analytics.kpis.deltas.netRevenuePercent,
          missingItemSales: 0,
          topProducts: analytics.topProducts.slice(0, 5).map(p => ({
            name: p.name,
            units: p.unitsSold,
            revenue: p.revenue,
          })),
        };
        const insights = await provider.insights({
          productCount: productIds.size,
          unitsOnHand: analytics.slowProducts.reduce((sum, p) => sum + p.stock, 0),
          stockCost: 0,
          salesTotal: analytics.kpis.netRevenue,
          saleCount: analytics.kpis.transactionCount,
          lowStock: analytics.lowStockItems.slice(0, 20).map(({ name, stock }) => ({ name, quantity: stock })),
          comparison,
          analysis: {
            windowDays: analytics.period.days,
            observedDays: analytics.period.days,
            salesTotal: analytics.kpis.netRevenue,
            saleCount: analytics.kpis.transactionCount,
            products: analytics.topProducts.map(p => ({
              name: p.name,
              stock: slowStockById.get(p.productId) ?? lowStockById.get(p.productId) ?? 0,
              unitsSold: p.unitsSold,
              dailyUnits: analytics.period.days > 0 ? p.unitsSold / analytics.period.days : 0,
              estimatedDaysLeft: null,
            })),
            staff: [],
            limitations: analytics.limitations,
          },
        }, body.question);
        const figures = `${analytics.period.from} to ${analytics.period.to}: ${analytics.kpis.transactionCount} sales, ₦${analytics.kpis.netRevenue.toFixed(2)}.`;
        output = { insights, comparison, analytics, summary: [figures, ...insights.map(i => `${i.title}: ${i.message}`)].join('\n'), stub: provider.stub };
      }
      await rpc('finish_ai_job', { job, output, failed: false });
      return Response.json({ job, ...output });
    } catch (e) { await rpc('finish_ai_job', { job, output: { error: 'Generation failed' }, failed: true }); throw e; }
  } catch (e) { return failure(e); }
}

function failure(e: unknown) {
  return toAIApiErrorResponse(e, 'Assistant unavailable right now. Please try again shortly.');
}
