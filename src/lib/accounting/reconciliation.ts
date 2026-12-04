export interface LedgerSale { id: string; created_at: string; total: number; amount_paid: number; change_amount?: number; discount?: number; payment_method: string; payment_breakdown?: { cash?: number; transfer?: number; pos_terminal?: number } | null; payment_status: string; notes?: string | null; }
export function lagosDay(value: string) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value));
}
export interface VendorBalance { id: string; total_value: number; amount_paid: number; status: string; }
export function vendorMismatches(vendors: VendorBalance[], sales: LedgerSale[], corrected: Set<string>) {
  return vendors.filter(v => v.amount_paid >= v.total_value || ['paid', 'completed'].includes(v.status)).flatMap<{ vendor_id: string; sale_id: string | null; issue: string }>(v => {
    const linked = sales.filter(s => s.notes === `Vendor transaction ${v.id}`);
    if (!linked.length) return [{ vendor_id: v.id, sale_id: null, issue: 'Missing linked sale' }];
    return linked.filter(s => (s.payment_status !== 'paid' || s.amount_paid < s.total) && !corrected.has(s.id))
      .map(s => ({ vendor_id: v.id, sale_id: s.id, issue: 'Vendor paid; linked sale is not paid' }));
  });
}
export function dailySales(sales: LedgerSale[], reversed: Set<string>) {
  const totals = new Map<string, { day: string; payment_method: string; sales: number; collected: number; discount: number }>();
  for (const s of sales) {
    if (reversed.has(s.id)) continue;
    const day = lagosDay(s.created_at);
    const key = `${day}:${s.payment_method}`;
    const row = totals.get(key) || { day, payment_method: s.payment_method, sales: 0, collected: 0, discount: 0 };
    row.sales += Number(s.total); row.collected += Number(s.amount_paid) - Number(s.change_amount || 0); row.discount += Number(s.discount || 0);
    totals.set(key, row);
  }
  return [...totals.values()];
}
export interface LedgerExpense { id: string; incurred_at: string; amount: number; payment_source: string; }
export function dailyCashMovement(sales: LedgerSale[], expenses: LedgerExpense[], reversed: Set<string>) {
  const cents = (value: number) => Math.round(Number(value) * 100);
  const totals = new Map<string, { day: string; sales: number; cash_collected: number; cash_expenses: number; other_expenses: number; split_unallocated: number }>();
  const rowFor = (day: string) => {
    const row = totals.get(day) || { day, sales: 0, cash_collected: 0, cash_expenses: 0, other_expenses: 0, split_unallocated: 0 };
    totals.set(day, row);
    return row;
  };
  for (const sale of sales) {
    if (reversed.has(sale.id)) continue;
    const row = rowFor(lagosDay(sale.created_at));
    row.sales += cents(sale.total);
    const collected = cents(sale.amount_paid) - cents(sale.change_amount || 0);
    if (sale.payment_method === 'cash') row.cash_collected += collected;
    else if (sale.payment_method === 'split' && sale.payment_breakdown) row.cash_collected += cents(sale.payment_breakdown.cash || 0);
    else if (sale.payment_method === 'split' || sale.payment_method === 'partial') row.split_unallocated += collected;
  }
  for (const expense of expenses) {
    const row = rowFor(lagosDay(expense.incurred_at));
    if (expense.payment_source === 'cash') row.cash_expenses += cents(expense.amount);
    else row.other_expenses += cents(expense.amount);
  }
  return [...totals.values()].map(row => ({ day: row.day, sales: row.sales / 100, cash_collected: row.cash_collected / 100, cash_expenses: row.cash_expenses / 100, other_expenses: row.other_expenses / 100, split_unallocated: row.split_unallocated / 100, net_cash_movement: (row.cash_collected - row.cash_expenses) / 100 }));
}
export function groupCashMovement(rows: ReturnType<typeof dailyCashMovement>, period: 'day' | 'week' | 'month' | 'year') {
  const keyFor = (day: string) => {
    if (period === 'day') return day;
    if (period === 'month') return day.slice(0, 7);
    if (period === 'year') return day.slice(0, 4);
    const date = new Date(`${day}T12:00:00Z`);
    const weekday = (date.getUTCDay() + 6) % 7;
    date.setUTCDate(date.getUTCDate() - weekday);
    return `Week of ${date.toISOString().slice(0, 10)}`;
  };
  const totals = new Map<string, Omit<(typeof rows)[number], 'day'> & { period: string }>();
  for (const row of rows) {
    const key = keyFor(row.day);
    const current = totals.get(key) || { period: key, sales: 0, cash_collected: 0, cash_expenses: 0, net_cash_movement: 0, other_expenses: 0, split_unallocated: 0 };
    current.sales += row.sales; current.cash_collected += row.cash_collected; current.cash_expenses += row.cash_expenses;
    current.net_cash_movement += row.net_cash_movement; current.other_expenses += row.other_expenses; current.split_unallocated += row.split_unallocated;
    totals.set(key, current);
  }
  return [...totals.values()].map(row => ({ ...row,
    sales: Math.round(row.sales * 100) / 100,
    cash_collected: Math.round(row.cash_collected * 100) / 100,
    cash_expenses: Math.round(row.cash_expenses * 100) / 100,
    other_expenses: Math.round(row.other_expenses * 100) / 100,
    split_unallocated: Math.round(row.split_unallocated * 100) / 100,
    net_cash_movement: Math.round(row.net_cash_movement * 100) / 100,
  }));
}
export function csvCell(value: unknown) {
  let text = typeof value === 'object' ? JSON.stringify(value) : String(value ?? '');
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}
