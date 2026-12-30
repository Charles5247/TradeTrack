"use client";
import { TranslatedText, useCopy } from '@/i18n/text';


import React, { Suspense, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Eye, EyeOff, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AuthShell } from "@/components/layout/auth-shell";
import { signupSchema, type SignupFormData } from "@/lib/validations";
import { createClient } from "@/lib/supabase/client";
import { INDUSTRIES } from '@/lib/industries';
import { NIGERIAN_STATES } from '@/lib/ai/local-price-contract';
import {
  saveOfflineAuthSession,
  saveRememberedLogin,
} from "@/lib/offline/auth-cache";

/**
 * Public self-serve signup page — reachable logged-out, no existing
 * account required. Every new self-serve account starts with a free
 * 30-day Business-plan trial; users choose a paid subscription afterward.
 *
 * After a successful signup, this page signs the new user straight in
 * client-side (same pattern as the login page: cache an offline auth
 * session, optionally remember credentials) and redirects to
 * /dashboard, rather than sending them back through /login separately.
 *
 * Re-skinned onto the shared <AuthShell> split-panel (see
 * design_files/auth.jsx's `Signup`) — form logic/fields unchanged.
 */
function SignupForm() {
  const copy = useCopy();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);

  const {
    register,
    control,
    setValue,
    handleSubmit,
    formState: { errors },
  } = useForm<SignupFormData>({
    resolver: zodResolver(signupSchema),
    defaultValues: { country: 'Nigeria' },
  });
  const country = useWatch({ control, name: 'country' });

  const onSubmit = async (data: SignupFormData) => {
    setIsLoading(true);
    try {
      const res = await fetch("/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          business_name: data.business_name,
          country: data.country,
          state: data.state,
          industry: data.industry,
          full_name: data.full_name,
          email: data.email,
          password: data.password,
          phone: data.phone,
          plan_id: searchParams.get("plan"),
        }),
      });
      const result = await res.json();

      if (!res.ok) {
        toast.error(result.error || "Signup failed. Please try again.");
        return;
      }

      // Sign the new user in immediately so they land on /dashboard with
      // an active session, instead of bouncing them back through /login.
      const supabase = createClient();
      const { error: signInError, data: authData } =
        await supabase.auth.signInWithPassword({
          email: data.email,
          password: data.password,
        });

      if (signInError) {
        // Account was created successfully even if the immediate sign-in
        // hiccups (e.g. flaky network right after signup) — send them to
        // /login instead of showing an error for something that actually
        // succeeded.
        toast.success("Account created! Please sign in.");
        router.push("/login");
        return;
      }

      const { data: profileData } = await supabase
        .from("users")
        .select("*")
        .eq("id", authData.user?.id)
        .single();
      const profile = (profileData ?? authData.user) as Record<
        string,
        unknown
      > | null;
      if (profile) {
        saveOfflineAuthSession(data.email, profile);
        await saveRememberedLogin(data.email, data.password, profile);
      }

      toast.success(
        result.plan?.name
          ? `Welcome to TracKasuwa! You're on the ${result.plan.name} plan.`
          : "Welcome to TracKasuwa!",
      );
      router.push("/dashboard");
      router.refresh();
    } catch {
      toast.error("Something went wrong. Please try again.");
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <AuthShell variant="signup">
      <div className="tt-eyebrow mb-2"><TranslatedText text={"Create your merchant"} /></div>
      <h1 className="tt-head text-3xl mb-2"><TranslatedText text={"Create your account"} /></h1>
      <p className="tt-muted text-sm mb-8">
        <TranslatedText text={"Create your account and start your free 30-day Business trial. No payment is required today."} />
      </p>

      <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="industry"><TranslatedText text="Business industry" /></Label>
          <select id="industry" {...register('industry')} disabled={isLoading} required className="min-h-11 w-full rounded-lg border border-input bg-background px-3 py-2" aria-describedby="industry-help">
            <option value="">{copy('Choose your industry')}</option>
            {INDUSTRIES.map(industry => <option key={industry.value} value={industry.value}>{copy(industry.label)}</option>)}
          </select>
          <p id="industry-help" className="text-xs text-muted-foreground">{copy('Your industry determines the tools in your workspace. Medical dispensing is being prepared for pilot use.')}</p>
          {errors.industry && <p role="alert" className="text-sm text-destructive">{copy(errors.industry.message ?? 'Choose your industry')}</p>}
        </div>
        <div className="space-y-2">
          <Label htmlFor="business_name"><TranslatedText text={"Business name"} /></Label>
          <Input
            id="business_name"
            placeholder={copy("e.g. Adaeze General Stores")}
            {...register("business_name")}
            error={errors.business_name?.message}
            disabled={isLoading}
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2"><Label htmlFor="country">Business country</Label><Input id="country" placeholder="Nigeria" {...register('country', { onChange: () => setValue('state', '') })} error={errors.country?.message} disabled={isLoading} /></div>
          <div className="space-y-2">
            <Label htmlFor="state">Business state / region</Label>
            {country?.trim().toLowerCase() === 'nigeria' ? (
              <select id="state" {...register('state')} disabled={isLoading} className="min-h-11 w-full rounded-lg border border-input bg-background px-3 py-2">
                <option value="">Choose a state or FCT</option>
                {NIGERIAN_STATES.map(state => <option key={state} value={state}>{state}</option>)}
              </select>
            ) : <Input id="state" placeholder="State or region" {...register('state')} disabled={isLoading} />}
            {errors.state && <p role="alert" className="text-sm text-destructive">{errors.state.message}</p>}
          </div>
        </div>
        <div className="space-y-2">
          <Label htmlFor="full_name"><TranslatedText text={"Your name"} /></Label>
          <Input
            id="full_name"
            placeholder={copy("e.g. Adaeze Okonkwo")}
            {...register("full_name")}
            error={errors.full_name?.message}
            disabled={isLoading}
          />
        </div>

        <div className="space-y-2">
          <Label htmlFor="email"><TranslatedText text={"Email"} /></Label>
          <Input
            id="email"
            type="email"
            placeholder="you@business.com"
            {...register("email")}
            error={errors.email?.message}
            disabled={isLoading}
          />
        </div>

        <div className="space-y-2">
          <Label htmlFor="phone"><TranslatedText text={"Phone number *"} /></Label>
          <Input
            id="phone"
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            required
            placeholder="080..."
            {...register("phone")}
            error={errors.phone?.message}
            disabled={isLoading}
          />
        </div>

        <div className="space-y-2">
          <Label htmlFor="password"><TranslatedText text={"Password"} /></Label>
          <Input
            id="password"
            type={showPassword ? "text" : "password"}
            placeholder={copy("At least 8 characters")}
            {...register("password")}
            error={errors.password?.message}
            disabled={isLoading}
            rightIcon={
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                className="p-0"
              >
                {showPassword ? (
                  <EyeOff className="h-4 w-4" strokeWidth={1.75} />
                ) : (
                  <Eye className="h-4 w-4" strokeWidth={1.75} />
                )}
              </button>
            }
          />
        </div>

        <div className="space-y-2">
          <Label htmlFor="confirmPassword"><TranslatedText text={"Confirm password"} /></Label>
          <Input
            id="confirmPassword"
            type={showPassword ? "text" : "password"}
            placeholder={copy("Re-enter your password")}
            {...register("confirmPassword")}
            error={errors.confirmPassword?.message}
            disabled={isLoading}
          />
        </div>

        <Button type="submit" size="lg" className="w-full" disabled={isLoading}>
          {isLoading ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin mr-2" /><TranslatedText text={"Creating account..."} /></>
          ) : (
            "Create account"
          )}
        </Button>
      </form>

      <p className="tt-muted text-center text-sm mt-6"><TranslatedText text={"Already have an account?"} />{" "}
        <a
          href="/login"
          className="font-semibold"
          style={{ color: "var(--c-primary)" }}
        ><TranslatedText text={"Sign in"} /></a>
      </p>
    </AuthShell>
  );
}

export default function SignupPage() {
  return (
    <Suspense fallback={null}>
      <SignupForm />
    </Suspense>
  );
}
