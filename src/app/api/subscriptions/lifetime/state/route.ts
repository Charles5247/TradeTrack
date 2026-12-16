import { NextRequest, NextResponse } from 'next/server';
import { NIGERIAN_STATES } from '@/lib/ai/local-price-contract';
import { paymentAdmin } from '@/lib/subscriptions/zainpay-checkout';
import { lifetimeOfferEnabled } from '@/lib/subscriptions/lifetime-offer';

export async function POST(request: NextRequest) {
  if (!lifetimeOfferEnabled()) return NextResponse.json({ error: 'Unavailable' }, { status: 404 });
  const token = request.headers.get('authorization')?.match(/^Bearer (.+)$/)?.[1];
  if (!token) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const db = paymentAdmin();
  const { data: { user }, error } = await db.auth.getUser(token);
  if (error || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { data: profile } = await db.from('users').select('organization_id,role,status').eq('id', user.id).single();
  if (!profile?.organization_id || profile.role !== 'business_owner' || profile.status !== 'active')
    return NextResponse.json({ error: 'Business owner required' }, { status: 403 });
  let body: { state?: string };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid request' }, { status: 400 }); }
  const state = NIGERIAN_STATES.find(name => name.toLowerCase() === body.state?.trim().toLowerCase());
  if (!state) return NextResponse.json({ error: 'Choose a Nigerian state or FCT' }, { status: 400 });
  const { error: saveError } = await db.rpc('set_lifetime_merchant_state', {
    p_organization_id: profile.organization_id, p_actor: user.id, p_state: state,
  });
  if (saveError) return NextResponse.json({ error: 'State could not be saved. Contact support if one is already set.' }, { status: 409 });
  return NextResponse.json({ state });
}
