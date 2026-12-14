'use client';

import { useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { useAuthStore } from '@/store';
import { AccessGuard } from '@/components/shared/access-guard';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';

export default function ShopExpensesPage() {
  return <AccessGuard allow={['business_owner', 'admin', 'cashier']}><ExpenseForm /></AccessGuard>;
}

function ExpenseForm() {
  const user = useAuthStore(state => state.user);
  const [id, setId] = useState(() => crypto.randomUUID());
  const [amount, setAmount] = useState('');
  const [paymentSource, setPaymentSource] = useState('cash');
  const [category, setCategory] = useState('other');
  const [description, setDescription] = useState('');
  const [saving, setSaving] = useState(false);

  const save = async () => {
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0 || Math.abs(Math.round(value * 100) - value * 100) > 0.000001 || description.trim().length < 3) {
      toast.error('Enter a valid amount and a short description');
      return;
    }
    if (!navigator.onLine) { toast.error('Connect to the internet before recording this expense'); return; }
    setSaving(true);
    try {
      const response = await fetch('/api/accounting/expenses', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, amount: value, payment_source: paymentSource, category, description: description.trim() }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Expense could not be saved');
      toast.success('Expense recorded');
      setId(crypto.randomUUID()); setAmount(''); setDescription('');
    } catch (error) { toast.error(error instanceof Error ? error.message : 'Expense could not be saved'); }
    finally { setSaving(false); }
  };

  return <main className="mx-auto max-w-2xl space-y-5 p-4 sm:p-6">
    <h1 className="tt-page-title">Record shop expense</h1>
    <p className="tt-muted text-sm">The expense will be recorded under your signed-in account ({user?.full_name || 'current user'}). Shop cash spending reduces the cash in the drawer, not sales revenue. Internet is required to save.</p>
    <div className="grid gap-4 sm:grid-cols-2">
      <label className="space-y-1 text-sm">Amount (₦)<Input type="number" min="0.01" step="0.01" value={amount} onChange={event => setAmount(event.target.value)} /></label>
      <label className="space-y-1 text-sm">Paid from<NativeSelect value={paymentSource} onChange={event => setPaymentSource(event.target.value)}><option value="cash">Shop cash</option><option value="transfer">Bank transfer</option><option value="pos_terminal">POS terminal</option></NativeSelect></label>
      <label className="space-y-1 text-sm">What for?<NativeSelect value={category} onChange={event => setCategory(event.target.value)}><option value="transport">Transport / delivery</option><option value="loading">Loading / unloading</option><option value="supplies">Shop supplies</option><option value="utilities">Utilities</option><option value="rent">Rent</option><option value="wages">Wages</option><option value="other">Other</option></NativeSelect></label>
      <label className="space-y-1 text-sm">Details<Input maxLength={500} value={description} onChange={event => setDescription(event.target.value)} placeholder="Example: Paid for unloading goods" /></label>
    </div>
    <div className="flex flex-wrap gap-3"><Button disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save expense'}</Button>{user?.role !== 'cashier' && <Button asChild variant="outline"><Link href="/accounting">View accounting report</Link></Button>}</div>
  </main>;
}
