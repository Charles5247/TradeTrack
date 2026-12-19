import { describe, expect, it } from 'vitest';
import { displayStockQuantity, toStoredStockQuantity } from './yard-units';

describe('half-yard stock ledger', () => {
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
