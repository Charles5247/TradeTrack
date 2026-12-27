import { NextRequest, NextResponse } from 'next/server';
import { paymentAdmin } from '@/lib/subscriptions/zainpay-checkout';
import { lifetimeOfferEnabled, normalizeOfferState, LIFETIME_TERMS_VERSION } from '@/lib/subscriptions/lifetime-offer';

async function owner(request: NextRequest) {
  const token = request.headers.get('authorization')?.match(/^Bearer (.+)$/)?.[1];
  if (!token) return null;
  const db = paymentAdmin();
  const { data: { user }, error } = await db.auth.getUser(token);
  if (error || !user) return null;
  const { data: profile } = await db.from('users').select('organization_id,role,status').eq('id', user.id).single();
  return profile?.role === 'business_owner' && profile.status === 'active' && profile.organization_id
    ? { db, userId: user.id, organizationId: profile.organization_id } : null;
}

async function announcement(request: NextRequest) {
  const token = request.headers.get('authorization')?.match(/^Bearer (.+)$/)?.[1];
  if (!token) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const db = paymentAdmin();
  const { data: { user }, error } = await db.auth.getUser(token);
  if (error || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { data: profile, error: profileError } = await db.from('users')
    .select('organization_id,role,status').eq('id', user.id).single();
  if (profileError || !profile?.organization_id || profile.status !== 'active'
    || !['business_owner', 'admin', 'cashier'].includes(profile.role))
    return NextResponse.json({ error: 'Merchant account required' }, { status: 403 });

  const organizationId = profile.organization_id;
  const [{ data: merchant, error: merchantError }, { data: settings, error: settingsError },
    { data: tiers, error: tierError }, { data: privateOffer, error: privateError },
    { data: purchase, error: purchaseError }, { count, error: productError },
    { count: used, error: usedError }, { data: organization, error: organizationError },
    { data: privatePoster, error: posterError }, { data: monthlyOffer, error: monthlyError }] = await Promise.all([
    db.from('merchants').select('state,custom_pricing').eq('organization_id', organizationId).order('created_at', { ascending: false }).limit(1).maybeSingle(),
    db.from('lifetime_offer_settings').select('closes_at,slot_cap').eq('id', true).single(),
    db.from('lifetime_offer_tiers').select('product_limit,cashier_limit,price_kobo,care_fee_kobo,ai_monthly_cap').order('product_limit'),
    db.from('private_subscription_offers').select('organization_id').eq('organization_id', organizationId).eq('is_active', true).maybeSingle(),
    db.from('lifetime_purchases').select('id').eq('organization_id', organizationId).in('status', ['pending','active']).limit(1).maybeSingle(),
    db.from('products').select('id', { count: 'exact', head: true }).eq('organization_id', organizationId).is('merged_into', null),
    db.from('lifetime_purchases').select('id', { count: 'exact', head: true }).in('status', ['pending','active']),
    db.from('organizations').select('subscription_plan_id').eq('id', organizationId).single(),
    db.from('lifetime_private_posters').select('split_initial_kobo,split_monthly_kobo,split_product_limit,full_initial_kobo,full_instalments,full_product_limit,full_yearly_care_kobo,closes_at')
      .eq('organization_id', organizationId).eq('is_active', true).maybeSingle(),
    db.from('private_subscription_offers').select('monthly_price').eq('organization_id', organizationId).eq('is_active', true).maybeSingle(),
  ]);
  if ([merchantError, settingsError, tierError, privateError, purchaseError, productError, usedError, organizationError].some(Boolean)
    || (posterError && !['PGRST205', '42P01'].includes(posterError.code)) || monthlyError)
    return NextResponse.json({ error: 'Offer information is temporarily unavailable' }, { status: 503 });
  if (privatePoster && monthlyOffer && Number(monthlyOffer.monthly_price) === 45000
    && !purchase && new Date(privatePoster.closes_at).getTime() > Date.now()) {
    return NextResponse.json({ available: true, kind: 'private', closesAt: privatePoster.closes_at,
      monthlyKobo: Math.round(Number(monthlyOffer.monthly_price) * 100),
      splitInitialKobo: privatePoster.split_initial_kobo, splitMonthlyKobo: privatePoster.split_monthly_kobo,
      splitProductLimit: privatePoster.split_product_limit, fullInitialKobo: privatePoster.full_initial_kobo,
      fullInstalments: privatePoster.full_instalments, fullProductLimit: privatePoster.full_product_limit,
      fullYearlyCareKobo: privatePoster.full_yearly_care_kobo });
  }
  const state = normalizeOfferState(merchant?.state);
  if (!state || merchant?.custom_pricing || privateOffer || purchase || !settings
    || new Date(settings.closes_at).getTime() <= Date.now() || (used ?? 0) >= settings.slot_cap
    || (count ?? 0) > Math.max(0, ...(tiers ?? []).map(tier => tier.product_limit)))
    return NextResponse.json({ available: false });
  if (organization?.subscription_plan_id) {
    const { data: plan, error: planError } = await db.from('subscription_plans')
      .select('name').eq('id', organization.subscription_plan_id).maybeSingle();
    if (planError) return NextResponse.json({ error: 'Offer information is temporarily unavailable' }, { status: 503 });
    if (plan?.name?.toLowerCase() === 'enterprise') return NextResponse.json({ available: false });
  }
  return NextResponse.json({ available: true, state, productCount: count,
    closesAt: settings.closes_at, termsVersion: LIFETIME_TERMS_VERSION,
    instalments: state === 'kano' ? 2 : 4, tiers });
}

export async function GET(request: NextRequest) {
  if (!lifetimeOfferEnabled()) return NextResponse.json({ available: false });
  if (request.nextUrl.searchParams.get('announcement') === '1') return announcement(request);
  const context = await owner(request);
  if (!context) return NextResponse.json({ error: 'Business owner required' }, { status: 403 });
  const { db, organizationId } = context;
  const [{ data: merchant, error: merchantError }, { data: settings, error: settingsError },
    { data: tiers, error: tierError }, { data: privateOffer, error: privateError },
    { data: purchase, error: purchaseError }, { count, error: productError },
    { count: used, error: usedError }, { data: organization, error: organizationError },
    { data: customDeal, error: customError }, { data: privatePoster, error: posterError },
    { data: monthlyOffer, error: monthlyError }] = await Promise.all([
    db.from('merchants').select('state,custom_pricing').eq('organization_id', organizationId).order('created_at', { ascending: false }).limit(1).maybeSingle(),
    db.from('lifetime_offer_settings').select('closes_at,slot_cap').eq('id', true).single(),
    db.from('lifetime_offer_tiers').select('product_limit,cashier_limit,price_kobo,care_fee_kobo,ai_monthly_cap').order('product_limit'),
    db.from('private_subscription_offers').select('organization_id').eq('organization_id', organizationId).eq('is_active', true).maybeSingle(),
    db.from('lifetime_purchases').select('id,tier_product_limit,state,total_kobo,instalment_count,status,care_status,care_due_at,accepted_at').eq('organization_id', organizationId).in('status', ['pending','active']).maybeSingle(),
    db.from('products').select('id', { count: 'exact', head: true }).eq('organization_id', organizationId).is('merged_into', null),
    db.from('lifetime_purchases').select('id', { count: 'exact', head: true }).in('status', ['pending','active']),
    db.from('organizations').select('subscription_plan_id').eq('id', organizationId).single(),
    db.from('lifetime_custom_deals').select('product_limit,price_kobo,care_fee_kobo,instalment_count')
      .eq('organization_id', organizationId).eq('is_active', true).maybeSingle(),
    db.from('lifetime_private_posters').select('split_initial_kobo,split_monthly_kobo,split_product_limit,full_initial_kobo,full_instalments,full_product_limit,full_yearly_care_kobo,closes_at')
      .eq('organization_id', organizationId).eq('is_active', true).maybeSingle(),
    db.from('private_subscription_offers').select('monthly_price').eq('organization_id', organizationId)
      .eq('is_active', true).maybeSingle(),
  ]);
  if ([merchantError,settingsError,tierError,privateError,purchaseError,productError,usedError,organizationError,customError].some(Boolean)
    || (posterError && !['PGRST205', '42P01'].includes(posterError.code)) || monthlyError)
    return NextResponse.json({ error: 'Offer information is temporarily unavailable' }, { status: 503 });
  const state = normalizeOfferState(merchant?.state);
  if (purchase) {
    const { data: instalments, error } = await db.from('lifetime_instalments')
      .select('id,sequence,amount_kobo,due_at,paid_at,payment_method').eq('purchase_id', purchase.id).order('sequence');
    if (error) return NextResponse.json({ error: 'Payment status unavailable' }, { status: 503 });
    if (purchase.status === 'active') {
      const [{ data: upgrades, error: upgradeError }, { data: plan }] = await Promise.all([
        db.from('lifetime_upgrade_orders').select('id,target_product_limit,amount_kobo,status')
          .eq('purchase_id', purchase.id).eq('status', 'pending').limit(1),
        db.from('subscription_plans').select('name').eq('id', organization?.subscription_plan_id).maybeSingle(),
      ]);
      if (upgradeError) return NextResponse.json({ error: 'Upgrade status unavailable' }, { status: 503 });
      const canUpgrade = plan?.name?.toLowerCase() !== 'enterprise' && !customDeal;
      return NextResponse.json({ available: false, purchase, instalments,
        productCount: count, tiers: canUpgrade ? tiers : [], upgrade: upgrades?.[0] ?? null,
        termsVersion: LIFETIME_TERMS_VERSION });
    }
    return NextResponse.json({ available: false, purchase, instalments });
  }
  if (privatePoster && monthlyOffer && Number(monthlyOffer.monthly_price) === 45000
    && new Date(privatePoster.closes_at).getTime() > Date.now())
    return NextResponse.json({ available: false, privatePoster });
  if (!merchant?.state?.trim()) return NextResponse.json({ available: false, needsState: true });
  const { data: currentPlan } = organization?.subscription_plan_id
    ? await db.from('subscription_plans').select('name').eq('id', organization.subscription_plan_id).maybeSingle()
    : { data: null };
  if (!state || ((privateOffer || merchant.custom_pricing) && !customDeal) || currentPlan?.name?.toLowerCase() === 'enterprise'
    || !settings || new Date(settings.closes_at).getTime() <= Date.now()
    || (used ?? 0) >= settings.slot_cap || (count ?? 0) > Math.max(0, ...(tiers ?? []).map(tier => tier.product_limit))) return NextResponse.json({ available: false });
  const visibleTiers = customDeal
    ? tiers?.filter(item => item.product_limit === customDeal.product_limit)
      .map(item => ({ ...item, price_kobo: customDeal.price_kobo, care_fee_kobo: customDeal.care_fee_kobo }))
    : tiers;
  return NextResponse.json({ available: true, state, productCount: count, termsVersion: LIFETIME_TERMS_VERSION,
    instalmentOptions: customDeal ? [customDeal.instalment_count] : state === 'kano' ? [1,2] : [1,4], tiers: visibleTiers });
}

export async function POST(request: NextRequest) {
  if (!lifetimeOfferEnabled()) return NextResponse.json({ error: 'Offer unavailable' }, { status: 404 });
  const context = await owner(request);
  if (!context) return NextResponse.json({ error: 'Business owner required' }, { status: 403 });
  let body: { productLimit?: number; instalments?: number; termsVersion?: string; accepted?: boolean;
    upgradePurchaseId?: string };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid request' }, { status: 400 }); }
  if (body.accepted !== true || body.termsVersion !== LIFETIME_TERMS_VERSION
    || !Number.isInteger(body.productLimit) || (!body.upgradePurchaseId && !Number.isInteger(body.instalments)))
    return NextResponse.json({ error: 'Choose a tier and accept the current terms' }, { status: 400 });
  if (body.upgradePurchaseId) {
    if (!/^[0-9a-f-]{36}$/i.test(body.upgradePurchaseId))
      return NextResponse.json({ error: 'Invalid purchase' }, { status: 400 });
    const { data: purchase } = await context.db.from('lifetime_purchases').select('id').eq('id', body.upgradePurchaseId)
      .eq('organization_id', context.organizationId).eq('status', 'active').maybeSingle();
    if (!purchase) return NextResponse.json({ error: 'Purchase unavailable' }, { status: 404 });
    const { data, error } = await context.db.rpc('create_lifetime_upgrade', {
      p_purchase_id: purchase.id, p_actor: context.userId,
      p_target_limit: body.productLimit, p_terms_version: body.termsVersion,
    });
    if (error) return NextResponse.json({ error: 'Upgrade unavailable. Refresh and retry.' }, { status: 409 });
    return NextResponse.json({ upgradeId: data }, { status: 201 });
  }
  const { data, error } = await context.db.rpc('create_lifetime_purchase', {
    p_organization_id: context.organizationId, p_actor: context.userId,
    p_product_limit: body.productLimit, p_instalments: body.instalments, p_terms_version: body.termsVersion,
  });
  if (error) return NextResponse.json({ error: 'The offer could not be reserved. Refresh eligibility and retry.' }, { status: 409 });
  return NextResponse.json({ purchaseId: data }, { status: 201 });
}
