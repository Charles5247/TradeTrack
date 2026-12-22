import { describe, expect, it } from 'vitest';
import { displayStockQuantity, displayUnitPrice, productSaveErrorMessage, productUnitChangeError, toStoredStockQuantity, toStoredUnitPrice, visibleStockUnits } from './yard-units';

describe('half-yard stock ledger', () => {
  it('accepts per-yard prices only when each half has an exact kobo price', () => {
    expect(toStoredUnitPrice('half-yard', 50000)).toBe(25000);
    expect(displayUnitPrice('half-yard', 25000)).toBe(50000);
    expect(toStoredUnitPrice('half-yard', 0.01)).toBeNull();
    expect(toStoredUnitPrice('piece', 0.01)).toBe(0.01);
  });
  it('round-trips exact half-yard amounts through integer stock units', () => {
    for (const yards of [0, 0.5, 1, 1.5, 3.5, 284.5]) {
      const stored = toStoredStockQuantity('half-yard', yards);
      expect(stored).toBe(yards * 2);
      expect(displayStockQuantity('half-yard', stored!)).toBe(yards);
    }
  });

  it('rejects unsupported fractions and preserves whole-unit products', () => {
    expect(toStoredStockQuantity('half-yard', 1.25)).toBeNull();
    expect(toStoredStockQuantity('half-yard', -0.5)).toBeNull();
    expect(toStoredStockQuantity('yard', 1.5)).toBeNull();
    expect(toStoredStockQuantity('piece', 3)).toBe(3);
  });
});

describe('yard product editing', () => {
  const units = ['piece', 'yard', 'half-yard'];

  it('shows exactly one Yards choice, retaining the existing ledger unit', () => {
    expect(visibleStockUnits(units, 'piece')).toEqual(['piece', 'half-yard']);
    expect(visibleStockUnits(units, 'yard')).toEqual(['piece', 'yard']);
    expect(visibleStockUnits(units, 'half-yard')).toEqual(['piece', 'half-yard']);
  });

  it('explains why a historic whole-yard product cannot be changed in place', () => {
    const error = { message: 'Create a new product to change the selling unit of an item with stock history' };
    expect(productSaveErrorMessage(error)).toContain('Past sales will stay on the original product');
    expect(productSaveErrorMessage({ message: 'SKU already exists' })).toBe('SKU already exists');
  });

  it('rejects a legacy yard unit change and all offline unit changes', () => {
    expect(productUnitChangeError('yard', 'half-yard', false)).toContain('Existing whole-yard stock');
    expect(productUnitChangeError('piece', 'bag', true)).toContain('Reconnect');
    expect(productUnitChangeError('half-yard', 'half-yard', true)).toBeNull();
    expect(productUnitChangeError(undefined, 'half-yard', true)).toBeNull();
  });
});
