import { describe, expect, it } from 'vitest';
import { attachProductInventory } from './list';

describe('attachProductInventory', () => {
  it('keeps products with no stock rows visible and limits stock to the selected warehouse', () => {
    const products = [
      { id: 'zero-stock', status: 'active' },
      { id: 'stocked', status: 'active' },
    ];
    const inventory = [
      { id: 'other-location', product_id: 'stocked', warehouse_id: 'warehouse-b', quantity: 5 },
    ];

    expect(attachProductInventory(products, inventory, new Set(['warehouse-a']), 'warehouse-a')).toEqual([
      { id: 'zero-stock', status: 'active', inventory: [] },
      { id: 'stocked', status: 'active', inventory: [] },
    ]);
  });
});
