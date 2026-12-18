/** Fractional yards use integer half-yard ledger units. Existing yard SKUs stay whole-yard. */
export function displayStockQuantity(stockUnit: string | null | undefined, storedUnits: number): number {
  return stockUnit === 'half-yard' ? storedUnits / 2 : storedUnits;
}

export function toStoredStockQuantity(stockUnit: string | null | undefined, displayedQuantity: number): number | null {
  const units = stockUnit === 'half-yard' ? displayedQuantity * 2 : displayedQuantity;
  return Number.isSafeInteger(units) && units >= 0 && units <= 2_147_483_647 ? units : null;
}

export function displayStockUnit(stockUnit: string | null | undefined): string {
  return stockUnit === 'half-yard' ? 'yards' : stockUnit || 'piece';
}
