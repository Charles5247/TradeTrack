'use client';

import React from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { useAuthStore } from '@/store';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';

interface PosterTier {
  product_limit: number;
  cashier_limit: number;
  price_kobo: number;
  care_fee_kobo: number;
  ai_monthly_cap: number | null;
}
interface PosterOffer {
  available: boolean;
  state?: 'kano' | 'kaduna';
  productCount?: number;
  closesAt?: string;
  termsVersion?: string;
  instalments?: number;
  tiers?: PosterTier[];
}

const money = (kobo: number) => new Intl.NumberFormat('en-NG', {
  style: 'currency', currency: 'NGN', maximumFractionDigits: 0,
}).format(kobo / 100);

export function LifetimeOfferPoster() {
  const user = useAuthStore(state => state.user);
  const pathname = usePathname() ?? '';
  const [offer, setOffer] = React.useState<PosterOffer | null>(null);
  const [open, setOpen] = React.useState(false);
  const attempted = React.useRef('');

  React.useEffect(() => {
    if (!user || user.status !== 'active' || user.must_change_password
      || !['business_owner', 'admin', 'cashier'].includes(user.role)
      || !user.organization_id || !navigator.onLine || pathname.startsWith('/pos')) return;
    const key = `lifetime-offer-poster:${user.id}:${user.organization_id}`;
    if (attempted.current === key) return;
    try { if (sessionStorage.getItem(key)) return; } catch { return; }
    attempted.current = key;
    let cancelled = false;
    void (async () => {
      try {
        const { data: { session } } = await createClient().auth.getSession();
        if (!session || cancelled) return;
        const response = await fetch('/api/subscriptions/lifetime?announcement=1', {
          headers: { Authorization: `Bearer ${session.access_token}` }, cache: 'no-store',
        });
        if (!response.ok || cancelled) return;
        const result: PosterOffer = await response.json();
        if (!result.available || !['kano', 'kaduna'].includes(result.state ?? '')
          || !result.tiers?.length || !result.termsVersion || cancelled) return;
        setOffer(result);
        setOpen(true);
        sessionStorage.setItem(key, result.termsVersion);
      } catch { /* The announcement never blocks normal app use. */ }
    })();
    return () => { cancelled = true; };
  }, [user, pathname]);

  if (!offer?.available || !offer.state || !offer.tiers || !offer.instalments) return null;
  const kano = offer.state === 'kano';
  const currentTier = offer.tiers.find(tier => tier.product_limit >= (offer.productCount ?? 0));
  const closeDate = offer.closesAt ? new Date(offer.closesAt).toLocaleDateString('en-NG', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos',
  }) : null;

  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogContent className="max-w-3xl gap-0 overflow-y-auto border-[#f5b838]/40 bg-[#061b69] p-0 text-white">
      <div className="bg-[radial-gradient(circle_at_top_right,#203e9a_0%,transparent_45%)] px-5 pb-6 pt-8 sm:px-9">
        <p className="text-sm font-bold tracking-wide text-[#f8bd42]">TracKasuwa · Lifetime Founding Offer</p>
        <DialogTitle className="mt-4 max-w-xl text-left text-3xl font-extrabold leading-tight text-white sm:text-5xl">
          {kano ? <>Know who sold what, even when you&apos;re away.</> : <>Smarter shop. Pay small small.</>}
        </DialogTitle>
        <DialogDescription className="mt-3 text-left text-base font-semibold text-[#f8bd42]">
          For {kano ? 'Kano' : 'Kaduna'} merchants · Limited slots
        </DialogDescription>
        <div className="mt-5 grid gap-2 text-sm sm:grid-cols-2">
          {(kano
            ? ['Every sale tied to a cashier', 'Works offline', 'Receipts and stock records', 'Help setting up your shop']
            : ['Sell offline and sync later', 'Track stock and staff sales', 'Receipts and daily records', 'Pay in four monthly instalments'])
            .map(item => <p key={item} className="rounded-xl border border-white/20 bg-white/10 px-3 py-3">✓ {item}</p>)}
        </div>
        <div className="mt-6 overflow-x-auto rounded-xl border border-[#f5b838]/60">
          <table className="w-full min-w-[430px] text-left text-sm">
            <thead className="bg-[#f5b838] text-[#061b69]"><tr>
              <th className="p-3">Product types</th><th className="p-3">Pay once</th>
              <th className="p-3">Or split in {offer.instalments}</th>
            </tr></thead>
            <tbody>{offer.tiers.map((tier, index) => {
              const first = index === 0 ? 101 : offer.tiers![index - 1].product_limit + 1;
              const instalment = Math.floor(tier.price_kobo / offer.instalments!);
              const last = tier.price_kobo - instalment * (offer.instalments! - 1);
              return <tr key={tier.product_limit} className={`border-t border-white/20 ${currentTier?.product_limit === tier.product_limit ? 'bg-[#f5b838]/25' : 'bg-white/5'}`}>
                <td className="p-3 font-semibold">{first.toLocaleString()}–{tier.product_limit.toLocaleString()}{currentTier?.product_limit === tier.product_limit && <span className="ml-2 text-xs text-[#f8bd42]">Your tier</span>}</td>
                <td className="p-3 font-semibold text-[#f8bd42]">{money(tier.price_kobo)}</td>
                <td className="p-3">{offer.instalments} × {money(instalment)}{last !== instalment ? ` (last ${money(last)})` : ''}</td>
              </tr>;
            })}</tbody>
          </table>
        </div>
        <p className="mt-4 text-xs leading-relaxed text-white/80">
          Yearly cloud and support fee from year two: {offer.tiers.map(tier => `${tier.product_limit.toLocaleString()} products ${money(tier.care_fee_kobo)}`).join(' · ')}.
          {' '}Product and cashier limits apply. AI is not included up to 500 products; above that, monthly limits and plan entitlement apply.
          {' '}One business, non-transferable. Lifetime means the life of the product. Future custom features and modules are separate. Lifetime access starts after full payment.
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-[#f5b838] p-4 text-[#061b69]">
          <div><p className="font-bold">{closeDate ? `Offer closes ${closeDate}` : 'Limited slots'}</p>
            <p className="text-xs">Your current plan remains available while instalments are pending.</p></div>
          {user?.role === 'business_owner'
            ? <Link href="/subscriptions" onClick={() => setOpen(false)} className="rounded-lg bg-[#061b69] px-5 py-3 text-sm font-bold text-white hover:bg-[#12308a]">View offer and terms</Link>
            : <span className="text-sm font-semibold">Ask your business owner about this offer.</span>}
        </div>
      </div>
    </DialogContent>
  </Dialog>;
}
