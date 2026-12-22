type YardProduct = { name: string; sku: string; stock_unit?: string | null; status?: string | null };

/** Keep the historical yard SKU available to receipts, but show only its sellable replacement. */
export function visibleYardProducts<T extends YardProduct>(products: T[]): T[] {
  const replacements = products.filter(product => product.stock_unit === 'half-yard' && product.status === 'active');
  return products.filter(product => product.stock_unit !== 'yard' || product.status !== 'inactive'
    || !replacements.some(replacement => replacement.name === product.name
      && replacement.sku.startsWith(`${product.sku}-Y05-`)
      && /^[0-9a-f]{8}$/i.test(replacement.sku.slice(product.sku.length + 5))));
}
