import { createClient } from '@supabase/supabase-js';
import { NextRequest, NextResponse } from 'next/server';
import type { Database } from '@/lib/supabase/types';
import { NIGERIAN_STATES } from '@/lib/ai/local-price-contract';

function serviceClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createClient<Database>(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

type OwnerResult =
  | { authorized: true; db: NonNullable<ReturnType<typeof serviceClient>>; organizationId: string }
  | { authorized: false; response: NextResponse };

async function getBusinessOwner(request: NextRequest): Promise<OwnerResult> {
  const token = request.headers.get('authorization')?.match(/^Bearer (.+)$/)?.[1];
  if (!token) return { authorized: false, response: NextResponse.json({ error: 'Sign in required' }, { status: 401 }) };

  const db = serviceClient();
  if (!db) return { authorized: false, response: NextResponse.json({ error: 'Location service unavailable' }, { status: 503 }) };

  const { data: { user }, error: authError } = await db.auth.getUser(token);
  if (authError || !user) return { authorized: false, response: NextResponse.json({ error: 'Sign in required' }, { status: 401 }) };

  const { data: profile, error: profileError } = await db.from('users')
    .select('organization_id,role,status').eq('id', user.id).maybeSingle();
  if (profileError) return { authorized: false, response: NextResponse.json({ error: 'Unable to check business access' }, { status: 503 }) };
  if (!profile?.organization_id || profile.role !== 'business_owner' || profile.status !== 'active')
    return { authorized: false, response: NextResponse.json({ error: 'Only the active business owner can update the business location' }, { status: 403 }) };

  return { authorized: true, db, organizationId: profile.organization_id };
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const owner = await getBusinessOwner(request);
  if (!owner.authorized) return owner.response;

  const { data: merchant, error } = await owner.db.from('merchants')
    .select('id,state,state_confirmed_at').eq('organization_id', owner.organizationId)
    .order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (error) return NextResponse.json({ error: 'Unable to check the business location' }, { status: 503 });
  if (!merchant) return NextResponse.json({ error: 'Business profile unavailable. Contact support.' }, { status: 404 });

  return NextResponse.json({
    required: !merchant.state_confirmed_at || !merchant.state?.trim(),
    state: merchant.state,
  }, {
    headers: { 'Cache-Control': 'no-store' },
  });
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const owner = await getBusinessOwner(request);
  if (!owner.authorized) return owner.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Choose your business state' }, { status: 400 });
  }
  const requestedState = body && typeof body === 'object' && 'state' in body
    ? body.state : undefined;
  if (typeof requestedState !== 'string') {
    return NextResponse.json({ error: 'Choose your business state' }, { status: 400 });
  }
  const state = NIGERIAN_STATES.find(value => value.toLowerCase() === requestedState.trim().toLowerCase());
  if (!state) return NextResponse.json({ error: 'Choose a valid Nigerian state or FCT' }, { status: 400 });

  const { data: merchant, error: lookupError } = await owner.db.from('merchants')
    .select('id,state,state_confirmed_at').eq('organization_id', owner.organizationId)
    .order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (lookupError) return NextResponse.json({ error: 'Unable to save the business location' }, { status: 503 });
  if (!merchant) return NextResponse.json({ error: 'Business profile unavailable. Contact support.' }, { status: 404 });
  if (merchant.state_confirmed_at && merchant.state?.trim())
    return NextResponse.json({ required: false });

  let update = owner.db.from('merchants').update({
    state,
    state_confirmed_at: new Date().toISOString(),
  })
    .eq('id', merchant.id).eq('organization_id', owner.organizationId);
  update = merchant.state_confirmed_at === null
    ? update.is('state_confirmed_at', null)
    : update.eq('state_confirmed_at', merchant.state_confirmed_at);
  update = merchant.state === null ? update.is('state', null) : update.eq('state', merchant.state);
  const { data: saved, error: saveError } = await update.select('id').maybeSingle();
  if (saveError) return NextResponse.json({ error: 'Unable to save the business location. Try again.' }, { status: 503 });
  if (!saved) return NextResponse.json({ error: 'The business location changed. Refresh and try again.' }, { status: 409 });

  return NextResponse.json({ required: false });
}
