'use server';

import { withTimeout, AUTH_CHECK_TIMEOUT_MS } from "@/lib/utils/timeout";
import { createClient } from '@/lib/supabase/server';
import { redirect } from 'next/navigation';
import type { User } from '@/types';

export async function getSession() {
  const supabase = await createClient();
  if (!supabase) return null;

  const { data: { user }, error } = await withTimeout(supabase.auth.getUser(), AUTH_CHECK_TIMEOUT_MS);
  if (error || !user) return null;
  return user;
}

export async function getCurrentUser(): Promise<User | null> {
  const supabase = await createClient();
  if (!supabase) return null;

  const { data: { user } } = await withTimeout(supabase.auth.getUser(), AUTH_CHECK_TIMEOUT_MS);
  if (!user) return null;

  const { data } = await supabase
    .from('users')
    .select('*')
    .eq('id', user.id)
    .single();

  return data as User | null;
}

export async function requireAuth(): Promise<User> {
  const user = await getCurrentUser();
  if (!user) redirect('/login');
  return user;
}

export async function requireRole(roles: string[]): Promise<User> {
  const user = await requireAuth();
  if (!roles.includes(user.role)) redirect('/dashboard');
  return user;
}

export async function signIn(email: string, password: string) {
  const supabase = await createClient();
  if (!supabase) return { data: { user: null }, error: new Error('Supabase is not configured') };
  return supabase.auth.signInWithPassword({ email, password });
}

export async function signOut() {
  const supabase = await createClient();
  if (supabase) {
    await supabase.auth.signOut({ scope: 'local' });
  }
  redirect('/login');
}

export async function resetPassword(email: string) {
  const supabase = await createClient();
  if (!supabase) return { data: {}, error: new Error('Supabase is not configured') };
  return supabase.auth.resetPasswordForEmail(email, {
    redirectTo: "https://www.trackasuwa.com/reset-password",
  });
}

export async function updatePassword(password: string) {
  const supabase = await createClient();
  if (!supabase) return { data: {}, error: new Error('Supabase is not configured') };
  return supabase.auth.updateUser({ password });
}
