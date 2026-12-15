'use client';

import { useSyncExternalStore } from 'react';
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

  return (
    <AccessGuard allow={['business_owner']}>
      {user?.role === 'business_owner' && user.status === 'active' && user.organization_id && (
        <AssistantWorkspace
          key={`${user.organization_id}:${user.id}`}
          scope={{ ownerId: user.id, organizationId: user.organization_id }}
          initialConversationId={initialConversationId}
        />
      )}
    </AccessGuard>
  );
}
