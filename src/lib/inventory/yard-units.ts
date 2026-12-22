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

export function displayUnitPrice(stockUnit: string | null | undefined, storedPrice: number): number {
  return stockUnit === 'half-yard' ? storedPrice * 2 : storedPrice;
}

export function toStoredUnitPrice(stockUnit: string | null | undefined, displayedPrice: number): number | null {
  const kobo = Math.round(displayedPrice * 100);
  if (!Number.isSafeInteger(kobo) || displayedPrice < 0 || Math.abs(kobo - displayedPrice * 100) > 0.000001
    || (stockUnit === 'half-yard' && kobo % 2 !== 0)) return null;
  return kobo / (stockUnit === 'half-yard' ? 2 : 1) / 100;
}

/** Both ledger representations are labelled Yards; expose only one per product. */
export function visibleStockUnits(units: readonly string[], currentUnit: string): string[] {
  const yardUnit = currentUnit === 'yard' ? 'yard' : 'half-yard';
  return [...new Set([...units, currentUnit])].filter(unit =>
    unit !== 'yard' && unit !== 'half-yard' || unit === yardUnit);
}

export function productSaveErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message :
    error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
      ? error.message : '';
  if (/create a new product to change the selling unit of an item with stock history/i.test(message)) {
    return 'This product has stock or sales history. Its selling unit cannot be changed here. Finish pending uploads on every device, then ask support to move the remaining stock to a half-yard product. Past sales will stay on the original product.';
  }
  return message || 'Failed to save product';
}

export function productUnitChangeError(currentUnit: string | undefined, nextUnit: string, offline: boolean): string | null {
  if (currentUnit === 'yard' && nextUnit !== 'yard') {
    return 'Existing whole-yard stock cannot change units here. Finish uploads on every device, then ask support to move its remaining stock to a half-yard product.';
  }
  if (currentUnit && currentUnit !== nextUnit && offline) {
    return 'Reconnect before changing this product’s selling unit. Its stock and sales history must be checked first.';
  }
  return null;
}
