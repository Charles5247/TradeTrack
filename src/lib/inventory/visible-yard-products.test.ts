import { expect, it } from 'vitest';
import { visibleYardProducts } from './visible-yard-products';

it('shows one sellable yard product while retaining unrelated inactive products', () => {
  const products = [
    { id: 'old', name: 'Lace', sku: 'LACE', stock_unit: 'yard', status: 'inactive' },
    { id: 'new', name: 'Renamed lace', sku: 'LACE-Y05-1234abcd', stock_unit: 'half-yard', status: 'active' },
    { id: 'other', name: 'Other', sku: 'OTHER', stock_unit: 'yard', status: 'inactive' },
  ];
  expect(visibleYardProducts(products).map(product => product.id)).toEqual(['new', 'other']);
});
