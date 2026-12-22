import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { getZainpayConfig } from '@/lib/zainpay-config';
import { checkoutUrl, paymentAdmin } from '@/lib/subscriptions/zainpay-checkout';
import { lifetimeOfferEnabled } from '@/lib/subscriptions/lifetime-offer';

export async function POST(request: NextRequest) {
  if (!lifetimeOfferEnabled()) return NextResponse.json({ error: 'Offer unavailable' }, { status: 404 });
  const token = request.headers.get('authorization')?.match(/^Bearer (.+)$/)?.[1];
  if (!token) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const db = paymentAdmin();
  const { data: { user }, error: authError } = await db.auth.getUser(token);
  if (authError || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { data: profile } = await db.from('users').select('organization_id,role,status,phone').eq('id', user.id).single();
  if (!profile?.organization_id || profile.role !== 'business_owner' || profile.status !== 'active')
    return NextResponse.json({ error: 'Business owner required' }, { status: 403 });
  let body: { purchaseId?: string; upgradeId?: string; mobile?: string };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid request' }, { status: 400 }); }
  if (!body.purchaseId || !/^[0-9a-f-]{36}$/i.test(body.purchaseId) ||
    (body.upgradeId && !/^[0-9a-f-]{36}$/i.test(body.upgradeId)))
    return NextResponse.json({ error: 'Invalid purchase' }, { status: 400 });
  const { data: purchase } = await db.from('lifetime_purchases').select('id,status,organization_id')
    .eq('id', body.purchaseId).eq('organization_id', profile.organization_id).maybeSingle();
  if (!purchase || (body.upgradeId ? purchase.status !== 'active' : purchase.status !== 'pending'))
    return NextResponse.json({ error: 'Purchase is not payable' }, { status: 409 });
  const phone = (body.mobile || profile.phone || '').replace(/[\s()-]/g, '');
  const mobile = phone.startsWith('+234') ? `0${phone.slice(4)}` : phone.startsWith('234') ? `0${phone.slice(3)}` : phone;
  if (!/^0[789]\d{9}$/.test(mobile) || !user.email)
    return NextResponse.json({ error: 'Enter a valid Nigerian payment phone number' }, { status: 400 });
  const config = getZainpayConfig();
  const zainbox = config.lifetimeZainbox;
  if (!config.publicKey || !zainbox || !process.env.NEXT_PUBLIC_APP_URL ||
    (process.env.VERCEL_ENV === 'production' && config.mode !== 'live'))
    return NextResponse.json({ error: 'Payment gateway is unavailable' }, { status: 503 });
  const { data: item, error: itemError } = body.upgradeId
    ? await db.from('lifetime_upgrade_orders').select('id,amount_kobo').eq('id', body.upgradeId)
      .eq('purchase_id', purchase.id).eq('status', 'pending').maybeSingle()
    : await db.from('lifetime_instalments').select('id,amount_kobo').eq('purchase_id', purchase.id)
      .is('paid_at', null).order('sequence').limit(1).maybeSingle();
  if (itemError || !item) return NextResponse.json({ error: 'No payment due' }, { status: 409 });
  const itemColumn = body.upgradeId ? 'upgrade_id' : 'instalment_id';
  const { data: previous } = await db.from('lifetime_payment_checkouts')
    .select('reference,amount_kobo,mode,zainbox_code').eq(itemColumn, item.id).eq('status', 'pending').maybeSingle();
  let reference = previous?.reference;
  let amountKobo = Number(previous?.amount_kobo ?? item.amount_kobo);
  const legacyZainbox = config.defaultZainbox || config.zainboxCode;
  if (previous && (previous.mode !== config.mode || ![zainbox, legacyZainbox].includes(previous.zainbox_code) || amountKobo !== item.amount_kobo))
    return NextResponse.json({ error: 'Payment details changed. Contact support before retrying.' }, { status: 409 });
  const checkoutZainbox = previous?.zainbox_code || zainbox;
  if (!reference) {
    reference = `TT-${randomUUID()}`;
    const { data, error } = body.upgradeId
      ? await db.rpc('reserve_lifetime_upgrade_checkout', { p_upgrade_id: item.id,
        p_reference: reference, p_mode: config.mode, p_zainbox: checkoutZainbox })
      : await db.rpc('reserve_lifetime_checkout', { p_purchase_id: purchase.id,
        p_reference: reference, p_mode: config.mode, p_zainbox: checkoutZainbox });
    if (error) return NextResponse.json({ error: 'Unable to reserve instalment. Refresh and retry.' }, { status: 409 });
    amountKobo = Number(data.amount_kobo);
  }
  const callback = new URL('/api/payments/verify', process.env.NEXT_PUBLIC_APP_URL);
  callback.searchParams.set('txnRef', reference);
  callback.searchParams.set('redirect', '1');
  try {
    const response = await fetch(`${config.baseUrl}/zainbox/card/initialize/payment`, {
      method: 'POST', headers: { Authorization: `Bearer ${config.publicKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: String(amountKobo / 100), currency: 'NGN', txnRef: reference,
        emailAddress: user.email, mobileNumber: mobile, zainboxCode: checkoutZainbox, callBackUrl: callback.href }),
      signal: AbortSignal.timeout(20000),
    });
    const result: unknown = await response.json();
    const url = checkoutUrl(result);
    if (!response.ok || !url) throw new Error('Gateway initialization failed');
    return NextResponse.json({ paymentUrl: url, txnRef: reference });
  } catch {
    return NextResponse.json({ error: 'Payment checkout unavailable. Retry this instalment; do not pay twice.' }, { status: 503 });
  }
}
