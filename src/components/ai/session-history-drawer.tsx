'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Archive, ArchiveRestore, Check, History, MessageSquarePlus, Pencil, Trash2, X } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { useCopy } from '@/i18n/text';
import type { CanvasViewState, ConversationSummary } from '@/lib/ai/harness/types';

export interface SessionHistoryDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scope: { ownerId: string; organizationId: string };
  isOnline: boolean;
  activeConversationId: string | null;
  onSelectConversation: (conversationId: string) => void;
  onNewConversation: () => void;
  onConversationDeleted?: (conversationId: string) => void;
  onConversationRenamed?: (conversationId: string, nextTitle: string) => void;
}

const CANVAS_LABELS: Record<CanvasViewState['type'], string> = {
  empty: 'Chat',
  stock_review: 'Stock review',
  inventory_update: 'Inventory update',
  analytics: 'Analytics',
  invoice_compare: 'Invoice check',
};

export function SessionHistoryDrawer({
  open,
  onOpenChange,
  scope,
  isOnline,
  activeConversationId,
  onSelectConversation,
  onNewConversation,
  onConversationDeleted,
  onConversationRenamed,
}: SessionHistoryDrawerProps) {
  const copy = useCopy();
  const [showArchived, setShowArchived] = useState(false);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const loadConversations = useCallback(async (signal?: AbortSignal) => {
    if (!isOnline) return;
    setLoading(true);
    setError('');
    try {
      const response = await fetch(
        `/api/ai/conversations?archived=${showArchived ? 'true' : 'false'}&limit=30`,
        {
          cache: 'no-store',
          signal,
          headers: {
            'X-Track-Expected-Owner': scope.ownerId,
            'X-Track-Expected-Organization': scope.organizationId,
          },
        },
      );
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Could not load conversation history.');
      }
      if (mounted.current) {
        setConversations(Array.isArray(data.conversations) ? data.conversations : []);
      }
    } catch (cause) {
      if (mounted.current && !(cause instanceof DOMException && cause.name === 'AbortError')) {
        setError(cause instanceof Error ? cause.message : 'Could not load conversation history.');
      }
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [isOnline, scope.organizationId, scope.ownerId, showArchived]);

  useEffect(() => {
    if (!open || !isOnline) return;
    const controller = new AbortController();
    queueMicrotask(() => {
      if (!controller.signal.aborted) {
        void loadConversations(controller.signal);
      }
    });
    return () => controller.abort();
  }, [loadConversations, open, isOnline]);

  const handleRename = async (id: string) => {
    const trimmed = editTitle.trim();
    if (!isOnline || !trimmed || busyId) return;
    setBusyId(id);
    setError('');
    try {
      const response = await fetch(`/api/ai/conversations/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Track-Expected-Owner': scope.ownerId,
          'X-Track-Expected-Organization': scope.organizationId,
        },
        body: JSON.stringify({ title: trimmed }),
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Could not rename conversation.');
      }
      if (mounted.current && data.conversation) {
        setConversations(prev =>
          prev.map(item => (item.id === id ? (data.conversation as ConversationSummary) : item)),
        );
        setEditingId(null);
        setEditTitle('');
        onConversationRenamed?.(id, trimmed);
      }
    } catch (cause) {
      if (mounted.current) {
        setError(cause instanceof Error ? cause.message : 'Could not rename conversation.');
      }
    } finally {
      if (mounted.current) setBusyId(null);
    }
  };

  const handleToggleArchive = async (conv: ConversationSummary) => {
    if (!isOnline || busyId) return;
    const nextArchived = !conv.archivedAt;
    setBusyId(conv.id);
    setError('');
    try {
      const response = await fetch(`/api/ai/conversations/${encodeURIComponent(conv.id)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Track-Expected-Owner': scope.ownerId,
          'X-Track-Expected-Organization': scope.organizationId,
        },
        body: JSON.stringify({ archived: nextArchived }),
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Could not update conversation.');
      }
      if (mounted.current) {
        setConversations(prev => prev.filter(item => item.id !== conv.id));
      }
    } catch (cause) {
      if (mounted.current) {
        setError(cause instanceof Error ? cause.message : 'Could not update conversation.');
      }
    } finally {
      if (mounted.current) setBusyId(null);
    }
  };

  const handleDelete = async (id: string) => {
    if (!isOnline || busyId) return;
    setBusyId(id);
    setError('');
    try {
      const response = await fetch(`/api/ai/conversations/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: {
          'X-Track-Expected-Owner': scope.ownerId,
          'X-Track-Expected-Organization': scope.organizationId,
        },
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Could not delete conversation.');
      }
      if (mounted.current) {
        setConversations(prev => prev.filter(item => item.id !== id));
        setConfirmDeleteId(null);
        onConversationDeleted?.(id);
      }
    } catch (cause) {
      if (mounted.current) {
        setError(cause instanceof Error ? cause.message : 'Could not delete conversation.');
      }
    } finally {
      if (mounted.current) setBusyId(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl" aria-label={copy('Conversation history')}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <History className="size-5 text-[var(--c-primary)]" aria-hidden="true" />
            <span>{copy('Conversation history')}</span>
          </DialogTitle>
          <DialogDescription>
            {copy('Reopen, rename, archive, or delete past assistant sessions.')}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div role="group" aria-label={copy('Conversation filter')} className="inline-flex gap-1 rounded-full border border-border bg-[var(--c-surfaceAlt)] p-1">
            <button
              type="button"
              aria-pressed={!showArchived}
              onClick={() => setShowArchived(false)}
              className={`min-h-11 rounded-full px-4 text-sm font-medium transition-colors ${
                !showArchived ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {copy('Active')}
            </button>
            <button
              type="button"
              aria-pressed={showArchived}
              onClick={() => setShowArchived(true)}
              className={`min-h-11 rounded-full px-4 text-sm font-medium transition-colors ${
                showArchived ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {copy('Archived')}
            </button>
          </div>

          <Button
            type="button"
            variant="outline"
            onClick={() => {
              onNewConversation();
              onOpenChange(false);
            }}
            className="min-h-11"
          >
            <MessageSquarePlus className="size-4" aria-hidden="true" />
            <span>{copy('New chat')}</span>
          </Button>
        </div>

        {!isOnline && (
          <p role="status" className="rounded-lg border border-[color-mix(in_oklch,var(--c-warn),transparent_65%)] bg-[color-mix(in_oklch,var(--c-warn),var(--c-surface)_88%)] px-3 py-2 text-sm text-[var(--c-warn-ink)]">
            {copy('Reconnect to browse or manage saved conversations.')}
          </p>
        )}

        {error && (
          <p role="alert" className="rounded-lg border border-[color-mix(in_oklch,var(--c-danger),transparent_70%)] bg-[color-mix(in_oklch,var(--c-danger),transparent_92%)] px-3 py-2 text-sm text-[var(--c-danger-ink)]">
            {error}
          </p>
        )}

        <div className="max-h-[48dvh] space-y-2 overflow-y-auto pr-1">
          {loading ? (
            <p role="status" className="py-6 text-center text-sm text-muted-foreground">
              {copy('Loading saved conversations...')}
            </p>
          ) : conversations.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border py-8 text-center text-sm text-muted-foreground">
              {copy(showArchived ? 'No archived conversations.' : 'No saved conversations yet.')}
            </p>
          ) : (
            conversations.map(conv => {
              const isCurrent = conv.id === activeConversationId;
              const isEditing = editingId === conv.id;
              const isConfirmDelete = confirmDeleteId === conv.id;
              return (
                <article
                  key={conv.id}
                  className={`rounded-xl border p-3 ${
                    isCurrent
                      ? 'border-[var(--c-primary)] bg-[color-mix(in_oklch,var(--c-primary)_6%,var(--c-surface))]'
                      : 'border-border bg-card'
                  }`}
                >
                  {isEditing ? (
                    <form
                      onSubmit={event => {
                        event.preventDefault();
                        void handleRename(conv.id);
                      }}
                      className="flex flex-wrap items-center gap-2"
                    >
                      <Input
                        value={editTitle}
                        maxLength={160}
                        disabled={busyId === conv.id}
                        aria-label={copy('Conversation title')}
                        onChange={event => setEditTitle(event.target.value)}
                        className="min-h-11 flex-1 text-base md:text-sm"
                      />
                      <Button
                        type="submit"
                        size="icon"
                        disabled={busyId === conv.id || !editTitle.trim()}
                        aria-label={copy('Save title')}
                        className="min-h-11 min-w-11"
                      >
                        <Check className="size-4" aria-hidden="true" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        onClick={() => {
                          setEditingId(null);
                          setEditTitle('');
                        }}
                        aria-label={copy('Cancel rename')}
                        className="min-h-11 min-w-11"
                      >
                        <X className="size-4" aria-hidden="true" />
                      </Button>
                    </form>
                  ) : (
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <button
                        type="button"
                        disabled={!isOnline}
                        onClick={() => {
                          onSelectConversation(conv.id);
                          onOpenChange(false);
                        }}
                        className="min-h-11 min-w-0 flex-1 text-start"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-sm font-semibold text-foreground">{conv.title}</span>
                          {isCurrent && <Badge variant="info">{copy('Open')}</Badge>}
                          <Badge variant="secondary">
                            {copy(CANVAS_LABELS[conv.activeCanvas?.type ?? 'empty'])}
                          </Badge>
                        </div>
                        <p className="mt-1 tt-tabular text-xs text-muted-foreground">
                          {new Date(conv.lastMessageAt).toLocaleString()}
                        </p>
                      </button>

                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          disabled={!isOnline || busyId === conv.id}
                          aria-label={`${copy('Rename')}: ${conv.title}`}
                          onClick={() => {
                            setEditingId(conv.id);
                            setEditTitle(conv.title);
                            setConfirmDeleteId(null);
                          }}
                          className="min-h-11 min-w-11"
                        >
                          <Pencil className="size-4" aria-hidden="true" />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          disabled={!isOnline || busyId === conv.id}
                          aria-label={`${copy(conv.archivedAt ? 'Restore' : 'Archive')}: ${conv.title}`}
                          onClick={() => void handleToggleArchive(conv)}
                          className="min-h-11 min-w-11"
                        >
                          {conv.archivedAt ? (
                            <ArchiveRestore className="size-4" aria-hidden="true" />
                          ) : (
                            <Archive className="size-4" aria-hidden="true" />
                          )}
                        </Button>
                        {isConfirmDelete ? (
                          <div className="flex items-center gap-1">
                            <Button
                              type="button"
                              variant="destructive"
                              disabled={!isOnline || busyId === conv.id}
                              onClick={() => void handleDelete(conv.id)}
                              className="min-h-11 px-3 text-xs"
                            >
                              {copy('Confirm')}
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              onClick={() => setConfirmDeleteId(null)}
                              className="min-h-11 px-2 text-xs"
                            >
                              {copy('Cancel')}
                            </Button>
                          </div>
                        ) : (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            disabled={!isOnline || busyId === conv.id}
                            aria-label={`${copy('Delete')}: ${conv.title}`}
                            onClick={() => {
                              setConfirmDeleteId(conv.id);
                              setEditingId(null);
                            }}
                            className="min-h-11 min-w-11 text-muted-foreground hover:text-[var(--c-danger-ink)]"
                          >
                            <Trash2 className="size-4" aria-hidden="true" />
                          </Button>
                        )}
                      </div>
                    </div>
                  )}
                </article>
              );
            })
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
