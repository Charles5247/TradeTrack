import { NextRequest, NextResponse } from 'next/server';
import { paymentAdmin } from '@/lib/subscriptions/zainpay-checkout';
import { lifetimeOfferEnabled } from '@/lib/subscriptions/lifetime-offer';

async function platformOwner(request: NextRequest) {
  const token = request.headers.get('authorization')?.match(/^Bearer (.+)$/)?.[1];
  if (!token) return null;
  const db = paymentAdmin();
  const { data: { user }, error } = await db.auth.getUser(token);
  if (error || !user) return null;
  const { data: profile } = await db.from('users').select('role,status').eq('id', user.id).single();
  return profile?.role === 'platform_owner' && profile.status === 'active' ? { db, userId: user.id } : null;
}

export async function GET(request: NextRequest) {
  if (!lifetimeOfferEnabled()) return NextResponse.json({ error: 'Unavailable' }, { status: 404 });
  const context = await platformOwner(request);
  if (!context) return NextResponse.json({ error: 'Platform owner required' }, { status: 403 });
  const [{ data: purchases, error }, { data: settings, error: settingsError },
    { count: slotsUsed, error: slotsError }] = await Promise.all([
    context.db.from('lifetime_purchases').select(`id,organization_id,tier_product_limit,state,total_kobo,
      status,care_status,care_due_at,created_at,instalments:lifetime_instalments(id,sequence,amount_kobo,due_at,paid_at,payment_method)`)
      .order('created_at', { ascending: false }).limit(100),
    context.db.from('lifetime_offer_settings').select('slot_cap,closes_at').eq('id', true).single(),
    context.db.from('lifetime_purchases').select('id', { count: 'exact', head: true }).in('status', ['pending','active']),
  ]);
  if (error || settingsError || slotsError) return NextResponse.json({ error: 'Offer records unavailable' }, { status: 503 });
  return NextResponse.json({ purchases, slotsUsed,
    slotCap: settings?.slot_cap, closesAt: settings?.closes_at });
}

export async function POST(request: NextRequest) {
  if (!lifetimeOfferEnabled()) return NextResponse.json({ error: 'Unavailable' }, { status: 404 });
  const context = await platformOwner(request);
  if (!context) return NextResponse.json({ error: 'Platform owner required' }, { status: 403 });
  let body: { action?: string; purchaseId?: string; instalmentId?: string; reference?: string;
    amountKobo?: number; reason?: string; organizationId?: string; productLimit?: number;
    priceKobo?: number; careFeeKobo?: number; instalments?: number };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid request' }, { status: 400 }); }
  if (body.action === 'set_custom_deal') {
    if (!body.organizationId || !body.reason || !Number.isInteger(body.productLimit)
      || !Number.isSafeInteger(body.priceKobo) || !Number.isSafeInteger(body.careFeeKobo)
      || !Number.isInteger(body.instalments))
      return NextResponse.json({ error: 'Complete the custom deal and reason' }, { status: 400 });
    const { error } = await context.db.rpc('set_lifetime_custom_deal', {
      p_organization_id: body.organizationId, p_actor: context.userId, p_product_limit: body.productLimit,
      p_price_kobo: body.priceKobo, p_care_fee_kobo: body.careFeeKobo,
      p_instalments: body.instalments, p_reason: body.reason,
    });
    if (error) return NextResponse.json({ error: 'Custom deal could not be saved' }, { status: 409 });
    return NextResponse.json({ saved: true });
  }
  if (body.action === 'record_bank_transfer') {
    if (!body.instalmentId || !body.reference || !Number.isSafeInteger(body.amountKobo) || (body.amountKobo ?? 0) <= 0)
      return NextResponse.json({ error: 'Instalment, amount, and bank reference required' }, { status: 400 });
    const { data, error } = await context.db.rpc('record_lifetime_bank_transfer', {
      p_instalment_id: body.instalmentId, p_actor: context.userId,
      p_reference: body.reference, p_amount_kobo: body.amountKobo,
    });
    if (error) return NextResponse.json({ error: 'Payment could not be recorded; verify amount and reference.' }, { status: 409 });
    return NextResponse.json(data);
  }
  if (!body.purchaseId || !body.reason || !['lapse','restore','cancel'].includes(body.action || ''))
    return NextResponse.json({ error: 'Purchase, action, and reason required' }, { status: 400 });
  const { data, error } = await context.db.rpc('admin_lifetime_purchase_status', {
    p_purchase_id: body.purchaseId, p_actor: context.userId, p_action: body.action, p_reason: body.reason,
  });
  if (error) return NextResponse.json({ error: 'Status change could not be saved' }, { status: 409 });
  return NextResponse.json(data);
}
