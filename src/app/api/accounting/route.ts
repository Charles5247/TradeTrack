import { apiContext } from '@/lib/auth/api-context';
import { dailyCashMovement, dailySales, lagosDay, vendorMismatches } from '@/lib/accounting/reconciliation';

export async function GET(request: Request) {
  try {
    const { db, org } = await apiContext();
    const table = async (name: string) => {
      const rows: any[] = [];
      for (let start = 0; ; start += 1000) {
        const { data, error } = await (db as any).from(name).select('*').eq('organization_id', org).order('id').range(start, start + 999);
        if (error) throw error;
        rows.push(...data); if (data.length < 1000) return rows;
      }
    };
    const [sales, vendors, reversals, movements, closes] = await Promise.all(['sales', 'vendor_transactions', 'financial_reversals', 'inventory_movements', 'cash_up_closes'].map(table));
    let expensesAvailable = true;
    const expenses = await table('business_expenses').catch(error => {
      if (error?.code === 'PGRST205' || error?.code === '42P01') { expensesAvailable = false; return []; }
      throw error;
    });
    const expenseVoids = expensesAvailable ? await table('business_expense_voids') : [];
    const voidedExpenseIds = new Set<string>(expenseVoids.map(row => row.expense_id));
    const reversed = new Set<string>(reversals.filter(r => r.kind !== 'vendor_payment_correction').map(r => r.sale_id));
    const corrected = new Set<string>(reversals.filter(r => r.kind === 'vendor_payment_correction').map(r => r.sale_id));
    const params = new URL(request.url).searchParams;
    const history = params.get('include_history') === 'true' ? (await table('historical_sales')).filter(s => s.status === 'active').map(s => ({ ...s, created_at: s.sold_at, payment_status: s.amount_paid >= s.total ? 'paid' : 'partial', discount: 0, change_amount: 0 })) : [];
    const withinDates = (value: string) => (!params.get('from') || lagosDay(value) >= params.get('from')!) && (!params.get('to') || lagosDay(value) <= params.get('to')!);
    const visible = [...sales, ...history].filter(s => withinDates(s.created_at));
    const visibleExpenses = expenses.filter(e => withinDates(e.incurred_at));
    const { data: expenseActors, error: actorsError } = await db.from('users').select('id,full_name').eq('organization_id', org);
    if (actorsError) throw actorsError;
    const actorNames = new Map((expenseActors ?? []).map(actor => [actor.id, actor.full_name]));
    const reportSales = visible.map(s => corrected.has(s.id) ? { ...s, amount_paid: s.total, payment_status: 'paid' } : s);
    return Response.json({ expenses_available: expensesAvailable, daily: dailySales(reportSales, reversed), cash_movement: dailyCashMovement(reportSales, visibleExpenses.filter(e => !voidedExpenseIds.has(e.id)), reversed), expenses: visibleExpenses.map(e => ({ ...e, recorded_by_name: actorNames.get(e.recorded_by) ?? 'Former staff member', voided: voidedExpenseIds.has(e.id) })), mismatches: vendorMismatches(vendors, sales, corrected),
      exceptions: [...reversals, ...visible.filter(s => Number(s.discount) > 0), ...movements.filter(m => m.movement_type === 'adjustment')],
      movements: movements.filter(m => m.reference_type === 'inventory_ledger' || m.reference_type === 'ai_stock_receipt'),
      closes, sales: visible }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return Response.json({ error: error instanceof Error ? error.message : 'Accounting unavailable' }, { status: 403 }); }
}
export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { db } = await apiContext(body.action === 'close' ? ['business_owner', 'admin'] : ['business_owner']);
    if (body.confirm !== true) throw new Error('Explicit confirmation required');
    const name = body.action === 'close' ? 'close_cash_up' : 'reverse_financial_sale';
    const args = body.action === 'close'
      ? { cashier: body.cashier_id, opened: body.opened_at, counted_values: body.counted, close_reason: body.reason }
      : { target: body.sale_id, reversal_kind: body.kind, reversal_reason: body.reason };
    const { data, error } = await (db as any).rpc(name, args);
    if (error) throw error;
    return Response.json({ id: data });
  } catch (error) { return Response.json({ error: error instanceof Error ? error.message : 'Action failed' }, { status: 400 }); }
}
