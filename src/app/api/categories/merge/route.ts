import { NextResponse } from 'next/server';
import { apiContext } from '@/lib/auth/api-context';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: Request) {
  try {
    const { db } = await apiContext(['business_owner', 'admin']);
    const body: unknown = await request.json();
    if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Choose two categories.' }, { status: 400 });
    const { sourceId, targetId } = body as Record<string, unknown>;
    if (typeof sourceId !== 'string' || typeof targetId !== 'string' ||
        !uuid.test(sourceId) || !uuid.test(targetId) || sourceId === targetId) {
      return NextResponse.json({ error: 'Choose two different categories.' }, { status: 400 });
    }
    const { data, error } = await db.rpc('merge_duplicate_categories', {
      p_source: sourceId, p_target: targetId,
    });
    if (error) {
      const detail = `${error.message} ${error.details || ''}`.toLowerCase();
      if (detail.includes('permission denied')) return NextResponse.json({ error: 'Only a business owner or admin can merge categories.' }, { status: 403 });
      if (detail.includes('only categories with the same name')) return NextResponse.json({ error: 'These category names do not match. Refresh Products and choose categories with the same name.' }, { status: 409 });
      if (detail.includes('unavailable or already merged')) return NextResponse.json({ error: 'One category has already been merged or is no longer available. Refresh Products and try again.' }, { status: 409 });
      if (detail.includes('use the category merge operation')) return NextResponse.json({ error: 'The database update for category merging is not active yet. Ask the platform owner to apply the latest Supabase migration.' }, { status: 503 });
      if (detail.includes('converted. sync or repair this device')) return NextResponse.json({ error: 'A converted yard product blocked the merge. Ask the platform owner to apply the latest Supabase migration, then try again.' }, { status: 503 });
      return NextResponse.json({ error: 'The merge could not be completed. Refresh Products and try again.' }, { status: 409 });
    }
    return NextResponse.json({ movedProducts: data });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    return NextResponse.json({ error: message === 'Sign in required' ? message : 'Permission denied' },
      { status: message === 'Sign in required' ? 401 : 403 });
  }
}
