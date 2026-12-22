import { createClient } from '@supabase/supabase-js';
import { getZainpayConfig } from '@/lib/zainpay-config';
import { cardTokenFromVerifiedPayment, encryptCardToken, withoutCardToken } from './card-renewal';

export function paymentAdmin() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}
export interface CheckoutSnapshot {
  reference: string; amount_kobo: number; mode: string; zainbox_code: string; status: string;
  organization_id?: string; user_id?: string; plan_id?: string; billing_cycle?: string;
  renewal_consent?: boolean; is_automatic?: boolean; payer_mobile?: string | null; payer_email?: string | null;
}
/** v2 uses gross depositedAmount in kobo; never infer units or use the net amount. */
export function matchesCheckout(response: unknown, checkout: CheckoutSnapshot): boolean {
  if (!response || typeof response !== 'object') return false;
  const result = response as Record<string, unknown>;
  if (result.code !== '00' || !result.data || typeof result.data !== 'object') return false;
  const data = result.data as Record<string, unknown>;
  const amount = String(data.depositedAmount ?? '');
  return /^\d+$/.test(amount) && Number.isSafeInteger(Number(amount))
    && Number(amount) === Number(checkout.amount_kobo)
    && data.txnRef === checkout.reference && data.zainboxCode === checkout.zainbox_code
    && data.txnType === 'deposit';
}
export function checkoutUrl(response: unknown): string | null {
  if (!response || typeof response !== 'object') return null;
  const result = response as { code?: string; data?: string | { authorizationUrl?: string; paymentUrl?: string } };
  if (result.code !== '00') return null;
  const value = typeof result.data === 'string' ? result.data : result.data?.authorizationUrl ?? result.data?.paymentUrl;
  try {
    const url = new URL(value || '');
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}
export async function verifyCheckout(reference: string) {
  if (!/^TT-[0-9a-f-]{36}$/i.test(reference)) throw new Error('Invalid checkout reference');
  const admin = paymentAdmin();
  const { data: lifetime, error: lifetimeError } = await admin.from('lifetime_payment_checkouts')
    .select('reference,amount_kobo,mode,zainbox_code,status,instalment_id,upgrade_id').eq('reference', reference).maybeSingle();
  // The table may not exist until the feature-flagged migration is deployed.
  if (lifetimeError && !['PGRST205','42P01'].includes(lifetimeError.code))
    throw new Error('Checkout lookup unavailable');
  if (lifetime) {
    const checkout = lifetime as CheckoutSnapshot;
    const config = getZainpayConfig();
    if (checkout.mode !== config.mode || ![config.lifetimeZainbox, config.defaultZainbox || config.zainboxCode].filter(Boolean).includes(checkout.zainbox_code)
      || !config.publicKey) throw new Error('Checkout gateway configuration changed');
    if (checkout.status === 'paid') {
      const { data: item } = lifetime.upgrade_id
        ? await admin.from('lifetime_upgrade_orders').select('purchase_id').eq('id', lifetime.upgrade_id).single()
        : await admin.from('lifetime_instalments').select('purchase_id').eq('id', lifetime.instalment_id).single();
      const { data: purchase } = item ? await admin.from('lifetime_purchases').select('status').eq('id', item.purchase_id).single() : { data: null };
      return { verified: true, subscriptionActivated: purchase?.status === 'active', alreadyProcessed: true };
    }
    const response = await fetch(`${config.baseUrl}/virtual-account/wallet/deposit/verify/v2/${encodeURIComponent(reference)}`, {
      headers: { Authorization: `Bearer ${config.publicKey}` }, cache: 'no-store', signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new Error('Payment verification unavailable; retry shortly');
    const result: unknown = await response.json();
    if (!matchesCheckout(result, checkout)) return { verified: false, subscriptionActivated: false };
    if (config.mode === 'test') return { verified: true, subscriptionActivated: false, sandbox: true };
    const { data: completed, error } = await admin.rpc('finalize_lifetime_checkout', {
      p_reference: reference, p_amount_kobo: checkout.amount_kobo, p_provider_response: withoutCardToken(result),
    });
    if (error) throw new Error('Payment confirmed; lifetime update pending. Retry verification, do not pay again.');
    const { data: purchase } = await admin.from('lifetime_purchases').select('status').eq('id', completed.purchase_id).single();
    return { verified: true, subscriptionActivated: purchase?.status === 'active' };
  }
  const { data, error } = await admin.from('subscription_checkouts').select('*').eq('reference', reference).maybeSingle();
  if (error) throw new Error('Checkout lookup unavailable');
  if (!data) throw new Error('Checkout not found');
  const checkout = data as CheckoutSnapshot;
  const config = getZainpayConfig();
  if (checkout.mode !== config.mode || checkout.zainbox_code !== (config.defaultZainbox || config.zainboxCode) || !config.publicKey) throw new Error('Checkout gateway configuration changed');
  if (checkout.status === 'paid') return { verified: true, subscriptionActivated: true, alreadyProcessed: true };
  const response = await fetch(`${config.baseUrl}/virtual-account/wallet/deposit/verify/v2/${encodeURIComponent(reference)}`, {
    headers: { Authorization: `Bearer ${config.publicKey}` }, cache: 'no-store', signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error('Payment verification unavailable; retry shortly');
  const result: unknown = await response.json();
  if (!matchesCheckout(result, checkout)) return { verified: false, subscriptionActivated: false };
  if (config.mode === 'test') return { verified: true, subscriptionActivated: false, sandbox: true };
  const { error: saveError } = await admin.rpc('finalize_subscription_checkout', {
    p_reference: reference, p_amount_kobo: checkout.amount_kobo, p_provider_response: withoutCardToken(result),
  });
  if (saveError) throw new Error('Payment confirmed; activation pending. Retry verification, do not pay again.');
  let autoRenewEnabled = false;
  if (checkout.renewal_consent && !checkout.is_automatic) {
    const token = cardTokenFromVerifiedPayment(result);
    if (token && checkout.organization_id && checkout.user_id && checkout.plan_id && checkout.billing_cycle && checkout.payer_mobile && checkout.payer_email) {
      try {
        const encrypted = encryptCardToken(token);
        const { error: mandateError } = await admin.from('subscription_card_mandates').upsert({
          organization_id: checkout.organization_id, plan_id: checkout.plan_id,
          billing_cycle: checkout.billing_cycle, amount_kobo: checkout.amount_kobo,
          encrypted_token: encrypted, token_hint: null, mobile_number: checkout.payer_mobile,
          email_address: checkout.payer_email, zainbox_code: checkout.zainbox_code,
          mode: checkout.mode, status: 'active', consented_by: checkout.user_id,
          consented_at: new Date().toISOString(), pending_reference: null,
          charge_requested_at: null, last_error: null, updated_at: new Date().toISOString(),
        }, { onConflict: 'organization_id' });
        autoRenewEnabled = !mandateError;
      } catch (error) {
        console.error('[billing] Card renewal setup failed', error instanceof Error ? error.message : 'Unknown error');
      }
    }
  }
  return { verified: true, subscriptionActivated: true, autoRenewEnabled, renewalRequested: Boolean(checkout.renewal_consent && !checkout.is_automatic) };
}
