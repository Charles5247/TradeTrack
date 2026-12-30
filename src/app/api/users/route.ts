/**
 * TracKasuwa - User Management API Routes
 * POST   /api/users   - Create a new user.
 *                        - platform_owner: may create any role (cross-org).
 *                        - business_owner: may only create admin/cashier
 *                          users scoped to their OWN organization_id (no
 *                          self-elevation, cannot create business_owner or
 *                          platform_owner accounts).
 * GET    /api/users   - List all users for the organization (business_owner only)
 */

import { withTimeout, AUTH_CHECK_TIMEOUT_MS } from "@/lib/utils/timeout";
import { createClient as createRequestClient } from "@/lib/supabase/server";
import { NextRequest, NextResponse } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { createClient as createServiceClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import type { Database } from "@/lib/supabase/types";
import { isValidPhoneNumber } from "@/lib/utils/phone";

type UserRow = Database["public"]["Tables"]["users"]["Row"];

async function getAuthenticatedUser(): Promise<UserRow | null> {
  const cookieStore = await cookies();
  const supabase = createServerClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll: () => cookieStore.getAll(),
        setAll: () => {},
      },
    },
  );

  const {
    data: { user },
    error,
  } = await withTimeout(supabase.auth.getUser(), AUTH_CHECK_TIMEOUT_MS);
  if (error || !user) return null;

  const { data: profile } = await supabase
    .from("users")
    .select("*")
    .eq("id", user.id)
    .single();

  return profile;
}

function getServiceClient() {
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) {
    throw new Error(
      "SUPABASE_SERVICE_ROLE_KEY is not configured. " +
        "Add it to your environment variables to enable user management.",
    );
  }
  return createServiceClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    serviceKey,
    { auth: { autoRefreshToken: false, persistSession: false } },
  );
}

// ── POST /api/users ───────────────────────────────────────────

export async function POST(request: NextRequest) {
  try {
    const currentUser = await getAuthenticatedUser();
    if (!currentUser) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const isPlatformOwner = currentUser.role === "platform_owner";
    const isBusinessOwner = currentUser.role === "business_owner";
    if (!isPlatformOwner && !isBusinessOwner) {
      return NextResponse.json(
        {
          error:
            "Forbidden: Only Business Owners and Platform Owners can create users",
        },
        { status: 403 },
      );
    }

    const body = await request.json();
    if (body.action === "invite_co_owner") {
      if (!isBusinessOwner || currentUser.status !== "active" || !currentUser.organization_id)
        return NextResponse.json({ error: "Only an active business owner can invite a co-owner" }, { status: 403 });
      const email = String(body.email || "").trim().toLowerCase();
      const fullName = String(body.full_name || "").trim();
      const phone = typeof body.phone === "string" ? body.phone.trim() : "";
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !fullName || fullName.length > 120 || !isValidPhoneNumber(phone))
        return NextResponse.json({ error: "Enter the co-owner's name, valid email, and valid phone number" }, { status: 400 });
      const serviceSupabase = getServiceClient();
      const { data: offer } = await serviceSupabase.from("private_subscription_offers")
        .select("organization_id").eq("organization_id", currentUser.organization_id).eq("is_active", true).maybeSingle();
      if (!offer) return NextResponse.json({ error: "Co-owner invitations are not enabled for this organization" }, { status: 403 });
      const { count, error: countError } = await serviceSupabase.from("users")
        .select("id", { count: "exact", head: true }).eq("organization_id", currentUser.organization_id).eq("role", "business_owner");
      if (countError) throw countError;
      if ((count ?? 0) >= 2) return NextResponse.json({ error: "This agreement already has two business owners" }, { status: 409 });
      const { data: existing } = await serviceSupabase.from("users").select("id").eq("email", email).maybeSingle();
      if (existing) return NextResponse.json({ error: "This email already has an account" }, { status: 409 });
      const { data: invite, error: inviteError } = await serviceSupabase.auth.admin.inviteUserByEmail(email, {
        data: { full_name: fullName, phone },
        redirectTo: new URL("/change-password", process.env.NEXT_PUBLIC_APP_URL!).href,
      });
      if (inviteError || !invite.user) return NextResponse.json({ error: inviteError?.message || "Could not send invitation" }, { status: 503 });
      const { data: profile, error: insertError } = await serviceSupabase.from("users").insert({
        id: invite.user.id, email, full_name: fullName, role: "business_owner",
        phone, organization_id: currentUser.organization_id, status: "active", settings: {}, must_change_password: true,
      }).select("*").single();
      if (insertError) {
        await serviceSupabase.auth.admin.deleteUser(invite.user.id);
        return NextResponse.json({ error: "Invitation could not be completed. Please retry." }, { status: 503 });
      }
      await serviceSupabase.from("audit_logs").insert({
        organization_id: currentUser.organization_id, user_id: currentUser.id,
        action: "INVITE_CO_OWNER", resource_type: "user", resource_id: invite.user.id,
        new_values: { email, full_name: fullName, phone, role: "business_owner" },
      });
      return NextResponse.json({ user: profile }, { status: 201 });
    }
    if (body.action === "import_invites") {
      if (!isBusinessOwner || currentUser.status !== "active" || body.confirm !== true || !currentUser.organization_id) return NextResponse.json({ error: "Owner confirmation required" }, { status: 403 });
      const requestDb = await createRequestClient();
      if (!requestDb) throw new Error("Service unavailable");
      const { error: batchError } = await (requestDb as any).from("import_batches").upsert({ id: body.batch_id, organization_id: currentUser.organization_id, kind: "staff_invites", created_by: currentUser.id, summary: body.summary || {} }, { onConflict: "id", ignoreDuplicates: true });
      if (batchError) throw batchError;
      const { data, error } = await (requestDb as any).rpc("apply_import_chunk", { batch: body.batch_id, import_rows: body.rows, duplicate_mode: body.mode, warehouse: null });
      if (error) throw error;
      return NextResponse.json(data);
    }
    const { email, full_name, role, phone, password, organization_id } =
      body as Record<string, string>;

    if (!email || !full_name || !role || !phone || !password) {
      return NextResponse.json(
        { error: "Missing required fields: email, full_name, role, phone, password" },
        { status: 400 },
      );
    }
    if (typeof phone !== "string" || !isValidPhoneNumber(phone)) {
      return NextResponse.json({ error: "Enter a valid phone number" }, { status: 400 });
    }
    if (password.length < 8) {
      return NextResponse.json(
        { error: "Password must be at least 8 characters" },
        { status: 400 },
      );
    }
    if (
      !["platform_owner", "business_owner", "admin", "cashier"].includes(role)
    ) {
      return NextResponse.json({ error: "Invalid role" }, { status: 400 });
    }

    // A business_owner is confined to their own org and may never create
    // (or escalate a user into) a business_owner/platform_owner account —
    // that would be a privilege-escalation / cross-tenant leak.
    if (isBusinessOwner) {
      if (role === "business_owner" || role === "platform_owner") {
        return NextResponse.json(
          {
            error:
              "Forbidden: Business Owners can only create admin or cashier users",
          },
          { status: 403 },
        );
      }
      if (organization_id && organization_id !== currentUser.organization_id) {
        return NextResponse.json(
          {
            error:
              "Forbidden: Cannot create users outside your own organization",
          },
          { status: 403 },
        );
      }
    }

    const serviceSupabase = getServiceClient();
    const orgId = isBusinessOwner
      ? currentUser.organization_id || ""
      : organization_id || currentUser.organization_id || "";

    // 1. Create auth user
    const { data: authData, error: authErr } =
      await serviceSupabase.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: { full_name, role },
      });

    if (authErr) {
      return NextResponse.json({ error: authErr.message }, { status: 400 });
    }

    // 2. Create profile in users table
    const { data: profile, error: profileErr } = await serviceSupabase
      .from("users")
      .insert({
        id: authData.user.id,
        email,
        full_name,
        role: role as UserRow["role"],
        phone: phone.trim(),
        organization_id: orgId,
        status: "active" as UserRow["status"],
        settings: {},
      })
      .select("*")
      .single();

    if (profileErr) {
      // Rollback auth user
      await serviceSupabase.auth.admin
        .deleteUser(authData.user.id)
        .catch(() => {});
      return NextResponse.json({ error: profileErr.message }, { status: 500 });
    }

    // 3. Audit log (best-effort)
    if (orgId) {
      try {
        await serviceSupabase.from("audit_logs").insert({
          organization_id: orgId,
          user_id: currentUser.id,
          action: "CREATE_USER",
          resource_type: "user",
          resource_id: authData.user.id,
          new_values: { email, full_name, role },
        });
      } catch {
        // Ignore audit errors
      }
    }

    return NextResponse.json({ user: profile }, { status: 201 });
  } catch (err) {
    console.error("[POST /api/users]", err);
    const message =
      err instanceof Error ? err.message : "Internal server error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

// ── GET /api/users ────────────────────────────────────────────

export async function GET() {
  try {
    const currentUser = await getAuthenticatedUser();
    if (!currentUser) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Only a merchant's business_owner lists users through this endpoint.
    // platform_owner (TracKasuwa staff, cross-org) has no Users screen and
    // no organization_id — the org-scoped query below would otherwise fail
    // with a 500 for them (organization_id = '' matches nothing and the
    // service-role query errors on the empty filter).
    if (currentUser.role !== "business_owner") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const serviceSupabase = getServiceClient();
    const { data: users, error } = await serviceSupabase
      .from("users")
      .select("*")
      .eq("organization_id", currentUser.organization_id ?? "")
      .order("created_at", { ascending: false });

    if (error) throw error;

    return NextResponse.json({ users });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Internal server error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
