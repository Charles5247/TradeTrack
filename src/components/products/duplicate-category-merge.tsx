'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { toast } from 'sonner';
import { isOffline } from '@/lib/utils/network';

type Category = { id: string; name: string; merged_into?: string | null };

export function activeCategories<T extends Category>(categories: T[]): T[] {
  return categories.filter(category => !category.merged_into);
}

export function duplicateCategoryGroups(categories: Category[]): Category[][] {
  const groups = new Map<string, Category[]>();
  for (const category of activeCategories(categories)) {
    const key = category.name.trim().replace(/\s+/gu, ' ').toLocaleLowerCase();
    groups.set(key, [...(groups.get(key) || []), category]);
  }
  return [...groups.values()].filter(group => group.length > 1);
}

export function DuplicateCategoryMerge({ categories, onMerged }: { categories: Category[]; onMerged: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const groups = duplicateCategoryGroups(categories);
  if (!groups.length) return null;
  return <section aria-label="Duplicate categories" className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
    <p className="font-medium">Duplicate categories found</p>
    <p className="mt-1 text-muted-foreground">Merge matching names to keep one category. Products and old offline references will point to it. Connect to merge.</p>
    <div className="mt-2 flex flex-wrap gap-2">{groups.map(group => {
      const [target, ...sources] = group;
      return <Button key={target.id} type="button" size="sm" variant="outline" disabled={busy || isOffline()}
        onClick={async () => {
          if (!window.confirm(`Merge ${sources.length} duplicate ${target.name} categories into one? Products will move to the surviving category.`)) return;
          setBusy(true);
          try {
            let moved = 0;
            for (const source of sources) {
              const response = await fetch('/api/categories/merge', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sourceId: source.id, targetId: target.id }),
              });
              const result = await response.json() as { movedProducts?: number; error?: string };
              if (!response.ok) throw new Error(result.error || 'Could not merge categories');
              moved += result.movedProducts || 0;
            }
            toast.success(`Merged ${target.name}. ${moved} products moved.`);
            await onMerged();
          } catch (error) {
            toast.error(error instanceof Error ? error.message : 'Could not merge categories');
            await onMerged();
          } finally { setBusy(false); }
        }}>Merge {group.length} &quot;{target.name}&quot; categories</Button>;
    })}</div>
  </section>;
}
