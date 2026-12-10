import { beforeEach, describe, expect, it } from 'vitest';
import { useCartStore } from './index';

beforeEach(() => {
  useCartStore.getState().clearCart();
  useCartStore.setState({ owner_scope: undefined });
});

describe('active POS cart owner scope', () => {
  it('does not carry a cart or checkout identity to another user or organization', () => {
    useCartStore.getState().bindOwner('org-a:user-a');
    useCartStore.getState().ensureCheckoutId();
    const originalId = useCartStore.getState().checkout_id;
    expect(originalId).toBeTruthy();
    useCartStore.getState().bindOwner('org-a:user-a');
    expect(useCartStore.getState().checkout_id).toBe(originalId);
    useCartStore.getState().bindOwner('org-a:user-b');
    expect(useCartStore.getState().checkout_id).toBeUndefined();
    useCartStore.getState().bindOwner('org-b:user-b');
    expect(useCartStore.getState().owner_scope).toBe('org-b:user-b');
  });
});
