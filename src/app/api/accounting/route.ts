import { z } from 'zod';
import { apiContext } from '@/lib/auth/api-context';
import { dailySales, vendorMismatches } from '@/lib/accounting/reconciliation';

const uuidSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const paymentMethodSchema = z.enum(['cash', 'transfer', 'pos_terminal', 'split', 'partial']);
const countedSchema = z.record(z.string(), z.number().finite().nonnegative()).refine(
  record => Object.keys(record).every(key => paymentMethodSchema.safeParse(key).success),
  { message: 'Invalid payment method in counted totals' },
);
const postSchema = z.union([
  z.object({
    action: z.literal('close'),
    cashier_id: uuidSchema,
    opened_at: z.string().min(1),
    counted: countedSchema,
    reason: z.string().trim().min(3),
    confirm: z.literal(true),
  }).strict(),
  z.object({
    sale_id: uuidSchema,
    kind: z.enum(['void', 'refund', 'return', 'vendor_payment_correction']),
    reason: z.string().trim().min(3),
    confirm: z.literal(true),
  }).strict(),
]);

async function paginate<Row>(
  fetchPage: (start: number, end: number) => PromiseLike<{ data: Row[] | null; error: { message: string } | null }>,
): Promise<Row[]> {
  const rows: Row[] = [];
  for (let start = 0; ; start += 1000) {
    const { data, error } = await fetchPage(start, start + 999);
    if (error) throw error;
    const page = data ?? [];
    rows.push(...page);
    if (page.length < 1000) return rows;
  }
}

export async function GET(request: Request) {
  try {
    const { db, org } = await apiContext();
    const [sales, vendors, reversals, movements, closes] = await Promise.all([
      paginate((start, end) => db.from('sales').select('*').eq('organization_id', org).order('id').range(start, end)),
      paginate((start, end) => db.from('vendor_transactions').select('*').eq('organization_id', org).order('id').range(start, end)),
      paginate((start, end) => db.from('financial_reversals').select('*').eq('organization_id', org).order('id').range(start, end)),
      paginate((start, end) => db.from('inventory_movements').select('*').eq('organization_id', org).order('id').range(start, end)),
      paginate((start, end) => db.from('cash_up_closes').select('*').eq('organization_id', org).order('id').range(start, end)),
    ]);
    const reversed = new Set<string>(reversals.filter(r => r.kind !== 'vendor_payment_correction').map(r => r.sale_id));
    const corrected = new Set<string>(reversals.filter(r => r.kind === 'vendor_payment_correction').map(r => r.sale_id));
    const params = new URL(request.url).searchParams;
    const historyRows = params.get('include_history') === 'true'
      ? await paginate((start, end) => db.from('historical_sales').select('*').eq('organization_id', org).order('id').range(start, end))
      : [];
    const history = historyRows
      .filter(s => s.status === 'active')
      .map(s => ({
        ...s,
        created_at: s.sold_at,
        payment_status: s.amount_paid >= s.total ? 'paid' : 'partial',
        discount: 0,
        change_amount: 0,
      }));
    const visible = [...sales, ...history].filter(
      s => (!params.get('from') || s.created_at >= params.get('from')!)
        && (!params.get('to') || s.created_at < `${params.get('to')}T23:59:59.999Z`),
    );
    return Response.json({
      daily: dailySales(visible.map(s => corrected.has(s.id) ? { ...s, amount_paid: s.total, payment_status: 'paid' } : s), reversed),
      mismatches: vendorMismatches(vendors, sales, corrected),
      exceptions: [...reversals, ...visible.filter(s => Number(s.discount) > 0), ...movements.filter(m => m.movement_type === 'adjustment')],
      movements: movements.filter(m => m.reference_type === 'inventory_ledger' || m.reference_type === 'ai_stock_receipt'),
      closes,
      sales: visible,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : 'Accounting unavailable' }, { status: 403 });
  }
}

export async function POST(request: Request) {
  try {
    const raw: unknown = await request.json();
    const isClose = typeof raw === 'object' && raw !== null && 'action' in raw && raw.action === 'close';
    const { db } = await apiContext(isClose ? ['business_owner', 'admin'] : ['business_owner']);
    const body = postSchema.parse(raw);
    if ('action' in body) {
      const { data, error } = await db.rpc('close_cash_up', {
        cashier: body.cashier_id,
        opened: body.opened_at,
        counted_values: body.counted,
        close_reason: body.reason,
      });
      if (error) throw error;
      return Response.json({ id: data });
    }
    const { data, error } = await db.rpc('reverse_financial_sale', {
      target: body.sale_id,
      reversal_kind: body.kind,
      reversal_reason: body.reason,
    });
    if (error) throw error;
    return Response.json({ id: data });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return Response.json({ error: 'Invalid accounting request' }, { status: 400 });
    }
    return Response.json({ error: error instanceof Error ? error.message : 'Action failed' }, { status: 400 });
  }
}
