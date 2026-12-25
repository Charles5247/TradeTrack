'use client';

import React from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { useAuthStore } from '@/store';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { ResponsiveTableScope } from '@/components/ui/responsive-table-scope';

interface PosterTier {
  product_limit: number;
  cashier_limit: number;
  price_kobo: number;
  care_fee_kobo: number;
  ai_monthly_cap: number | null;
}
interface PosterOffer {
  available: boolean;
  kind?: 'private';
  monthlyKobo?: number;
  splitInitialKobo?: number;
  splitMonthlyKobo?: number;
  splitProductLimit?: number;
  fullInitialKobo?: number;
  fullInstalments?: number;
  fullProductLimit?: number;
  fullYearlyCareKobo?: number;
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
  const [retry, setRetry] = React.useState(0);
  const attempted = React.useRef('');

  React.useEffect(() => {
    const retryWhenOnline = () => setRetry(value => value + 1);
    window.addEventListener('online', retryWhenOnline);
    return () => window.removeEventListener('online', retryWhenOnline);
  }, []);

  React.useEffect(() => {
    if (!user || user.status !== 'active' || user.must_change_password
      || !['business_owner', 'admin', 'cashier'].includes(user.role)
      || !user.organization_id || !navigator.onLine || pathname.startsWith('/pos')) return;
    const key = `lifetime-offer-poster:${user.id}:${user.organization_id}`;
    if (attempted.current === key) return;
    attempted.current = key;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const retryTemporaryFailure = () => {
      if (cancelled) return;
      attempted.current = '';
      if (retry < 2) timer = setTimeout(() => setRetry(value => value + 1), 15000);
    };
    void (async () => {
      try {
        const { data: { session } } = await createClient().auth.getSession();
        if (cancelled) return;
        if (!session) return retryTemporaryFailure();
        const response = await fetch('/api/subscriptions/lifetime?announcement=1', {
          headers: { Authorization: `Bearer ${session.access_token}` }, cache: 'no-store',
        });
        if (cancelled) return;
        if (!response.ok) return retryTemporaryFailure();
        const result: PosterOffer = await response.json();
        const validPrivate = result.kind === 'private'
          && [result.monthlyKobo, result.splitInitialKobo, result.splitMonthlyKobo,
            result.splitProductLimit, result.fullInitialKobo, result.fullInstalments,
            result.fullProductLimit, result.fullYearlyCareKobo].every(value => Number.isSafeInteger(value) && value! > 0);
        const validPublic = ['kano', 'kaduna'].includes(result.state ?? '')
          && Boolean(result.tiers?.length && result.termsVersion);
        if (!result.available || !(validPrivate || validPublic) || cancelled) return;
        setOffer(result);
        setOpen(true);
      } catch { retryTemporaryFailure(); }
    })();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [user, pathname, retry]);

  if (offer?.available && offer.kind === 'private') {
    const closeDate = offer.closesAt ? new Date(new Date(offer.closesAt).getTime() - 1).toLocaleDateString('en-NG', {
      day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos',
    }) : '';
    return <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[90dvh] w-[calc(100vw-1rem)] max-w-3xl gap-0 overflow-y-auto border-[#f5b838]/40 bg-[#faf8f2] p-0 text-[#061b69]">
        <div className="bg-[#061b69] px-5 py-7 text-white sm:px-9">
          <p className="text-sm font-bold text-[#f8bd42]">TracKasuwa · Founding Merchant Offer</p>
          <DialogTitle className="mt-4 text-left text-3xl font-bold sm:text-5xl">Your Founding Merchant Offer</DialogTitle>
          <DialogDescription className="mt-2 text-left text-base text-[#f8bd42]">Choose what works for your business</DialogDescription>
          <p className="mt-3 text-xs">Valid until {closeDate}</p>
        </div>
        <div className="space-y-3 p-5 sm:p-8">
          <section className="rounded-xl border border-[#dbc992] bg-white p-4">
            <p className="text-xs font-bold uppercase tracking-wide">Option 1</p>
            <div className="flex flex-wrap items-baseline justify-between gap-2"><h3 className="text-xl font-bold">Stay Monthly</h3>
              <p className="text-xl font-bold">{money(offer.monthlyKobo!)} <span className="text-sm font-normal">per month</span></p></div>
            <p className="mt-2 text-sm">Your custom build and support continue as they are.</p>
          </section>
          <section className="rounded-xl border border-[#f5b838] bg-[#061b69] p-4 text-white">
            <p className="text-xs font-bold uppercase tracking-wide text-[#f8bd42]">Option 2 · Recommended</p>
            <div className="flex flex-wrap items-baseline justify-between gap-2"><h3 className="text-xl font-bold">Split Plan</h3>
              <p className="text-xl font-bold text-[#f8bd42]">{money(offer.splitInitialKobo!)} once <span className="text-sm font-normal text-white">+ {money(offer.splitMonthlyKobo!)} per month</span></p></div>
            <p className="mt-2 text-sm">Lifetime access to the Starter platform (up to {offer.splitProductLimit} products). Monthly fee covers custom features, cloud and support.</p>
          </section>
          <section className="rounded-xl border border-[#dbc992] bg-white p-4">
            <p className="text-xs font-bold uppercase tracking-wide">Option 3</p>
            <div className="flex flex-wrap items-baseline justify-between gap-2"><h3 className="text-xl font-bold">Full Lifetime</h3>
              <p className="text-xl font-bold">{money(offer.fullInitialKobo!)} <span className="text-sm font-normal">in {offer.fullInstalments} parts of {money(Math.floor(offer.fullInitialKobo! / offer.fullInstalments!))}</span></p></div>
            <p className="mt-2 text-sm">Standard platform and your existing custom features, including fixes. {money(offer.fullYearlyCareKobo!)} yearly cloud and support from year two.</p>
          </section>
          <p className="text-xs leading-relaxed">One business, non-transferable. Lifetime means the life of the product. New custom features and future modules are billed separately. AI use has a monthly limit. Lifetime access starts after full payment.</p>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-[#f5b838] p-4">
            <p className="font-semibold">Discuss your private offer with Trackasuwa</p>
            <a href="mailto:support@trackasuwa.com?subject=Founding%20Merchant%20Offer" className="rounded-lg bg-[#061b69] px-4 py-2 text-sm font-bold text-white">Contact support</a>
          </div>
        </div>
      </DialogContent>
    </Dialog>;
  }
  if (!offer?.available || !offer.state || !offer.tiers || !offer.instalments) return null;
  const kano = offer.state === 'kano';
  const currentTier = offer.tiers.find(tier => tier.product_limit >= (offer.productCount ?? 0));
  const closeDate = offer.closesAt ? new Date(new Date(offer.closesAt).getTime() - 1).toLocaleDateString('en-NG', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos',
  }) : null;

  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogContent className="max-h-[90dvh] w-[calc(100vw-1rem)] max-w-3xl gap-0 overflow-y-auto border-[#f5b838]/40 bg-[#061b69] p-0 text-white">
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
        <ResponsiveTableScope>
        <div className="tt-responsive-table mt-6 w-full min-w-0 overflow-x-hidden rounded-xl border border-[#f5b838]/60 sm:overflow-x-auto">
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
                <td className="p-3 font-semibold">{first.toLocaleString()}–{tier.product_limit.toLocaleString()}{currentTier?.product_limit === tier.product_limit && <span className="ml-2 text-xs text-[#f8bd42]">Smallest fit today</span>}</td>
                <td className="p-3 font-semibold text-[#f8bd42]">{money(tier.price_kobo)}</td>
                <td className="p-3">{offer.instalments} × {money(instalment)}{last !== instalment ? ` (last ${money(last)})` : ''}</td>
              </tr>;
            })}</tbody>
          </table>
        </div>
        </ResponsiveTableScope>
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
