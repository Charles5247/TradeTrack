'use client';
import { TranslatedText } from '@/i18n/text';


import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { syncEngine } from '@/lib/offline/sync-engine';
import { useSyncStore } from '@/store';
import type { SyncStatus } from '@/types';
import { OfflineNavigation } from './offline-navigation';
import { VerificationBanner } from '@/components/subscriptions/verification-banner';

function mapEngineStatus(status: string): SyncStatus {
  switch (status) {
    case 'syncing':
      return 'syncing';
    case 'error':
      return 'failed';
    case 'offline':
      return 'pending';
    case 'idle':
    default:
      return 'synced';
  }
}

export function SyncProvider({ children }: { children: React.ReactNode }) {
  const [authError, setAuthError] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [storageError, setStorageError] = useState<string | null>(null);
  const { setSyncStatus, setLastSync, setPendingCount } = useSyncStore();

  useEffect(() => {
    if (!syncEngine) return;
    // Capture a non-null local reference so TS retains the narrowing
    // inside nested closures (module-level `syncEngine` binding is
    // otherwise widened back to `SyncEngine | null` in those scopes).
    const engine = syncEngine;
    let disposed = false;
    const reportedErrors = new Set<string>();

    engine.startAutoSync(30000);
    engine.sync();

    const unsubscribe = engine.subscribe((state) => {
      setAuthError(state.error?.includes('sign in again') ? state.error : null);
      setSyncError(state.status === 'error' && !state.error?.includes('sign in again') ? state.error : null);
      setSyncStatus(mapEngineStatus(state.status));
      if (state.lastSync) setLastSync(state.lastSync);
      setPendingCount(state.pendingCount);
      if (state.status === 'error' && state.error && !state.error.includes('sign in again') && navigator.onLine) {
        const detail = state.error.slice(0, 2000);
        const dedupeKey = `sync:${detail.slice(0, 140)}`;
        if (!reportedErrors.has(dedupeKey)) {
          reportedErrors.add(dedupeKey);
          fetch('/api/support/cases', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ source: 'sync', title: 'Offline data upload failed', detail, dedupeKey }) })
            .then(response => { if (!response.ok) reportedErrors.delete(dedupeKey); })
            .catch(() => reportedErrors.delete(dedupeKey));
        }
      }
    });

    const refreshPending = async () => {
      try {
        const count = await engine.getPendingCount();
        if (!disposed) {
          setPendingCount(count);
          setStorageError(null);
        }
      } catch {
        if (!disposed) {
          setSyncStatus('failed');
          setStorageError('Offline storage is temporarily unavailable. Pending changes could not be checked; retrying automatically.');
        }
      }
    };
    refreshPending();
    const interval = setInterval(refreshPending, 15000);

    return () => {
      disposed = true;
      unsubscribe();
      engine.stopAutoSync();
      clearInterval(interval);
    };
  }, [setSyncStatus, setLastSync, setPendingCount]);

  const missingProductPhoto = syncError?.includes('Offline product photo is missing from this device');
  return <><OfflineNavigation /><VerificationBanner />{storageError && <div role="alert" className="break-words bg-[color-mix(in_oklch,var(--c-warn),transparent_90%)] p-3 text-[var(--c-warn)]">{storageError}</div>}{authError && <div role="alert" className="break-words bg-[color-mix(in_oklch,var(--c-warn),transparent_90%)] p-3 text-[var(--c-warn)]">{authError} <a href="/login" className="underline"><TranslatedText text={"Sign in"} /></a></div>}{syncError && <div role="alert" className="break-words bg-[color-mix(in_oklch,var(--c-warn),transparent_90%)] p-3 text-[var(--c-warn)]"><p>{syncError}</p>{missingProductPhoto && <Link href="/products" className="mt-2 inline-block font-medium underline underline-offset-2">Open Products to replace the photo</Link>}</div>}{children}</>;
}
