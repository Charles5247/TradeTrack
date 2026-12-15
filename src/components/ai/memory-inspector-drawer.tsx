'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { BookMarked, Plus, Trash2 } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Badge } from '@/components/ui/badge';
import { useCopy } from '@/i18n/text';
import type { MerchantMemoryEntry } from '@/lib/ai/harness/types';

export interface MemoryInspectorDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scope: { ownerId: string; organizationId: string };
  isOnline: boolean;
  refreshSignal?: number;
}

const MEMORY_CATEGORIES: Array<{
  value: MerchantMemoryEntry['category'];
  label: string;
}> = [
  { value: 'warehouse_default', label: 'Default warehouse' },
  { value: 'product_alias', label: 'Product nickname' },
  { value: 'language_pref', label: 'Preferred language' },
  { value: 'analytics_pref', label: 'Report preference' },
  { value: 'workflow_note', label: 'Shop rule or note' },
];

const CATEGORY_LABELS: Record<MerchantMemoryEntry['category'], string> = {
  warehouse_default: 'Default warehouse',
  product_alias: 'Product nickname',
  language_pref: 'Preferred language',
  analytics_pref: 'Report preference',
  workflow_note: 'Shop rule or note',
};

export function MemoryInspectorDrawer({
  open,
  onOpenChange,
  scope,
  isOnline,
  refreshSignal = 0,
}: MemoryInspectorDrawerProps) {
  const copy = useCopy();
  const [memories, setMemories] = useState<MerchantMemoryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [category, setCategory] = useState<MerchantMemoryEntry['category']>('workflow_note');
  const [memoryKey, setMemoryKey] = useState('');
  const [memoryValue, setMemoryValue] = useState('');
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const fetchMemories = useCallback(async (signal?: AbortSignal) => {
    if (!isOnline) return;
    setLoading(true);
    setError('');
    try {
      const response = await fetch('/api/ai/memory', {
        cache: 'no-store',
        signal,
        headers: {
          'X-Track-Expected-Owner': scope.ownerId,
          'X-Track-Expected-Organization': scope.organizationId,
        },
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Could not load saved assistant memory.');
      }
      if (mounted.current) {
        setMemories(Array.isArray(data.memories) ? data.memories : []);
      }
    } catch (cause) {
      if (mounted.current && !(cause instanceof DOMException && cause.name === 'AbortError')) {
        setError(cause instanceof Error ? cause.message : 'Could not load saved assistant memory.');
      }
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [isOnline, scope.organizationId, scope.ownerId]);

  useEffect(() => {
    if (!open || !isOnline) return;
    const controller = new AbortController();
    queueMicrotask(() => {
      if (!controller.signal.aborted) {
        void fetchMemories(controller.signal);
      }
    });
    return () => controller.abort();
  }, [fetchMemories, open, isOnline, refreshSignal]);

  const handleAdd = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!isOnline || saving || !memoryKey.trim() || !memoryValue.trim()) return;
    setSaving(true);
    setError('');
    try {
      const response = await fetch('/api/ai/memory', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Track-Expected-Owner': scope.ownerId,
          'X-Track-Expected-Organization': scope.organizationId,
        },
        body: JSON.stringify({
          category,
          memoryKey: memoryKey.trim(),
          memoryValue: memoryValue.trim(),
        }),
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Could not save this preference.');
      }
      if (mounted.current && data.memory) {
        setMemories(prev => {
          const filtered = prev.filter(item => item.id !== data.memory.id);
          return [data.memory as MerchantMemoryEntry, ...filtered];
        });
        setMemoryKey('');
        setMemoryValue('');
      }
    } catch (cause) {
      if (mounted.current) {
        setError(cause instanceof Error ? cause.message : 'Could not save this preference.');
      }
    } finally {
      if (mounted.current) setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    if (!isOnline || deletingId) return;
    setDeletingId(id);
    setError('');
    try {
      const response = await fetch(`/api/ai/memory?id=${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: {
          'X-Track-Expected-Owner': scope.ownerId,
          'X-Track-Expected-Organization': scope.organizationId,
        },
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Could not remove this preference.');
      }
      if (mounted.current) {
        setMemories(prev => prev.filter(item => item.id !== id));
      }
    } catch (cause) {
      if (mounted.current) {
        setError(cause instanceof Error ? cause.message : 'Could not remove this preference.');
      }
    } finally {
      if (mounted.current) setDeletingId(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl" aria-label={copy('Saved shop memory')}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <BookMarked className="size-5 text-[var(--c-primary)]" aria-hidden="true" />
            <span>{copy('Saved shop memory')}</span>
          </DialogTitle>
          <DialogDescription>
            {copy('Preferences saved here guide the assistant across chats. No customer phone numbers, card numbers, or secrets are stored.')}
          </DialogDescription>
        </DialogHeader>

        {!isOnline && (
          <p role="status" className="rounded-lg border border-[color-mix(in_oklch,var(--c-warn),transparent_65%)] bg-[color-mix(in_oklch,var(--c-warn),var(--c-surface)_88%)] px-3 py-2 text-sm text-[var(--c-warn-ink)]">
            {copy('Reconnect to view or edit saved shop preferences.')}
          </p>
        )}

        {error && (
          <p role="alert" className="rounded-lg border border-[color-mix(in_oklch,var(--c-danger),transparent_70%)] bg-[color-mix(in_oklch,var(--c-danger),transparent_92%)] px-3 py-2 text-sm text-[var(--c-danger-ink)]">
            {error}
          </p>
        )}

        <form onSubmit={event => void handleAdd(event)} className="space-y-3 rounded-xl border border-border bg-[var(--c-surfaceAlt)] p-3.5">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1 text-sm font-medium text-foreground">
              <span>{copy('Type')}</span>
              <NativeSelect
                value={category}
                disabled={!isOnline || saving}
                onChange={event => setCategory(event.target.value as MerchantMemoryEntry['category'])}
                className="min-h-11 text-base md:text-sm"
              >
                {MEMORY_CATEGORIES.map(option => (
                  <option key={option.value} value={option.value}>
                    {copy(option.label)}
                  </option>
                ))}
              </NativeSelect>
            </label>

            <label className="grid gap-1 text-sm font-medium text-foreground">
              <span>{copy('Name or shortcut')}</span>
              <Input
                value={memoryKey}
                maxLength={120}
                disabled={!isOnline || saving}
                onChange={event => setMemoryKey(event.target.value)}
                placeholder={copy('e.g. Main shop or Indomie')}
                className="min-h-11 text-base md:text-sm"
              />
            </label>
          </div>

          <label className="grid gap-1 text-sm font-medium text-foreground">
            <span>{copy('Instruction or detail')}</span>
            <Input
              value={memoryValue}
              maxLength={500}
              disabled={!isOnline || saving}
              onChange={event => setMemoryValue(event.target.value)}
              placeholder={copy('e.g. Always receive drinks into Main Store')}
              className="min-h-11 text-base md:text-sm"
            />
          </label>

          <div className="flex items-center justify-between gap-2">
            <span className="tt-tabular text-xs text-muted-foreground">
              {memories.length} / 50 {copy('saved')}
            </span>
            <Button
              type="submit"
              disabled={!isOnline || saving || !memoryKey.trim() || !memoryValue.trim()}
              className="min-h-11"
            >
              <Plus className="size-4" aria-hidden="true" />
              <span>{copy(saving ? 'Saving...' : 'Add preference')}</span>
            </Button>
          </div>
        </form>

        <div className="max-h-[42dvh] space-y-2 overflow-y-auto pr-1">
          {loading ? (
            <p role="status" className="py-6 text-center text-sm text-muted-foreground">
              {copy('Loading saved preferences...')}
            </p>
          ) : memories.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border py-6 text-center text-sm text-muted-foreground">
              {copy('No shop preferences saved yet.')}
            </p>
          ) : (
            memories.map(entry => (
              <article
                key={entry.id}
                className="flex items-start justify-between gap-3 rounded-xl border border-border bg-card p-3"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="secondary">{copy(CATEGORY_LABELS[entry.category])}</Badge>
                    <span className="text-xs text-muted-foreground">
                      {copy(entry.source === 'user_explicit' ? 'Added by you' : 'Confirmed in chat')}
                    </span>
                  </div>
                  <p className="text-sm font-semibold text-foreground">{entry.memoryKey}</p>
                  <p className="text-sm text-muted-foreground">{entry.memoryValue}</p>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  disabled={!isOnline || deletingId === entry.id}
                  aria-label={`${copy('Remove preference')}: ${entry.memoryKey}`}
                  onClick={() => void handleDelete(entry.id)}
                  className="min-h-11 min-w-11 shrink-0 text-muted-foreground hover:text-[var(--c-danger-ink)]"
                >
                  <Trash2 className="size-4" aria-hidden="true" />
                </Button>
              </article>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
