'use client';

import React from 'react';
import { useAuthStore } from '@/store';
import { createClient } from '@/lib/supabase/client';
import { NIGERIAN_STATES } from '@/lib/ai/local-price-contract';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';

type GateState = 'checking' | 'required' | 'complete' | 'error';

function subscribeToOnlineStatus(onChange: () => void) {
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  return () => {
    window.removeEventListener('online', onChange);
    window.removeEventListener('offline', onChange);
  };
}

function getOnlineStatus() {
  return navigator.onLine;
}

function getServerOnlineStatus() {
  return true;
}

export function MerchantLocationGate({ children }: { children: React.ReactNode }) {
  const user = useAuthStore(state => state.user);
  const isOnline = React.useSyncExternalStore(subscribeToOnlineStatus, getOnlineStatus, getServerOnlineStatus);
  const [gateState, setGateState] = React.useState<GateState>('checking');
  const [gateFor, setGateFor] = React.useState<string | null>(null);
  const [selectedState, setSelectedState] = React.useState('');
  const [retry, setRetry] = React.useState(0);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState('');
  const ownerKey = user?.id && user.organization_id ? `${user.id}:${user.organization_id}` : null;

  React.useEffect(() => {
    if (user?.role !== 'business_owner' || !user.organization_id || !isOnline) return;

    let cancelled = false;
    void (async () => {
      try {
        const { data: { session } } = await createClient().auth.getSession();
        if (!session) throw new Error('Sign in again to check the business location.');
        const response = await fetch('/api/merchants/location', {
          headers: { Authorization: `Bearer ${session.access_token}` },
          cache: 'no-store',
          signal: AbortSignal.timeout(8000),
        });
        const result = await response.json() as { required?: boolean; state?: string | null; error?: string };
        if (!response.ok || typeof result.required !== 'boolean')
          throw new Error(result.error || 'Unable to check the business location.');
        if (!cancelled) {
          setSelectedState(
            typeof result.state === 'string'
              ? NIGERIAN_STATES.find(state => state.toLowerCase() === result.state?.trim().toLowerCase()) ?? ''
              : '',
          );
          setGateFor(`${user.id}:${user.organization_id}`);
          setGateState(result.required ? 'required' : 'complete');
        }
      } catch {
        if (!cancelled) {
          setError('We could not check the business location. Retry when you are online.');
          setGateFor(`${user.id}:${user.organization_id}`);
          setGateState('error');
        }
      }
    })();

    return () => { cancelled = true; };
  }, [user?.id, user?.organization_id, user?.role, isOnline, retry]);

  const saveLocation = async () => {
    if (!selectedState || !ownerKey || saving) return;
    setSaving(true);
    setError('');
    try {
      const { data: { session } } = await createClient().auth.getSession();
      if (!session) throw new Error('Sign in again to save the business location.');
      const response = await fetch('/api/merchants/location', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ state: selectedState }),
        signal: AbortSignal.timeout(8000),
      });
      const result = await response.json() as { required?: boolean; error?: string };
      if (!response.ok || result.required !== false)
        throw new Error(result.error || 'Unable to save the business location. Try again.');
      setGateFor(ownerKey);
      setGateState('complete');
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Unable to save the business location. Try again.');
    } finally {
      setSaving(false);
    }
  };

  if (user?.role !== 'business_owner' || !ownerKey || !isOnline) return <>{children}</>;

  const currentState = gateFor === ownerKey ? gateState : 'checking';

  if (currentState === 'checking') {
    return <div className="p-6 text-sm text-muted-foreground" role="status">Checking your business location…</div>;
  }

  if (currentState === 'required') {
    return <Dialog open onOpenChange={() => {}}>
      <DialogContent className="w-[calc(100vw-2rem)] max-w-md [&>button:last-child]:hidden">
        <DialogTitle>Where is your business located?</DialogTitle>
        <DialogDescription>
          Confirm or select your shop’s state or the FCT to continue. This is the business location, not your personal location.
        </DialogDescription>
        <label htmlFor="merchant-business-state" className="text-sm font-medium">Business state / FCT</label>
        <select
          id="merchant-business-state"
          value={selectedState}
          onChange={event => setSelectedState(event.target.value)}
          disabled={saving}
          className="min-h-11 w-full rounded-lg border border-input bg-background px-3 py-2"
        >
          <option value="">Choose a state or FCT</option>
          {NIGERIAN_STATES.map(state => <option key={state} value={state}>{state}</option>)}
        </select>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <Button onClick={() => void saveLocation()} disabled={!selectedState || saving}>
          {saving ? 'Saving…' : 'Save location and continue'}
        </Button>
      </DialogContent>
    </Dialog>;
  }

  return <>
    {currentState === 'error' && <div role="alert" className="flex flex-wrap items-center justify-between gap-3 border-b border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm">
      <p>{error}</p>
      <Button type="button" size="sm" variant="outline" onClick={() => setRetry(value => value + 1)}>Retry</Button>
    </div>}
    {children}
  </>;
}
