import type { Cart } from '@/types';
import { generateId } from '@/lib/utils/id';

export interface ParkedCart {
  id: string;
  label: string;
  saved_at: string;
  cart: Cart & { checkout_id?: string };
  input: {
    amountPaid: string;
    splitAmounts: { cash: string; transfer: string; pos_terminal: string };
    customerName: string;
    customerPhone: string;
    saleType: 'retail' | 'b2b' | 'b2c';
    creditAuthorizedBy: string;
    notes: string;
    paymentReceiptUrl: string;
    discountInput: string;
    discountReason: string;
  };
}

const key = (scope: string) => `trackasuwa:parked-carts:v1:${scope}`;

export function listParkedCarts(scope: string): ParkedCart[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key(scope)) || '[]');
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is ParkedCart =>
      Boolean(item && typeof item === 'object' && typeof item.id === 'string' &&
        typeof item.label === 'string' && Array.isArray(item.cart?.items) &&
        item.input && typeof item.input === 'object'));
  } catch { return []; }
}

export function parkCart(scope: string, draft: Omit<ParkedCart, 'id' | 'saved_at'>): ParkedCart {
  const item = { ...draft, id: generateId(), saved_at: new Date().toISOString() };
  // Persist before changing the live cart. Storage failure must leave the sale intact.
  localStorage.setItem(key(scope), JSON.stringify([item, ...listParkedCarts(scope)]));
  return item;
}

export function removeParkedCart(scope: string, id: string): void {
  localStorage.setItem(key(scope), JSON.stringify(listParkedCarts(scope).filter(item => item.id !== id)));
}
