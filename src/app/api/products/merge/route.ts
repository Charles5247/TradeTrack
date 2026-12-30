import { NextResponse } from 'next/server';
import { apiContext } from '@/lib/auth/api-context';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: Request) {
  try {
    const { db } = await apiContext(['business_owner', 'admin']);
    const body: unknown = await request.json();
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Choose a surviving product and its duplicates.' }, { status: 400 });
    }
    const { sourceIds, targetId } = body as Record<string, unknown>;
    if (typeof targetId !== 'string' || !uuid.test(targetId)
      || !Array.isArray(sourceIds) || sourceIds.length < 1 || sourceIds.length > 50
      || sourceIds.some(id => typeof id !== 'string' || !uuid.test(id))
      || new Set(sourceIds).size !== sourceIds.length || sourceIds.includes(targetId)) {
      return NextResponse.json({ error: 'Choose one surviving product and unique duplicate products.' }, { status: 400 });
    }

    const { data, error } = await db.rpc('merge_duplicate_product_group', {
      p_sources: sourceIds,
      p_target: targetId,
    });
    if (error) {
      const detail = `${error.message} ${error.details || ''}`.toLowerCase();
      if (detail.includes('permission denied')) {
        return NextResponse.json({ error: 'Only a business owner or admin can merge products.' }, { status: 403 });
      }
      if (detail.includes('same name')) {
        return NextResponse.json({ error: 'These products do not have matching names. Refresh Products and choose matching products.' }, { status: 409 });
      }
      if (detail.includes('different brands, variants, or stock units')) {
        return NextResponse.json({ error: 'These products have different brands, variants, or stock units and cannot be merged.' }, { status: 409 });
      }
      if (detail.includes('different selling or cost prices')) {
        return NextResponse.json({ error: 'These products have different selling or cost prices and cannot be merged.' }, { status: 409 });
      }
      if (detail.includes('different stock quantities')) {
        return NextResponse.json({ error: 'These products have different total stock quantities and cannot be merged.' }, { status: 409 });
      }
      if (detail.includes('different barcodes')) {
        return NextResponse.json({ error: 'These products have different barcodes. Resolve the barcode before merging.' }, { status: 409 });
      }
      if (detail.includes('unavailable or already merged')) {
        return NextResponse.json({ error: 'A product has already been merged or is no longer available. Refresh Products and try again.' }, { status: 409 });
      }
      if (detail.includes('medical products')) {
        return NextResponse.json({ error: 'Medical stock products cannot be merged.' }, { status: 409 });
      }
      if (detail.includes('yard conversion')) {
        return NextResponse.json({ error: 'Products involved in a yard conversion cannot be merged.' }, { status: 409 });
      }
      if (detail.includes('product import')) {
        return NextResponse.json({ error: 'Reverse or finish the product import before merging.' }, { status: 409 });
      }
      if (detail.includes('pending product work')) {
        return NextResponse.json({ error: 'Close pending orders, transfers, vendor work, or warehouse memos before merging.' }, { status: 409 });
      }
      if (detail.includes('negative stock or reorder limits')) {
        return NextResponse.json({ error: 'Resolve negative stock or reorder limits before merging.' }, { status: 409 });
      }
      if (detail.includes('inventory movement ledger')) {
        return NextResponse.json({ error: 'The inventory movement ledger is unavailable. Ask the platform owner to apply the latest Supabase migration.' }, { status: 503 });
      }
      if (detail.includes('use the product merge operation')) {
        return NextResponse.json({ error: 'Product merging is not active yet. Ask the platform owner to apply the latest Supabase migration.' }, { status: 503 });
      }
      if (detail.includes('merge_duplicate_product_group') && (detail.includes('does not exist') || detail.includes('could not find'))) {
        return NextResponse.json({ error: 'Product merging is not active yet. Ask the platform owner to apply the latest Supabase migration.' }, { status: 503 });
      }
      return NextResponse.json({ error: 'The merge could not be completed. Refresh Products and try again.' }, { status: 409 });
    }
    return NextResponse.json({ movedInventoryRows: data });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    return NextResponse.json(
      { error: message === 'Sign in required' ? message : 'Permission denied' },
      { status: message === 'Sign in required' ? 401 : 403 },
    );
  }
}
