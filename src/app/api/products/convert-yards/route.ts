import { createClient } from '@supabase/supabase-js';
import { NextRequest, NextResponse } from 'next/server';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: NextRequest) {
  const token = request.headers.get('authorization')?.match(/^Bearer (.+)$/)?.[1];
  if (!token) return NextResponse.json({ error: 'Sign in required' }, { status: 401 });
  let body: { productId?: string; operationId?: string; devicesSynced?: boolean };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid request' }, { status: 400 }); }
  if (!uuid.test(body.productId ?? '') || !uuid.test(body.operationId ?? '') || body.devicesSynced !== true)
    return NextResponse.json({ error: 'Confirm the product and finish uploads on every shop device first.' }, { status: 400 });
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY)
    return NextResponse.json({ error: 'Stock conversion is unavailable. Contact support.' }, { status: 503 });

  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data: { user }, error: authError } = await db.auth.getUser(token);
  if (authError || !user) return NextResponse.json({ error: 'Sign in required' }, { status: 401 });
  const { data: actor, error: actorError } = await db.from('users').select('organization_id,role,status')
    .eq('id', user.id).single();
  if (actorError || !actor || actor.role !== 'business_owner' || actor.status !== 'active')
    return NextResponse.json({ error: 'Only the business owner can convert this product.' }, { status: 403 });
  const { data: product, error: productError } = await db.from('products')
    .select('id,organization_id,sku,stock_unit,status').eq('id', body.productId).single();
  if (productError || !product || product.organization_id !== actor.organization_id)
    return NextResponse.json({ error: 'Product unavailable' }, { status: 404 });
  const { data: existing, error: existingError } = await db.from('product_yard_conversions')
    .select('operation_id,new_product_id,actor_id').eq('old_product_id', product.id).maybeSingle();
  if (existingError) return NextResponse.json({ error: 'Stock conversion is unavailable. Contact support.' }, { status: 503 });
  if (existing) return existing.operation_id === body.operationId && existing.actor_id === user.id
    ? NextResponse.json({ replacementId: existing.new_product_id })
    : NextResponse.json({ error: 'This product was already converted. Refresh Products.' }, { status: 409 });
  if (product.stock_unit !== 'yard' || product.status !== 'active')
    return NextResponse.json({ error: 'This product is no longer an active whole-yard product. Refresh Products.' }, { status: 409 });

  const { data: rows, error: stockError } = await db.from('inventory')
    .select('warehouse_id,quantity').eq('organization_id', actor.organization_id)
    .eq('product_id', product.id).order('warehouse_id');
  if (stockError) return NextResponse.json({ error: 'Could not check current stock. Try again.' }, { status: 503 });
  const sku = `${product.sku.slice(0, 85)}-Y05-${body.operationId!.slice(0, 8)}`;
  const { data: replacementId, error: conversionError } = await db.rpc('convert_yard_product_to_half_yard', {
    p_operation_id: body.operationId,
    p_old_product_id: product.id,
    p_new_sku: sku,
    p_expected_inventory: (rows ?? []).map(row => ({ warehouse_id: row.warehouse_id, quantity: row.quantity })),
    p_actor_id: user.id,
    p_reason: 'Business owner approved half-yard conversion after all device uploads finished',
  });
  if (conversionError) return NextResponse.json({ error: conversionError.message }, { status: 409 });
  return NextResponse.json({ replacementId });
}
