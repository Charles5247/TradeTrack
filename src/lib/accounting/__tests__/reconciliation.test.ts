import { expect, it } from 'vitest';
import { csvCell, dailyCashMovement, dailySales, groupCashMovement, vendorMismatches } from '../reconciliation';
const sale = { id: 's', created_at: '2026-09-28T23:30:00Z', payment_method: 'cash', total: 100, amount_paid: 0, payment_status: 'unpaid', notes: 'Vendor transaction v' };
it('detects historical vendor mismatches and recognizes audited corrections', () => {
  const vendor = { id: 'v', total_value: 100, amount_paid: 100, status: 'completed' };
  expect(vendorMismatches([vendor], [sale], new Set())).toHaveLength(1);
  expect(vendorMismatches([vendor], [sale], new Set(['s']))).toHaveLength(0);
  expect(vendorMismatches([vendor], [], new Set())[0].issue).toContain('Missing');
});
it('uses Lagos dates and excludes reversed sales', () => {
  expect(dailySales([sale], new Set())[0]).toMatchObject({ day: '2026-09-29', sales: 100, collected: 0 });
  expect(dailySales([sale], new Set(['s']))).toEqual([]);
});
it('keeps expenses separate from sales and flags unallocated split payments', () => {
  const sales = [
    { ...sale, id: 'cash', total: 50000, amount_paid: 50000 },
    { ...sale, id: 'bank', payment_method: 'transfer', total: 25000, amount_paid: 25000 },
    { ...sale, id: 'split', payment_method: 'split', total: 100000, amount_paid: 100000 },
  ];
  const expenses = [{ id: 'out', incurred_at: sale.created_at, amount: 5000, payment_source: 'cash' }];
  expect(dailyCashMovement(sales, expenses, new Set())[0]).toMatchObject({ sales: 175000, cash_collected: 50000, cash_expenses: 5000, net_cash_movement: 45000, split_unallocated: 100000 });
  expect(dailyCashMovement(sales, expenses, new Set(['cash']))[0]).toMatchObject({ sales: 125000, net_cash_movement: -5000 });
  expect(groupCashMovement(dailyCashMovement(sales, expenses, new Set()), 'month')[0]).toMatchObject({ period: '2026-09', sales: 175000, net_cash_movement: 45000 });
  const documentedSplit = [{ ...sale, payment_method: 'split', total: 100000, amount_paid: 100000, payment_breakdown: { cash: 50000, transfer: 50000 } }];
  expect(dailyCashMovement(documentedSplit, expenses, new Set())[0]).toMatchObject({ sales: 100000, cash_collected: 50000, cash_expenses: 5000, net_cash_movement: 45000, split_unallocated: 0 });
});
it('quotes CSV and neutralizes spreadsheet formulas', () => {
  expect(csvCell('a,"b')).toBe('"a,""b"');
  expect(csvCell('=HYPERLINK("x")')).toMatch(/^"'/);
});
