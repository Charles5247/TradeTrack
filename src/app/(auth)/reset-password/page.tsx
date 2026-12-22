"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AuthShell } from "@/components/layout/auth-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { createClient } from "@/lib/supabase/client";
import { resetPasswordSchema } from "@/lib/validations";

export default function ResetPasswordPage() {
  const router = useRouter();
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("Checking your reset link…");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");

  useEffect(() => {
    let active = true;
    const supabase = createClient();
    const hash = new URLSearchParams(window.location.hash.slice(1));
    const query = new URLSearchParams(window.location.search);
    const tokenHash = query.get("type") === "recovery" ? query.get("token_hash") : null;
    const code = query.get("code");
    const implicitToken = hash.get("type") === "recovery" ? hash.get("access_token") : null;
    const recoveryLink = Boolean(tokenHash || code || implicitToken);
    const linkError = hash.get("error_description") || query.get("error_description");
    if (linkError) {
      queueMicrotask(() => { if (active) setMessage("This reset link is invalid or expired. Request a new one."); });
      return;
    }
    let recovered = false;
    const markRecovered = () => {
      recovered = true;
      if (active) { setReady(true); setMessage(""); }
    };
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (active && event === "PASSWORD_RECOVERY" && session) {
        markRecovered();
      }
    });
    if (!recoveryLink) {
      queueMicrotask(() => { if (active && !recovered) setMessage("Open the reset link from your email to set a new password."); });
      return () => { active = false; subscription.unsubscribe(); };
    }
    const exchange = async () => {
      if (tokenHash) return supabase.auth.verifyOtp({ token_hash: tokenHash, type: "recovery" });
      // A previously signed-in account must never replace this link's recovery session.
      if (code) return supabase.auth.exchangeCodeForSession(code);
      const current = await supabase.auth.getSession();
      return current.data.session?.access_token === implicitToken
        ? current
        : { data: { session: null }, error: current.error };
    };
    void exchange().then(({ data, error }) => {
      if (active && data.session && !error) {
        markRecovered();
      } else if (active && !recovered) {
        setMessage("This reset link is invalid or expired. Request a new one.");
      }
    }).catch(() => {
      if (active && !recovered) setMessage("Could not verify this reset link. Check your connection and try again.");
    });
    return () => { active = false; subscription.unsubscribe(); };
  }, []);

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = resetPasswordSchema.safeParse({ password, confirmPassword });
    if (!parsed.success) {
      setMessage(parsed.error.issues[0]?.message || "Check your new password.");
      return;
    }
    setBusy(true);
    const supabase = createClient();
    const { error } = await supabase.auth.updateUser({ password: parsed.data.password });
    if (error) {
      setMessage(error.message || "Could not update your password. Request a new link.");
      setBusy(false);
      return;
    }
    await supabase.auth.signOut({ scope: 'local' });
    router.replace("/login?password-reset=success");
  }

  return <AuthShell variant="forgot">
    <h1 className="tt-head mb-3 text-3xl">Set a new password</h1>
    {message && <p role="status" className="mb-5 text-sm">{message}</p>}
    {ready && <form onSubmit={save} className="space-y-4">
      <div><Label htmlFor="new-password">New password</Label><Input id="new-password" type="password" autoComplete="new-password" minLength={8} value={password} onChange={event => setPassword(event.target.value)} required /></div>
      <div><Label htmlFor="confirm-password">Confirm new password</Label><Input id="confirm-password" type="password" autoComplete="new-password" minLength={8} value={confirmPassword} onChange={event => setConfirmPassword(event.target.value)} required /></div>
      <Button type="submit" className="w-full" disabled={busy}>{busy ? "Saving…" : "Save new password"}</Button>
    </form>}
    <Link href="/forgot-password" className="mt-5 inline-block text-sm underline">Request another reset link</Link>
  </AuthShell>;
}
