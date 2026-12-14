import { apiContext } from '@/lib/auth/api-context';
import { hasAIEntitlement } from '@/lib/ai/entitlement';
import { matchInvoiceToOrder } from '@/lib/ai/purchase-order-match';
import { assertExpectedAccount } from '@/lib/auth/expected-account';
import { sameRequestOrigin } from '@/lib/auth/same-origin';
import { AIApiError, toAIApiErrorResponse } from '@/lib/ai/api-error';
import { reviewSnapshotSchema } from '@/lib/ai/stock-review-contract';
import { z } from 'zod';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invoiceSchema = z.object({ status: z.literal('ready'), kind: z.literal('inventory'),
  result: z.object({ source: z.literal('invoice'), rows: reviewSnapshotSchema.shape.rows.max(1000) }),
});
const orderSchema = z.object({ id: z.string(), supplier: z.object({ name: z.string() }).nullable(),
  purchase_order_items: z.array(z.object({ id: z.string(), product_id: z.string(), quantity_ordered: z.number(),
    quantity_received: z.number(), unit_cost: z.number(), product: z.object({ name: z.string(), sku: z.string(), stock_unit: z.string() }),
  })),
});

async function context(request: Request) {
  if (!sameRequestOrigin(request)) {
    throw new AIApiError(403, 'FORBIDDEN', 'Open invoice comparison from this application.');
  }
  const ctx = await apiContext(['business_owner']);
  const db = ctx.db;
  const { data, error } = await db.rpc('verify_business_subscription');
  if (error) {
    throw new AIApiError(503, 'AI_UNAVAILABLE', 'Could not verify assistant access right now.');
  }
  if (!data || !hasAIEntitlement(data)) {
    throw new AIApiError(403, 'AI_ENTITLEMENT_REQUIRED', 'AI is not active for this business.');
  }
  assertExpectedAccount(request, ctx.profile);
  return { ...ctx, db };
}

export async function GET(request: Request) {
  try {
    const { db, org } = await context(request);
    const { data, error } = await db.from('purchase_orders')
      .select('id,status,created_at,supplier:suppliers(name)')
      .eq('organization_id', org).eq('status', 'sent')
      .order('created_at', { ascending: false }).limit(100);
    if (error) throw new AIApiError(503, 'AI_UNAVAILABLE', 'Could not load purchase orders right now.');
    return Response.json({ orders: data || [] });
  } catch (cause) { return failure(cause); }
}

export async function POST(request: Request) {
  try {
    const { db, org, profile } = await context(request);
    const body = await request.json();
    if (!body || typeof body !== 'object' || !uuid.test(body.job) || !uuid.test(body.order)) {
      throw new AIApiError(400, 'INVALID_REQUEST', 'Choose a valid invoice draft and sent purchase order.');
    }
    const [{ data: job, error: jobError }, { data: order, error: orderError }] = await Promise.all([
      db.from('ai_jobs').select('id,result,status,kind').eq('id', body.job)
        .eq('organization_id', org).eq('user_id', profile.id).single(),
      db.from('purchase_orders')
        .select('id,status,organization_id,supplier:suppliers(name),purchase_order_items(id,product_id,quantity_ordered,quantity_received,unit_cost,product:products(name,sku,stock_unit))')
        .eq('id', body.order).eq('organization_id', org).eq('status', 'sent').single(),
    ]);
    if ((jobError && jobError.code !== 'PGRST116') || (orderError && orderError.code !== 'PGRST116')) {
      throw new AIApiError(503, 'AI_UNAVAILABLE', 'Could not compare the invoice right now.');
    }
    const parsedJob = invoiceSchema.safeParse(job);
    if (jobError || !parsedJob.success) {
      throw new AIApiError(400, 'INVALID_REQUEST', 'Ready invoice draft not found. Upload the invoice again.');
    }
    if (orderError || !order) {
      throw new AIApiError(400, 'INVALID_REQUEST', 'Sent purchase order not found in your business.');
    }
    const parsedOrder = orderSchema.parse(order);
    return Response.json({ order: { id: parsedOrder.id, supplier: parsedOrder.supplier },
      ...matchInvoiceToOrder(parsedJob.data.result.rows, parsedOrder.purchase_order_items) });
  } catch (cause) { return failure(cause); }
}

function failure(cause: unknown) {
  return toAIApiErrorResponse(cause, 'Could not compare the invoice right now.');
}
