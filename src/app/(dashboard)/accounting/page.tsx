'use client';
import { TranslatedText, useCopy } from '@/i18n/text';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { NativeSelect } from '@/components/ui/native-select';
import { Card, CardContent } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { toast } from 'sonner';
import { AccessGuard } from '@/components/shared/access-guard';
import { downloadTablePDF } from '@/lib/pdf/table-pdf';
import { csvCell, groupCashMovement } from '@/lib/accounting/reconciliation';
import { useAuthStore } from '@/store';

export default function AccountingPage() { return <AccessGuard allow={['business_owner', 'admin']}><Accounting /></AccessGuard>; }
function Accounting() {
  const isOwner = useAuthStore(state => state.user?.role === 'business_owner');
  const copy = useCopy();
  const client = useQueryClient();
  const [report, setReport] = useState('daily');
  const [cashPeriod, setCashPeriod] = useState<'day' | 'week' | 'month' | 'year'>('day');
  const [from, setFrom] = useState(''); const [to, setTo] = useState('');
  const [includeHistory, setIncludeHistory] = useState(false);
  const [action, setAction] = useState<Record<string, unknown> | null>(null); const [reason, setReason] = useState('');
  const [cashier, setCashier] = useState(''); const [opened, setOpened] = useState('');
  const [counted, setCounted] = useState<Record<string, string>>({ cash: '', transfer: '', pos_terminal: '', split: '', partial: '' });
  const [pending, setPending] = useState(false);
  const [expenseId, setExpenseId] = useState(() => crypto.randomUUID());
  const [expenseAmount, setExpenseAmount] = useState('');
  const [expenseSource, setExpenseSource] = useState('cash');
  const [expenseCategory, setExpenseCategory] = useState('other');
  const [expenseDescription, setExpenseDescription] = useState('');
  const [savingExpense, setSavingExpense] = useState(false);
  const { data, error, isLoading } = useQuery({ queryKey: ['accounting', from, to, includeHistory], queryFn: async () => {
    const r = await fetch(`/api/accounting?from=${from}&to=${to}&include_history=${includeHistory}`); const body = await r.json(); if (!r.ok) throw new Error(body.error); return body;
  } });
  const rows: Record<string, unknown>[] = report === 'cash_movement' && data?.cash_movement
    ? (cashPeriod === 'day' ? data.cash_movement : groupCashMovement(data.cash_movement, cashPeriod))
    : data?.[report] || [];
  const columns = Array.from(new Set(rows.flatMap(Object.keys)));
  const text = (v: unknown) => typeof v === 'object' ? JSON.stringify(v) : String(v ?? '');
  const exportCSV = () => {
    const url = URL.createObjectURL(new Blob([[columns.map(csvCell).join(','), ...rows.map(r => columns.map(k => csvCell(r[k])).join(','))].join('\r\n')], { type: 'text/csv' }));
    const a = document.createElement('a'); a.href = url; a.download = `${report}.csv`; a.click(); URL.revokeObjectURL(url);
  };
  const confirm = async () => {
    setPending(true);
    try { const r = await fetch(action?.action === 'void_expense' ? '/api/accounting/expenses' : '/api/accounting', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...action, action: action?.action === 'void_expense' ? 'void' : action?.action, reason, confirm: true }) }); const body = await r.json(); if (!r.ok) throw new Error(body.error); toast.success('Accounting entry recorded'); setAction(null); setReason(''); await client.invalidateQueries({ queryKey: ['accounting'] }); }
    catch (e) { toast.error(e instanceof Error ? e.message : 'Failed'); } finally { setPending(false); }
  };
  const saveExpense = async () => {
    const amount = Number(expenseAmount);
    if (!Number.isFinite(amount) || amount <= 0 || Math.abs(Math.round(amount * 100) - amount * 100) > 0.000001 || expenseDescription.trim().length < 3) {
      toast.error('Enter an amount and a short description'); return;
    }
    if (!navigator.onLine) { toast.error('Connect to the internet before recording this expense'); return; }
    setSavingExpense(true);
    try {
      const response = await fetch('/api/accounting/expenses', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: expenseId, amount, payment_source: expenseSource, category: expenseCategory, description: expenseDescription.trim() }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Expense could not be saved');
      toast.success('Expense recorded');
      setExpenseId(crypto.randomUUID()); setExpenseAmount(''); setExpenseDescription('');
      await client.invalidateQueries({ queryKey: ['accounting'] });
    } catch (error) { toast.error(error instanceof Error ? error.message : 'Expense could not be saved'); }
    finally { setSavingExpense(false); }
  };
  return <div className="min-w-0 space-y-6"><h1 className="tt-page-title"><TranslatedText text={"Accounting and reconciliation"} /></h1>
    <p className="tt-muted text-sm"><TranslatedText text={"Review sales, reconcile payments, and sign off cash-up periods."} /></p>
    <div className="flex flex-wrap gap-3"><Button asChild variant="outline"><Link href="/audit"><TranslatedText text={"Audit trail and exports"} /></Link></Button>
    <Button asChild variant="outline"><Link href="/imports"><TranslatedText text={"Import business data"} /></Link></Button></div>
    <details id="expenses" open className="rounded-[var(--radius-lg)] border border-border bg-card p-4 sm:p-6"><summary className="min-h-11 cursor-pointer py-2 font-semibold"><TranslatedText text="Record shop expense" /></summary>
      <p className="tt-muted mb-4 text-sm">Record delivery, unloading and other shop spending. A cash expense reduces cash in the drawer while sales revenue stays the same. Internet is required to save.</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-sm">Amount (₦)<Input type="number" min="0.01" step="0.01" value={expenseAmount} onChange={e => setExpenseAmount(e.target.value)} /></label>
        <label className="space-y-1 text-sm">Paid from<NativeSelect value={expenseSource} onChange={e => setExpenseSource(e.target.value)}><option value="cash">Shop cash</option><option value="transfer">Bank transfer</option><option value="pos_terminal">POS terminal</option></NativeSelect></label>
        <label className="space-y-1 text-sm">What for?<NativeSelect value={expenseCategory} onChange={e => setExpenseCategory(e.target.value)}><option value="transport">Transport / delivery</option><option value="loading">Loading / unloading</option><option value="supplies">Shop supplies</option><option value="utilities">Utilities</option><option value="rent">Rent</option><option value="wages">Wages</option><option value="other">Other</option></NativeSelect></label>
        <label className="space-y-1 text-sm">Details<Input maxLength={500} value={expenseDescription} onChange={e => setExpenseDescription(e.target.value)} placeholder="Example: Paid for unloading goods" /></label>
      </div>
      {data?.expenses_available === false && <p role="status" className="mt-3 text-sm text-destructive">Expense recording will be available after the database update.</p>}
      <Button className="mt-4" disabled={savingExpense || data?.expenses_available === false} onClick={saveExpense}>{savingExpense ? 'Saving…' : 'Save expense'}</Button>
    </details>
    <label className="block"><input type="checkbox" checked={includeHistory} onChange={e => setIncludeHistory(e.target.checked)} />{" "}<TranslatedText text={"Include imported historical sales"} /></label>
    <Card><CardContent className="grid items-end gap-4 pt-5 sm:grid-cols-2 lg:grid-cols-4"><label className="block min-w-0 space-y-2 text-sm font-medium"><TranslatedText text={"Report"} />{" "}<NativeSelect value={report} onChange={e => setReport(e.target.value)} >{Object.entries({ daily: 'Daily sales', cash_movement: 'Cash movement by day', expenses: 'Shop expenses', mismatches: 'Vendor payment reconciliation', exceptions: 'Voids, discounts and adjustments', movements: 'Stock movements', closes: 'Cash-up closes', sales: 'Sales and reversals' }).map(([k,v]) => <option key={k} value={k}><TranslatedText text={v} /></option>)}</NativeSelect></label>
      <label className="block min-w-0 space-y-2 text-sm font-medium"><TranslatedText text={"From"} />{" "}<Input type="date" value={from} onChange={e => setFrom(e.target.value)} /></label><label className="block min-w-0 space-y-2 text-sm font-medium"><TranslatedText text={"To"} />{" "}<Input type="date" value={to} onChange={e => setTo(e.target.value)} /></label>
      <div className="flex flex-wrap gap-2"><Button variant="outline" onClick={exportCSV}><TranslatedText text={"Export CSV"} /></Button><Button variant="outline" onClick={() => downloadTablePDF({ title: report, headers: columns, rows: rows.map(r => columns.map(k => text(r[k]))), filename: report })}><TranslatedText text={"Export PDF"} /></Button></div></CardContent></Card>
    {isLoading && <p><TranslatedText text={"Loading…"} /></p>}{error && <p role="alert">{error.message}</p>}
    {report === 'cash_movement' && <p className="tt-muted text-sm">Net cash movement is cash sales collected less recorded cash expenses. Split and partial payments without a breakdown are listed as unallocated, so check that column before using this as a drawer balance.</p>}
    {report === 'cash_movement' && data?.expenses_available === false && <p role="status" className="text-sm text-destructive">Expense data is unavailable until the database update. These totals exclude shop spending.</p>}
    {report === 'cash_movement' && <label className="block max-w-xs space-y-1 text-sm">Period<NativeSelect value={cashPeriod} onChange={e => setCashPeriod(e.target.value as typeof cashPeriod)}><option value="day">Daily</option><option value="week">Weekly</option><option value="month">Monthly</option><option value="year">Yearly</option></NativeSelect></label>}
    <div className="tt-responsive-table overflow-x-hidden sm:overflow-auto"><table className="w-full text-sm tt-tabular [&_th]:bg-muted [&_th]:p-3 [&_th]:text-left [&_td]:border-b [&_td]:border-border [&_td]:p-3"><thead><tr>{columns.map(k => <th key={k}>{k.replaceAll('_',' ')}</th>)}<th><TranslatedText text={"Action"} /></th></tr></thead><tbody>{rows.map((r,i) => <tr key={text(r.id ?? i)}>{columns.map(k => <td data-label={k.replaceAll('_',' ')} key={k} className="max-w-sm border p-2 break-words">{text(r[k])}</td>)}<td data-label="Action">{isOwner && report === 'expenses' && !r.voided && typeof r.id === 'string' && <Button variant="outline" onClick={() => setAction({ action: 'void_expense', expense_id: r.id })}>Void expense</Button>}{isOwner && report === 'mismatches' && typeof r.sale_id === 'string' && <Button onClick={() => setAction({ sale_id: r.sale_id, kind: 'vendor_payment_correction' })}><TranslatedText text={"Review correction"} /></Button>}{isOwner && report === 'sales' && !r.imported && ['void','refund','return'].map(kind => <Button className="min-h-11 p-1 underline" key={kind} onClick={() => setAction({ sale_id: r.id, kind })}><TranslatedText text={kind} /></Button>)}</td></tr>)}</tbody></table></div>
    <details className="space-y-4 rounded-[var(--radius-lg)] border border-border bg-card p-4 sm:p-6"><summary className="min-h-11 cursor-pointer py-2 font-semibold"><TranslatedText text={"Close a cash-up period"} /></summary><p><TranslatedText text={"Owner/manager sign-off. Enter actual counted totals per payment method."} /> This existing close calculation does not yet deduct recorded shop expenses or divide split sales by payment method; use the cash movement report when reviewing the drawer.</p>
      <label className="block min-w-0 space-y-2 text-sm font-medium"><TranslatedText text={"Cashier ID"} />{" "}<Input  value={cashier} onChange={e => setCashier(e.target.value)} /></label><label className="block min-w-0 space-y-2 text-sm font-medium"><TranslatedText text={"Opened"} />{" "}<Input type="datetime-local" value={opened} onChange={e => setOpened(e.target.value)} /></label>
      {Object.keys(counted).map(k => <label className="block" key={k}>{k} <Input type="number" min="0" step="0.01" value={counted[k]} onChange={e => setCounted({ ...counted, [k]: e.target.value })} /></label>)}
      <Button disabled={!cashier || !opened || Object.values(counted).some(v => v === '')} onClick={() => setAction({ action: 'close', cashier_id: cashier, opened_at: new Date(opened).toISOString(), counted: Object.fromEntries(Object.entries(counted).map(([k,v]) => [k, Number(v)])) })}><TranslatedText text={"Preview close"} /></Button></details>
    {!isLoading && !error && rows.length === 0 && <EmptyState title={copy("No entries for this report")} body={copy("Choose another report or date range. New business activity will appear here.")} />}
    <Dialog open={Boolean(action)} onOpenChange={open => { if (!open && !pending) setAction(null); }}>
      <DialogContent className="w-[calc(100%-2rem)] max-h-[90dvh] overflow-y-auto">
        <DialogHeader><DialogTitle><TranslatedText text={"Review permanent accounting entry"} /></DialogTitle><DialogDescription><TranslatedText text={"Check the entry and enter a reason before confirming. This action is recorded in your audit trail."} /></DialogDescription></DialogHeader>
        <dl className="space-y-3 rounded-lg bg-muted p-4 text-sm">{Object.entries(action || {}).map(([key,value]) => <div key={key} className="space-y-1"><dt className="tt-muted capitalize">{key.replaceAll('_',' ')}</dt><dd className="break-words font-medium">{text(value)}</dd></div>)}</dl>
        <label className="block space-y-2 text-sm font-medium"><TranslatedText text={"Reason"} />{" "}<Textarea value={reason} onChange={e => setReason(e.target.value)} /></label>
        <DialogFooter className="gap-2"><Button variant="outline" disabled={pending} onClick={() => setAction(null)}><TranslatedText text={"Cancel"} /></Button><Button disabled={pending || reason.trim().length < 3} onClick={confirm}><TranslatedText text={pending ? 'Saving…' : 'Confirm and sign'} /></Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </div>;
}
