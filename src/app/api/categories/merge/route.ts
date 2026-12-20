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
    if (error) return NextResponse.json({ error: 'Merge failed. Check that both categories have the same name and belong to your business.' }, { status: 409 });
    return NextResponse.json({ movedProducts: data });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    return NextResponse.json({ error: message === 'Sign in required' ? message : 'Permission denied' },
      { status: message === 'Sign in required' ? 401 : 403 });
  }
}
