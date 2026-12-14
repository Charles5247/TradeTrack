import { beforeEach, describe, expect, it, vi } from 'vitest';
import { listParkedCarts, parkCart, removeParkedCart } from './parked-carts';

const data = new Map<string, string>();
beforeEach(() => {
  data.clear();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
  });
});

const draft = {
  label: 'Customer A',
  cart: { items: [{ product: { id: 'product-1' }, quantity: 2, unit_price: 10,
    discount: 0, warehouse_id: 'warehouse-1' }], checkout_id: 'checkout-1',
    discount: 0, tax_rate: 0, warehouse_id: 'warehouse-1', payment_method: 'cash' },
  input: { amountPaid: '', splitAmounts: { cash: '', transfer: '', pos_terminal: '' },
    customerName: 'Customer A', customerPhone: '', saleType: 'retail',
    creditAuthorizedBy: '', notes: '', paymentReceiptUrl: '', discountInput: '', discountReason: '' },
} as const;

describe('parked POS shopping lists', () => {
  it('keeps users and organizations isolated and preserves checkout identity', () => {
    const saved = parkCart('org-a:user-a', draft as never);
    expect(listParkedCarts('org-a:user-a')[0].cart.checkout_id).toBe('checkout-1');
    expect(listParkedCarts('org-a:user-b')).toEqual([]);
    expect(listParkedCarts('org-b:user-a')).toEqual([]);
    removeParkedCart('org-a:user-a', saved.id);
    expect(listParkedCarts('org-a:user-a')).toEqual([]);
  });

  it('does not mutate a live cart or enqueue a sale when storage fails', () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => { throw new Error('full'); } });
    expect(() => parkCart('org:user', draft as never)).toThrow('full');
    expect(draft.cart.items[0].quantity).toBe(2);
  });
});
