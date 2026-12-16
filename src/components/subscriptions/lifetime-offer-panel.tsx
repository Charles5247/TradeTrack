'use client';

import React from 'react';
import { createClient } from '@/lib/supabase/client';
import { NIGERIAN_STATES } from '@/lib/ai/local-price-contract';
import { LIFETIME_TERMS } from '@/lib/subscriptions/lifetime-offer';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';

interface Tier { product_limit: number; cashier_limit: number; price_kobo: number; care_fee_kobo: number; ai_monthly_cap: number }
interface Instalment { id: string; sequence: number; amount_kobo: number; due_at: string; paid_at: string | null; payment_method: string | null }
interface Offer { available: boolean; needsState?: boolean; belowMinimum?: boolean; state?: string; productCount?: number;
  termsVersion?: string; instalmentOptions?: number[]; tiers?: Tier[];
  purchase?: { id: string; status: string; tier_product_limit: number; care_status: string; care_due_at: string | null };
  instalments?: Instalment[]; upgrade?: { id: string; target_product_limit: number; amount_kobo: number; status: string } | null }

const money = (kobo: number) => new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN', maximumFractionDigits: 2 }).format(kobo / 100);

async function authHeaders() {
  const { data: { session } } = await createClient().auth.getSession();
  if (!session) throw new Error('Sign in again to continue');
  return { Authorization: `Bearer ${session.access_token}` };
}

export function LifetimeOfferPanel() {
  const [offer, setOffer] = React.useState<Offer | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [tier, setTier] = React.useState<number | null>(null);
  const [payments, setPayments] = React.useState(1);
  const [accepted, setAccepted] = React.useState(false);
  const [state, setState] = React.useState('');
  const [mobile, setMobile] = React.useState('');
  const [upgradeTier, setUpgradeTier] = React.useState<number | null>(null);
  const refresh = React.useCallback(async () => {
    try {
      const response = await fetch('/api/subscriptions/lifetime', { headers: await authHeaders(), cache: 'no-store' });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Offer unavailable');
      setOffer(result);
      if (result.available && result.tiers?.length) {
        setTier((current: number | null) => current ?? result.tiers.find((item: Tier) => item.product_limit >= result.productCount)?.product_limit ?? null);
        setPayments(result.instalmentOptions?.[0] ?? 1);
      }
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Offer unavailable'); }
    finally { setLoading(false); }
  }, []);
  React.useEffect(() => { void Promise.resolve().then(refresh); }, [refresh]);
  async function post(path: string, body: object) {
    setBusy(true); setError('');
    try {
      const response = await fetch(path, { method: 'POST', headers: { ...(await authHeaders()), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Please retry');
      if (result.paymentUrl) window.location.assign(result.paymentUrl);
      else await refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Please retry'); }
    finally { setBusy(false); }
  }
  if (loading || !offer) return null;
  if (!offer.available && !offer.needsState && !offer.belowMinimum && !offer.purchase) return null;
  const selected = offer.tiers?.find(item => item.product_limit === tier);
  return <Card className="border-primary/40"><CardContent className="space-y-4 py-5">
    <div><h2 className="text-xl font-semibold">Lifetime Founding Offer</h2><p className="text-sm text-muted-foreground">Limited slots</p></div>
    {offer.needsState && <div className="space-y-2"><p>Set your business state to check eligibility.</p>
      <select aria-label="Business state" className="rounded border bg-background p-2" value={state} onChange={event => setState(event.target.value)}>
        <option value="">Choose state</option>{NIGERIAN_STATES.map(name => <option key={name} value={name}>{name}</option>)}
      </select><Button disabled={busy || !state} onClick={() => void post('/api/subscriptions/lifetime/state', { state })}>Save business state</Button></div>}
    {offer.belowMinimum && <p>Your shop has {offer.productCount ?? 0} product types. This offer starts at 101 product types; your current plan stays available.</p>}
    {offer.available && <>
      <p>Available in {offer.state}. Your shop has {offer.productCount} product types. Choose a tier; your current tier is marked.</p>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">{offer.tiers?.map(item => <button key={item.product_limit} type="button"
        disabled={(offer.productCount ?? 0) > item.product_limit} onClick={() => setTier(item.product_limit)}
        className={`rounded border p-4 text-left disabled:opacity-50 ${tier === item.product_limit ? 'border-primary bg-primary/10' : ''}`}>
        <strong>Up to {item.product_limit.toLocaleString()} product types</strong>
        {offer.tiers?.find(t => t.product_limit >= (offer.productCount ?? 0))?.product_limit === item.product_limit && <span className="ml-2 text-xs">Your tier</span>}
        <p>{money(item.price_kobo)} once · {item.cashier_limit} cashiers</p>
        <p className="text-sm">Yearly cloud and support from year two: {money(item.care_fee_kobo)}</p>
        <p className="text-sm">AI: {item.ai_monthly_cap > 0 ? `up to ${item.ai_monthly_cap} requests/month, subject to plan entitlement` : 'not included'}</p>
      </button>)}</div>
      <label>Payment option <select className="ml-2 rounded border bg-background p-2" value={payments} onChange={event => setPayments(Number(event.target.value))}>
        {offer.instalmentOptions?.map(count => <option key={count} value={count}>{count === 1 ? 'Pay in full' : `${count} monthly instalments`}</option>)}
      </select></label>
      {selected && <p>{payments === 1 ? money(selected.price_kobo) : `${payments} payments; first payment ${money(Math.floor(selected.price_kobo / payments))}`}. Lifetime access begins after the final confirmed payment. Your current plan stays in place until then.</p>}
      <p className="text-sm">{LIFETIME_TERMS}</p>
      <label className="flex gap-2"><input type="checkbox" checked={accepted} onChange={event => setAccepted(event.target.checked)} />I accept these terms.</label>
      <Button disabled={busy || !accepted || !selected} onClick={() => void post('/api/subscriptions/lifetime', { productLimit: tier, instalments: payments, termsVersion: offer.termsVersion, accepted })}>Reserve offer</Button>
    </>}
    {offer.purchase && <><p>Purchase status: {offer.purchase.status}. Care fee: {offer.purchase.care_status}{offer.purchase.care_due_at ? `, due ${new Date(offer.purchase.care_due_at).toLocaleDateString('en-NG')}` : ''}.</p>
      <ol className="space-y-1">{offer.instalments?.map(item => <li key={item.id}>Payment {item.sequence}: {money(item.amount_kobo)} · {item.paid_at ? 'Paid' : `Due ${new Date(item.due_at).toLocaleDateString('en-NG')}`}</li>)}</ol>
      {offer.purchase.status === 'pending' && <><input aria-label="Payment phone number" className="rounded border bg-background p-2" type="tel" placeholder="Payment phone number" value={mobile} onChange={event => setMobile(event.target.value)} />
        <Button disabled={busy || !mobile} onClick={() => void post('/api/subscriptions/lifetime/checkout', { purchaseId: offer.purchase?.id, mobile })}>Pay next instalment with Zainpay</Button></>}
      {offer.purchase.status === 'active' && (offer.tiers?.length ?? 0) > 0 && <div className="space-y-2">
        <h3 className="font-semibold">Upgrade your lifetime tier</h3>
        {offer.upgrade ? <p>Upgrade to {offer.upgrade.target_product_limit.toLocaleString()} product types: {money(offer.upgrade.amount_kobo)} due.</p>
          : <><select aria-label="Higher lifetime tier" className="rounded border bg-background p-2" value={upgradeTier ?? ''}
              onChange={event => setUpgradeTier(Number(event.target.value))}>
              <option value="">Choose a higher tier</option>
              {offer.tiers?.filter(item => item.product_limit > offer.purchase!.tier_product_limit && item.product_limit >= (offer.productCount ?? 0))
                .map(item => <option key={item.product_limit} value={item.product_limit}>Up to {item.product_limit.toLocaleString()} products: {money(item.price_kobo - (offer.tiers?.find(t => t.product_limit === offer.purchase!.tier_product_limit)?.price_kobo ?? 0))}</option>)}
            </select><p className="text-sm">Your yearly care fee updates to the higher tier after payment.</p>
            <label className="flex gap-2"><input type="checkbox" checked={accepted} onChange={event => setAccepted(event.target.checked)} />I accept the current lifetime terms.</label>
            <Button disabled={busy || !accepted || !upgradeTier} onClick={() => void post('/api/subscriptions/lifetime', {
              upgradePurchaseId: offer.purchase?.id, productLimit: upgradeTier, termsVersion: offer.termsVersion, accepted,
            })}>Reserve upgrade</Button></>}
        {offer.upgrade && <><input aria-label="Upgrade payment phone number" className="rounded border bg-background p-2" type="tel"
            placeholder="Payment phone number" value={mobile} onChange={event => setMobile(event.target.value)} />
          <Button disabled={busy || !mobile} onClick={() => void post('/api/subscriptions/lifetime/checkout', {
            purchaseId: offer.purchase?.id, upgradeId: offer.upgrade?.id, mobile,
          })}>Pay upgrade with Zainpay</Button></>}
      </div>}
    </>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </CardContent></Card>;
}
