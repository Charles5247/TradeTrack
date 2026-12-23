'use client';

import { useMemo, useSyncExternalStore } from 'react';
import { AccessGuard } from '@/components/shared/access-guard';
import { AssistantWorkspace } from '@/components/ai/assistant-workspace';
import { useAuthStore } from '@/store';

const subscribeNoop = () => () => {};

function getInitialConversationId(): string | null {
  if (typeof window === 'undefined') return null;
  return new URLSearchParams(window.location.search).get('conversationId');
}

export default function AssistantPage() {
  const user = useAuthStore(state => state.user);
  const initialConversationId = useSyncExternalStore(
    subscribeNoop,
    getInitialConversationId,
    () => null,
  );
  const ownerId = user?.id ?? null;
  const organizationId = user?.organization_id ?? null;
  const scope = useMemo(
    () => (ownerId && organizationId ? { ownerId, organizationId } : null),
    [ownerId, organizationId],
  );

  return (
    <AccessGuard allow={['business_owner']}>
      {user?.role === 'business_owner' && user.status === 'active' && scope && (
        <AssistantWorkspace
          key={`${scope.organizationId}:${scope.ownerId}`}
          scope={scope}
          initialConversationId={initialConversationId}
        />
      )}
    </AccessGuard>
  );
}
