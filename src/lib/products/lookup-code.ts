import { createClient } from '@/lib/supabase/client';
import { getDB } from '@/lib/offline/db';
import type { Product } from '@/types';

export type CodeMatch = Pick<Product, 'id' | 'organization_id' | 'name' | 'sku' | 'selling_price' | 'cost_price' | 'status'> & Partial<Product>;

export async function lookupProductCode(code: string, organizationId: string): Promise<{ product: CodeMatch | null; cached: boolean }> {
  const value = code.trim();
  if (!organizationId) throw new Error('Business membership is required to look up a product.');
  if (!value || value.length > 255) throw new Error('Enter a code between 1 and 255 characters.');
  const cachedLookup = async () => {
    const db = await getDB();
    const catalog = (await db.getAll('products')).filter(p => p.organization_id === organizationId);
    const matched = catalog.filter(p => p.barcode === value || p.sku === value);
    const products = matched.map(product => product.merged_into
      ? catalog.find(candidate => candidate.id === product.merged_into)
      : product);
    if (products.some((product, index) => !product && Boolean(matched[index]?.merged_into))) {
      throw new Error('This product was merged. Reconnect and refresh the product catalog.');
    }
    const uniqueById = new Map<string, (typeof catalog)[number]>();
    for (const product of products) if (product) uniqueById.set(product.id, product);
    const unique = [...uniqueById.values()];
    if (unique.length > 1) throw new Error('More than one product uses this code. Search Products to choose the correct record.');
    if (unique[0]?.merged_into) throw new Error('This product was merged. Reconnect and refresh the product catalog.');
    return { product: unique[0] as CodeMatch || null, cached: true };
  };
  if (!navigator.onLine) return cachedLookup();
  const supabase = createClient();
  // Separate exact comparisons avoid interpreting scanned punctuation as a filter.
  const [barcode, sku] = await Promise.all([
    supabase.from('products').select('*').eq('organization_id', organizationId).eq('barcode', value).limit(2),
    supabase.from('products').select('*').eq('organization_id', organizationId).eq('sku', value).limit(2),
  ]);
  if (barcode.error || sku.error) {
    const cached = await cachedLookup();
    if (cached.product) return cached;
    throw new Error('Product lookup is unavailable. Reconnect and try again.');
  }
  const matches = Array.from(new Map([...(barcode.data || []), ...(sku.data || [])].map(p => [p.id, p])).values());
  const aliasIds = [...new Set(matches.map(product => product.merged_into).filter((id): id is string => Boolean(id)))];
  let aliases = new Map<string, Product>();
  if (aliasIds.length) {
    const { data, error } = await supabase.from('products').select('*')
      .eq('organization_id', organizationId).in('id', aliasIds);
    if (error) throw new Error('Product lookup is unavailable. Reconnect and try again.');
    aliases = new Map((data || []).map(product => [product.id, product as Product]));
  }
  if (matches.some(product => product.merged_into && !aliases.has(product.merged_into))) {
    throw new Error('This product was merged. Reconnect and refresh the product catalog.');
  }
  const canonicalMatches = matches.flatMap(product => {
    const canonical = product.merged_into ? aliases.get(product.merged_into) : product;
    return canonical ? [canonical] : [];
  });
  const unique = Array.from(new Map(canonicalMatches.map(product => [product.id, product])).values());
  if (unique.length > 1) throw new Error('More than one product uses this code. Search Products to choose the correct record.');
  return { product: unique[0] as CodeMatch || null, cached: false };
}
