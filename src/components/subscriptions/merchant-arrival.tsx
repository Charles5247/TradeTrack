'use client';

import React from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useAuthStore } from '@/store';
import { verifySubscription, DAY, type Verification } from '@/lib/subscriptions/verification';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { LifetimeOfferPoster } from './lifetime-offer-poster';

export function subscriptionDaysLeft(state: Verification | undefined, now = Date.now()): number | null {
  if (!state?.active || state.billingCycle === 'lifetime' || !state.serverTime) return null;
  const trialEnd = state.trialEndsAt ? Date.parse(state.trialEndsAt) : NaN;
  const paidEnd = state.validUntil ? Date.parse(state.validUntil) : NaN;
  const end = Number.isFinite(paidEnd) && paidEnd > trialEnd ? paidEnd :
    Number.isFinite(trialEnd) ? trialEnd : paidEnd;
  const serverNow = Date.parse(state.serverTime) + Math.max(0, now - state.verifiedAt);
  if (!Number.isFinite(end) || !Number.isFinite(serverNow)) return null;
  const days = Math.ceil((end - serverNow) / DAY);
  return days >= 1 && days <= 7 ? days : null;
}

export function MerchantArrival() {
  const user = useAuthStore(state => state.user);
  const pathname = usePathname() ?? '';
  const isPos = pathname.startsWith('/pos');
  const [stage, setStage] = React.useState<'loading' | 'welcome' | 'reminder' | 'offer'>('loading');
  const [days, setDays] = React.useState<number | null>(null);
  const attempted = React.useRef('');

  React.useEffect(() => {
    if (!user?.organization_id) { attempted.current = ''; return; }
    if (user.status !== 'active' || user.must_change_password || isPos) return;
    if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('reference')) {
      queueMicrotask(() => setStage('offer'));
      return;
    }
    const key = `trackasuwa:arrival:${user.id}:${user.organization_id}`;
    let cancelled = false;
    const arrive = () => {
      if (document.visibilityState === 'hidden') return;
      const lastSeen = Number(window.localStorage.getItem(key) || 0);
      if (attempted.current === key && Date.now() - lastSeen < 30 * 60_000) return;
      if (Date.now() - lastSeen < 30 * 60_000) return;
      attempted.current = key;
      window.localStorage.setItem(key, String(Date.now()));
      void verifySubscription(user.organization_id!).then(result => {
        if (!cancelled) { setDays(subscriptionDaysLeft(result)); setStage('welcome'); }
      }).catch(() => { if (!cancelled) setStage('welcome'); });
    };
    const recordHidden = () => {
      if (document.visibilityState === 'hidden' && attempted.current === key)
        window.localStorage.setItem(key, String(Date.now()));
    };
    arrive();
    document.addEventListener('visibilitychange', recordHidden);
    document.addEventListener('visibilitychange', arrive);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', recordHidden);
      document.removeEventListener('visibilitychange', arrive);
    };
  }, [user?.id, user?.organization_id, user?.status, user?.must_change_password, isPos]);

  React.useEffect(() => {
    if (!user?.organization_id || document.visibilityState === 'hidden') return;
    const key = `trackasuwa:arrival:${user.id}:${user.organization_id}`;
    if (attempted.current === key) window.localStorage.setItem(key, String(Date.now()));
  }, [pathname, user?.id, user?.organization_id]);

  const next = () => setStage(current => current === 'welcome' && days !== null ? 'reminder' : 'offer');
  return <>
    <Dialog open={stage === 'welcome' || stage === 'reminder'} onOpenChange={open => { if (!open) next(); }}>
      <DialogContent className="border-primary/30 bg-card text-card-foreground">
        {stage === 'welcome' ? <>
          <DialogTitle>Welcome back to TracKasuwa!</DialogTitle>
          <DialogDescription>Good to have you in the shop. Your sales and stock tools are ready.</DialogDescription>
          <Button onClick={next}>Continue</Button>
        </> : <>
          <DialogTitle>{days} {days === 1 ? 'day' : 'days'} left on your subscription</DialogTitle>
          <DialogDescription>Your access period is ending soon. Renew early to keep your business running smoothly.</DialogDescription>
          <div className="flex gap-2"><Button asChild><Link href="/subscriptions" onClick={next}>View subscription</Link></Button>
            <Button variant="outline" onClick={next}>Later</Button></div>
        </>}
      </DialogContent>
    </Dialog>
    {stage === 'offer' && <LifetimeOfferPoster />}
  </>;
}
