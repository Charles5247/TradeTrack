'use client';

import React from 'react';
import { createClient } from '@/lib/supabase/client';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';

interface Instalment { id: string; sequence: number; amount_kobo: number; due_at: string; paid_at: string | null }
interface Purchase { id: string; organization_id: string; tier_product_limit: number; state: string; status: string;
  care_status: string; instalments: Instalment[] }
interface Listing { purchases: Purchase[]; slotsUsed: number; slotCap: number; closesAt: string }

const money = (kobo: number) => new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN' }).format(kobo / 100);

export function LifetimeOfferAdmin() {
  const [listing, setListing] = React.useState<Listing | null>(null);
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [reference, setReference] = React.useState('');
  const [reason, setReason] = React.useState('');
  const [dealOrg, setDealOrg] = React.useState('');
  const [dealTier, setDealTier] = React.useState(300);
  const [dealPrice, setDealPrice] = React.useState('');
  const [dealCare, setDealCare] = React.useState('');
  const [dealInstalments, setDealInstalments] = React.useState(1);
  const request = React.useCallback(async (body?: object) => {
    setBusy(true); setError('');
    try {
      const { data: { session } } = await createClient().auth.getSession();
      if (!session) throw new Error('Sign in again');
      const response = await fetch('/api/subscriptions/lifetime/admin', {
        method: body ? 'POST' : 'GET', cache: 'no-store',
        headers: { Authorization: `Bearer ${session.access_token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Request failed');
      if (body) { setReference(''); setReason(''); await request(); }
      else setListing(result);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Request failed'); }
    finally { setBusy(false); }
  }, []);
  React.useEffect(() => { void Promise.resolve().then(() => request()); }, [request]);
  if (!listing) return null;
  return <Card><CardContent className="space-y-3 py-5">
    <h2 className="text-lg font-semibold">Lifetime founding purchases</h2>
    <p>Slots used: {listing.slotsUsed} of {listing.slotCap}. Closes {new Date(listing.closesAt).toLocaleDateString('en-NG')}.</p>
    <label className="block">Bank transfer reference <input className="ml-2 rounded border bg-background p-2" value={reference} onChange={event => setReference(event.target.value)} /></label>
    <label className="block">Reason for status override <input className="ml-2 rounded border bg-background p-2" value={reason} onChange={event => setReason(event.target.value)} /></label>
    <details><summary>Set a private lifetime deal</summary><div className="flex flex-wrap gap-2 py-2">
      <input aria-label="Business ID" placeholder="Business ID" className="rounded border bg-background p-2" value={dealOrg} onChange={event => setDealOrg(event.target.value)} />
      <select aria-label="Product tier" className="rounded border bg-background p-2" value={dealTier} onChange={event => setDealTier(Number(event.target.value))}>
        {[300,500,1500,3000,5000].map(value => <option key={value} value={value}>{value} products</option>)}
      </select>
      <input aria-label="Private price in naira" type="number" min="1" step="1" placeholder="Lifetime price ₦" className="rounded border bg-background p-2" value={dealPrice} onChange={event => setDealPrice(event.target.value)} />
      <input aria-label="Yearly care in naira" type="number" min="1" step="1" placeholder="Yearly care ₦" className="rounded border bg-background p-2" value={dealCare} onChange={event => setDealCare(event.target.value)} />
      <select aria-label="Number of payments" className="rounded border bg-background p-2" value={dealInstalments} onChange={event => setDealInstalments(Number(event.target.value))}>
        {[1,2,4].map(value => <option key={value} value={value}>{value} payment{value > 1 ? 's' : ''}</option>)}
      </select>
      <Button disabled={busy || !dealOrg || !reason.trim() || Number(dealPrice) <= 0 || Number(dealCare) <= 0 || !Number.isSafeInteger(Number(dealPrice) * 100) || !Number.isSafeInteger(Number(dealCare) * 100)}
        onClick={() => void request({ action: 'set_custom_deal', organizationId: dealOrg, productLimit: dealTier,
          priceKobo: Number(dealPrice) * 100, careFeeKobo: Number(dealCare) * 100,
          instalments: dealInstalments, reason })}>Save private deal</Button>
    </div><p className="text-sm text-muted-foreground">The merchant must accept the terms before any payment starts.</p></details>
    {listing.purchases.map(purchase => <div key={purchase.id} className="rounded border p-3">
      <p className="font-medium">Business {purchase.organization_id} · {purchase.state} · {purchase.tier_product_limit} products · {purchase.status} · care {purchase.care_status}</p>
      {purchase.instalments?.map(item => <div key={item.id} className="flex flex-wrap items-center gap-2 text-sm">
        <span>Instalment {item.sequence}: {money(item.amount_kobo)} · {item.paid_at ? 'Paid' : `Due ${new Date(item.due_at).toLocaleDateString('en-NG')}`}</span>
        {!item.paid_at && purchase.status === 'pending' && <Button size="sm" variant="outline" disabled={busy || !reference.trim()}
          onClick={() => void request({ action: 'record_bank_transfer', instalmentId: item.id, amountKobo: item.amount_kobo, reference: reference.trim() })}>Record bank transfer</Button>}
      </div>)}
      {purchase.status === 'pending' && <><Button size="sm" variant="outline" disabled={busy || !reason.trim()}
        onClick={() => void request({ action: 'lapse', purchaseId: purchase.id, reason })}>Mark lapsed</Button>
        <Button size="sm" variant="outline" disabled={busy || !reason.trim()}
          onClick={() => void request({ action: 'cancel', purchaseId: purchase.id, reason })}>Cancel</Button></>}
      {purchase.status === 'lapsed' && <Button size="sm" variant="outline" disabled={busy || !reason.trim()}
        onClick={() => void request({ action: 'restore', purchaseId: purchase.id, reason })}>Restore (override)</Button>}
    </div>)}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </CardContent></Card>;
}
