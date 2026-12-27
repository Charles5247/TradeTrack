import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';
import { getZainpayConfig } from '@/lib/zainpay-config';
import { BILLING_MONTHS, billingPrice, privateAgreementPrice, type BillingCycle } from '@/lib/subscriptions/billing-cycle';
import { paymentAdmin, checkoutUrl } from '@/lib/subscriptions/zainpay-checkout';
import { PRIVATE_AGREEMENT_PLAN_ID } from '@/lib/subscriptions/private-plan';
import { lifetimeOfferEnabled } from '@/lib/subscriptions/lifetime-offer';

function automaticRenewalAvailable(config: ReturnType<typeof getZainpayConfig>): boolean {
  return config.mode === 'live' && Boolean(config.publicKey && (config.defaultZainbox || config.zainboxCode)
    && process.env.CRON_SECRET && process.env.NEXT_PUBLIC_APP_URL)
    && /^[0-9a-f]{64}$/i.test(process.env.SUBSCRIPTION_CARD_TOKEN_KEY || '');
}

function nigerianPaymentPhone(value: string): string | null {
  const digits = value.replace(/[\s()-]/g, '');
  const local = digits.startsWith('+234') ? `0${digits.slice(4)}`
    : digits.startsWith('234') ? `0${digits.slice(3)}`
      : /^[789]\d{9}$/.test(digits) ? `0${digits}` : digits;
  return /^0[789]\d{9}$/.test(local) ? local : null;
}

export async function POST(request: NextRequest) {
  try {
    const token = request.headers.get('authorization')?.match(/^Bearer (.+)$/)?.[1];
    if (!token) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const admin = paymentAdmin();
    const { data: { user }, error: authError } = await admin.auth.getUser(token);
    if (authError || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { data: profile, error: profileError } = await admin.from('users').select('organization_id,role,phone').eq('id', user.id).single();
    if (profileError || !profile?.organization_id || profile.role !== 'business_owner') return NextResponse.json({ error: 'Only the business owner can purchase a subscription' }, { status: 403 });
    const { data: activeLifetime, error: activeLifetimeError } = await admin.from('subscriptions')
      .select('id').eq('organization_id', profile.organization_id)
      .eq('status', 'active').eq('billing_cycle', 'lifetime').limit(1).maybeSingle();
    if (activeLifetimeError) return NextResponse.json({ error: 'Unable to check current plan' }, { status: 503 });
    if (activeLifetime) return NextResponse.json({ error: 'You have lifetime access. Contact support to change your plan.' }, { status: 409 });
    if (lifetimeOfferEnabled()) {
      const { data: lifetime, error: lifetimeError } = await admin.from('lifetime_purchases')
        .select('id,status').eq('organization_id', profile.organization_id)
        .in('status', ['pending','active']).maybeSingle();
      if (lifetimeError) return NextResponse.json({ error: 'Unable to check current plan' }, { status: 503 });
      if (lifetime) return NextResponse.json({ error: lifetime.status === 'pending'
        ? 'Complete or cancel your lifetime purchase before starting another subscription payment.'
        : 'You have lifetime access. Contact support to change your plan.' }, { status: 409 });
    }
    let body: { planId?: string; billingCycle?: string; mobile?: string; autoRenew?: boolean };
    try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
    if (!body || typeof body.planId !== 'string' || !Object.hasOwn(BILLING_MONTHS, body.billingCycle || '')) return NextResponse.json({ error: 'Choose a plan and billing period' }, { status: 400 });
    const mobile = nigerianPaymentPhone(typeof body.mobile === 'string' ? body.mobile : profile.phone || '');
    if (!mobile) return NextResponse.json({ error: 'Enter a valid Nigerian phone number for payment' }, { status: 400 });
    const { data: plan, error: planError } = await admin.from('subscription_plans').select('id,name,price,currency,billing_cycle,is_active,max_products').eq('id', body.planId).single();
    const { data: privateOffer, error: offerError } = await admin.from('private_subscription_offers')
      .select('plan_id,monthly_price').eq('organization_id', profile.organization_id).eq('plan_id', body.planId).eq('is_active', true).maybeSingle();
    if (offerError && !['PGRST205', '42P01'].includes(offerError.code))
      return NextResponse.json({ error: 'Unable to verify subscription offer' }, { status: 503 });
    const privatePrice = privateOffer ? Number(privateOffer.monthly_price) : null;
    if (body.planId === PRIVATE_AGREEMENT_PLAN_ID && !privateOffer)
      return NextResponse.json({ error: 'This plan is not available for checkout' }, { status: 400 });
    if (planError || !plan || plan.billing_cycle !== 'monthly' || plan.currency !== 'NGN'
      || (privateOffer ? !Number.isFinite(privatePrice) || privatePrice! <= 0 : !plan.is_active || Number(plan.price) <= 0 || /trial|enterprise|free/i.test(plan.name)))
      return NextResponse.json({ error: 'This plan is not available for checkout' }, { status: 400 });
    if (typeof plan.max_products === 'number' && plan.max_products >= 0) {
      const { count, error: countError } = await admin.from('products')
        .select('id', { count: 'exact', head: true })
        .eq('organization_id', profile.organization_id).is('merged_into', null);
      if (countError || count === null)
        return NextResponse.json({ error: 'Unable to check your product count. Please retry.' }, { status: 503 });
      if (count > plan.max_products)
        return NextResponse.json({ error: `This plan supports up to ${plan.max_products} products. Choose a larger plan for your current ${count} products.` }, { status: 422 });
    }
    const config = getZainpayConfig();
    const zainbox = config.defaultZainbox || config.zainboxCode;
    if (!config.publicKey || !zainbox || !process.env.NEXT_PUBLIC_APP_URL) return NextResponse.json({ error: 'Payment gateway is not configured' }, { status: 503 });
    if (process.env.VERCEL_ENV === 'production' && config.mode !== 'live') return NextResponse.json({ error: 'Live subscription payments are not enabled yet' }, { status: 503 });
    const amount = Math.round((privatePrice !== null
      ? privateAgreementPrice(privatePrice, body.billingCycle as BillingCycle)
      : billingPrice(Number(plan.price), body.billingCycle as BillingCycle)) * 100);
    if (!Number.isSafeInteger(amount) || amount <= 0 || !user.email) return NextResponse.json({ error: 'Invalid checkout details' }, { status: 400 });
    if (body.autoRenew && !automaticRenewalAvailable(config))
      return NextResponse.json({ error: 'Automatic renewal is unavailable. Untick automatic renewal to make a one-time payment.' }, { status: 422 });
    const reference = `TT-${randomUUID()}`;
    const { error: saveError } = await admin.from('subscription_checkouts').insert({
      reference, organization_id: profile.organization_id, user_id: user.id, plan_id: plan.id,
      plan_name: plan.name, billing_cycle: body.billingCycle, amount_kobo: amount, mode: config.mode, zainbox_code: zainbox,
      renewal_consent: body.autoRenew === true, payer_mobile: mobile, payer_email: user.email,
    });
    if (saveError) return NextResponse.json({ error: 'Unable to save checkout; no payment was started' }, { status: 503 });
    const callback = new URL('/api/payments/verify', process.env.NEXT_PUBLIC_APP_URL);
    callback.searchParams.set('txnRef', reference);
    callback.searchParams.set('redirect', '1');
    // Keep the established one-time checkout contract. Card tokenization is
    // opt-in and must not change ordinary subscription payments.
    const providerPayload = JSON.stringify(body.autoRenew === true
      ? { amount: (amount / 100).toFixed(2), currencyCode: 'NGN', txnRef: reference,
          emailAddress: user.email, mobileNumber: mobile, zainboxCode: zainbox, callBackUrl: callback.href,
          logoUrl: new URL('/brand/logos/trackasuwa_primary_color_transparent.png', process.env.NEXT_PUBLIC_APP_URL).href,
          paymentChannels: ['card'], allowRecurringPayment: true }
      : { amount: String(amount / 100), currency: 'NGN', txnRef: reference,
          emailAddress: user.email, mobileNumber: mobile, zainboxCode: zainbox, callBackUrl: callback.href });
    let providerStatus = 503;
    let providerCode: string | null = null;
    let url: string | null = null;
    for (let attempt = 0; attempt < 3 && !url; attempt += 1) {
      try {
        const response = await fetch(`${config.baseUrl}/zainbox/card/initialize/payment`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.publicKey}` },
          body: providerPayload, signal: AbortSignal.timeout(20000),
        });
        providerStatus = response.status;
        if (response.ok) {
          const result: unknown = await response.json();
          providerCode = result && typeof result === 'object' && 'code' in result && typeof result.code === 'string'
            && /^[a-z0-9_-]{1,16}$/i.test(result.code) ? result.code : null;
          url = checkoutUrl(result);
        }
        if (response.status < 500) break;
      } catch { providerStatus = 503; }
      if (!url && attempt < 2) await new Promise(resolve => setTimeout(resolve, 400 * (attempt + 1)));
    }
    if (!url) {
      console.error('[Zainpay] checkout initialization unavailable', { providerStatus, providerCode, reference });
      if ((providerStatus >= 400 && providerStatus < 500) || (providerStatus >= 200 && providerStatus < 300))
        return NextResponse.json({ error: 'Payment gateway rejected this checkout. Contact Trackasuwa support; no payment was started.', reference }, { status: 502 });
      return NextResponse.json({ error: 'Zainpay is temporarily unavailable. Retry this checkout; do not make another payment.' }, { status: 503 });
    }
    return NextResponse.json({ success: true, txnRef: reference, paymentUrl: url, amount: amount / 100, currency: 'NGN' });
  } catch {
    return NextResponse.json({ error: 'Unable to start payment. Please retry.' }, { status: 503 });
  }
}
export async function GET() {
  const config = getZainpayConfig();
  return NextResponse.json({ gateway: 'Zainpay', environment: config.mode, configured: Boolean(config.publicKey && (config.defaultZainbox || config.zainboxCode)), automaticRenewalAvailable: automaticRenewalAvailable(config) });
}
