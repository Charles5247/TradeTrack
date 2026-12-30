"use client";
import { useCopy } from '@/i18n/text';


import React, { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Plus,
  UserCheck,
  UserX,
  Key,
  MoreHorizontal,
  Trash2,
  Edit,
  AlertTriangle,
  ShieldCheck,
} from "lucide-react";
import { toast } from "sonner";
import { ErrorState } from '@/components/ui/error-state';
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { formatDateTime } from "@/lib/utils/format";
import { useAuthStore } from "@/store";
import type { User } from "@/types";
import { useI18n } from "@/i18n";
import { DiscountPolicySettings } from '@/components/users/discount-policy-settings';
import { isValidPhoneNumber } from '@/lib/utils/phone';

// ── API Helpers ───────────────────────────────────────────────

async function fetchUsers(): Promise<User[]> {
  const res = await fetch("/api/users");
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || "Failed to fetch users");
  }
  const { users } = await res.json();
  return users;
}

async function createUser(data: {
  email: string;
  full_name: string;
  role: string;
  phone: string;
  password: string;
}): Promise<User> {
  const res = await fetch("/api/users", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || "Failed to create user");
  return body.user;
}

async function inviteCoOwner(data: { email: string; full_name: string; phone: string }): Promise<User> {
  const res = await fetch('/api/users', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'invite_co_owner', ...data }) });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || 'Could not invite co-owner');
  return body.user;
}

async function updateUser(
  id: string,
  data: Record<string, unknown>,
): Promise<User> {
  const res = await fetch(`/api/users/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || "Failed to update user");
  return body.user;
}

async function deleteUser(id: string): Promise<void> {
  const res = await fetch(`/api/users/${id}`, { method: "DELETE" });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || "Failed to delete user");
  }
}

// ── Badge helpers ─────────────────────────────────────────────

function RoleBadge({ role }: { role: string }) {
  const map: Record<string, Parameters<typeof Badge>[0]["variant"]> = {
    platform_owner: "default",
    business_owner: "default",
    admin: "info",
    cashier: "outline",
  };
  return (
    <Badge variant={map[role] ?? "outline"} className="capitalize">
      {role.replace("_", " ")}
    </Badge>
  );
}

function StatusBadge({ status }: { status: string }) {
  return (
    <Badge
      variant={
        status === "active"
          ? "success"
          : status === "suspended"
            ? "destructive"
            : "warning"
      }
    >
      {status}
    </Badge>
  );
}

// ── Form state ────────────────────────────────────────────────

const defaultForm = {
  email: "",
  full_name: "",
  role: "cashier" as "platform_owner" | "business_owner" | "admin" | "cashier",
  phone: "",
  password: "",
};

// ── Main Component ────────────────────────────────────────────

export default function UsersPage() {
  const copy = useCopy();
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const { user: currentUser } = useAuthStore();

  // Dialog states
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [isOwnerInviteOpen, setIsOwnerInviteOpen] = useState(false);
  const [ownerInvite, setOwnerInvite] = useState({ full_name: '', email: '', phone: '' });
  const [editUser, setEditUser] = useState<User | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<User | null>(null);
  const [resetPwdUser, setResetPwdUser] = useState<User | null>(null);
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");

  // Form data
  const [formData, setFormData] = useState(defaultForm);
  const [editData, setEditData] = useState<Partial<User>>({});

  // Queries & mutations
  const { data: users = [], isLoading, error: pageError, refetch: retryPage } = useQuery({
    queryKey: ["users"],
    queryFn: fetchUsers,
    // platform_owner (TracKasuwa staff) no longer manages per-org users
    // through this screen — only a merchant's business_owner does. Scoping
    // the query to business_owner also prevents the repeated
    // `GET /api/users 500` calls that fired for platform_owner sessions
    // (the endpoint's org-scoped query fails for a cross-org user with no
    // organization_id).
    enabled: currentUser?.role === "business_owner",
  });
  const { data: hasPrivateOffer = false } = useQuery({
    queryKey: ['private-offer-access', currentUser?.id], enabled: currentUser?.role === 'business_owner',
    queryFn: async () => {
      const { data: { session } } = await (await import('@/lib/supabase/client')).createClient().auth.getSession();
      if (!session) return false;
      const response = await fetch('/api/subscriptions/private-offer', { headers: { Authorization: `Bearer ${session.access_token}` } });
      return response.ok && Boolean((await response.json()).offer);
    },
  });
  const inviteOwnerMutation = useMutation({
    mutationFn: inviteCoOwner,
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['users'] }); setIsOwnerInviteOpen(false); setOwnerInvite({ full_name: '', email: '', phone: '' }); toast.success('Co-owner invitation sent'); },
    onError: (e) => toast.error(e instanceof Error ? e.message : 'Could not invite co-owner'),
  });

  const createMutation = useMutation({
    mutationFn: createUser,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["users"] });
      setIsCreateOpen(false);
      setFormData(defaultForm);
      toast.success(t.common.success);
    },
    onError: (e) =>
      toast.error(e instanceof Error ? e.message : "Failed to create user"),
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, data }: { id: string; data: Record<string, unknown> }) =>
      updateUser(id, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["users"] });
      setEditUser(null);
      toast.success(t.common.success);
    },
    onError: (e) =>
      toast.error(e instanceof Error ? e.message : "Failed to update user"),
  });

  const deleteMutation = useMutation({
    mutationFn: deleteUser,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["users"] });
      setDeleteTarget(null);
      toast.success(t.common.success);
    },
    onError: (e) =>
      toast.error(e instanceof Error ? e.message : "Failed to delete user"),
  });

  const resetPwdMutation = useMutation({
    mutationFn: ({ id, password }: { id: string; password: string }) =>
      updateUser(id, { password }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["users"] });
      setResetPwdUser(null);
      setNewPassword("");
      setConfirmNewPassword("");
      toast.success(t.common.success);
    },
    onError: (e) =>
      toast.error(e instanceof Error ? e.message : "Failed to reset password"),
  });

  const statusMutation = useMutation({
    mutationFn: ({
      id,
      status,
    }: {
      id: string;
      status: "active" | "suspended";
    }) => updateUser(id, { status }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["users"] });
      toast.success(t.common.success);
    },
    onError: (e) =>
      toast.error(e instanceof Error ? e.message : "Failed to update status"),
  });

  // Guard: business_owner (own org) only — platform_owner no longer manages
  // per-org users through this screen.
  if (currentUser?.role !== "business_owner") {
    return (
      <div className="flex flex-col items-center justify-center h-64 gap-4">
        <ShieldCheck className="h-12 w-12 text-muted-foreground" strokeWidth={1.75} />
        <div className="text-center">
          <p className="font-medium">{t.users.access_denied}</p>
          <p className="text-sm text-muted-foreground">
            {t.users.access_denied_desc}
          </p>
        </div>
      </div>
    );
  }

  // ── Render ────────────────────────────────────────────────

  return (
    <div className="min-w-0 space-y-6">
      {pageError && <ErrorState title={copy("Could not load this page")} body={pageError.message} onRetry={() => retryPage()} />}
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="tt-page-title">{t.users.title}</h1>
          <p className="tt-muted text-sm">
            {t.users.subtitle.replace("{count}", String(users.length))}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">{hasPrivateOffer && users.filter(u => u.role === 'business_owner').length < 2 && <Button variant="outline" onClick={() => setIsOwnerInviteOpen(true)}>Invite co-owner</Button>}<Button onClick={() => setIsCreateOpen(true)}>
          <Plus className="h-4 w-4 mr-2" strokeWidth={1.75} />
          {t.users.add_user}
        </Button></div>
      </div>

      <DiscountPolicySettings />
      <Dialog open={isOwnerInviteOpen} onOpenChange={setIsOwnerInviteOpen}><DialogContent><DialogHeader><DialogTitle>Invite a second business owner</DialogTitle><DialogDescription>The co-owner will have access to all branches and will choose their own password through an email invitation.</DialogDescription></DialogHeader><div className="space-y-3"><div><Label htmlFor="co-owner-name">Full name *</Label><Input id="co-owner-name" value={ownerInvite.full_name} onChange={e => setOwnerInvite({ ...ownerInvite, full_name: e.target.value })} /></div><div><Label htmlFor="co-owner-email">Email *</Label><Input id="co-owner-email" type="email" value={ownerInvite.email} onChange={e => setOwnerInvite({ ...ownerInvite, email: e.target.value })} /></div><div><Label htmlFor="co-owner-phone">Phone number *</Label><Input id="co-owner-phone" type="tel" inputMode="tel" autoComplete="tel" required value={ownerInvite.phone} onChange={e => setOwnerInvite({ ...ownerInvite, phone: e.target.value })} /></div><Button disabled={inviteOwnerMutation.isPending || !ownerInvite.full_name.trim() || !ownerInvite.email.trim() || !isValidPhoneNumber(ownerInvite.phone)} onClick={() => inviteOwnerMutation.mutate(ownerInvite)}>Send invitation</Button></div></DialogContent></Dialog>

      {/* Table */}
      <Card>
        <CardContent className="min-w-0 overflow-hidden p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t.users.title.split(" ")[0]}</TableHead>
                <TableHead>{t.users.role}</TableHead>
                <TableHead>{t.users.phone}</TableHead>
                <TableHead>{t.users.status}</TableHead>
                <TableHead>{t.users.last_login}</TableHead>
                <TableHead>{t.users.joined}</TableHead>
                <TableHead className="text-right">{t.users.actions}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {isLoading ? (
                [...Array(4)].map((_, i) => (
                  <TableRow key={i}>
                    {[...Array(7)].map((_, j) => (
                      <TableCell key={j}>
                        <Skeleton className="h-4 w-full" />
                      </TableCell>
                    ))}
                  </TableRow>
                ))
              ) : users.length === 0 ? (
                <TableRow>
                  <TableCell
                    colSpan={7}
                    className="text-center text-muted-foreground py-12"
                  >
                    {t.users.no_users_desc}
                  </TableCell>
                </TableRow>
              ) : (
                users.map((u) => (
                  <TableRow key={u.id}>
                    <TableCell>
                      <div className="flex items-center gap-3">
                        <div className="w-8 h-8 rounded-full bg-primary/10 flex items-center justify-center shrink-0">
                          <span className="text-xs font-semibold text-primary">
                            {u.full_name?.charAt(0)?.toUpperCase()}
                          </span>
                        </div>
                        <div>
                          <p className="font-medium text-sm">{u.full_name}</p>
                          <p className="text-xs text-muted-foreground">
                            {u.email}
                          </p>
                        </div>
                      </div>
                    </TableCell>
                    <TableCell>
                      <RoleBadge role={u.role} />
                    </TableCell>
                    <TableCell className="text-sm">{u.phone || "—"}</TableCell>
                    <TableCell>
                      <StatusBadge status={u.status} />
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {u.last_login
                        ? formatDateTime(u.last_login)
                        : t.users.never}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {formatDateTime(u.created_at)}
                    </TableCell>
                    <TableCell className="text-right">
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="ghost" size="icon-sm">
                            <MoreHorizontal className="h-4 w-4" strokeWidth={1.75} />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem
                            onClick={() => {
                              setEditUser(u);
                              setEditData({
                                full_name: u.full_name,
                                phone: u.phone,
                                role: u.role,
                                can_give_discounts: u.can_give_discounts,
                                max_discount_percent: u.max_discount_percent,
                              });
                            }}
                          >
                            <Edit className="h-4 w-4 mr-2" strokeWidth={1.75} />
                            {t.users.edit}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onClick={() => {
                              setResetPwdUser(u);
                              setNewPassword("");
                              setConfirmNewPassword("");
                            }}
                          >
                            <Key className="h-4 w-4 mr-2" strokeWidth={1.75} />
                            {t.users.reset_password}
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          {u.status === "active" ? (
                            <DropdownMenuItem
                              className="text-[var(--c-warn)]"
                              onClick={() =>
                                statusMutation.mutate({
                                  id: u.id,
                                  status: "suspended",
                                })
                              }
                            >
                              <UserX className="h-4 w-4 mr-2" strokeWidth={1.75} />
                              {t.users.suspend_user}
                            </DropdownMenuItem>
                          ) : (
                            <DropdownMenuItem
                              className="text-[var(--c-success)]"
                              onClick={() =>
                                statusMutation.mutate({
                                  id: u.id,
                                  status: "active",
                                })
                              }
                            >
                              <UserCheck className="h-4 w-4 mr-2" strokeWidth={1.75} />
                              {t.users.activate_user}
                            </DropdownMenuItem>
                          )}
                          <DropdownMenuSeparator />
                          {u.id !== currentUser?.id && (
                            <DropdownMenuItem
                              className="text-destructive"
                              onClick={() => setDeleteTarget(u)}
                            >
                              <Trash2 className="h-4 w-4 mr-2" strokeWidth={1.75} />
                              {t.users.delete}
                            </DropdownMenuItem>
                          )}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {/* ── Create User Dialog ─────────────────────────────── */}
      <Dialog open={isCreateOpen} onOpenChange={setIsCreateOpen}>
        <DialogContent className="max-w-md w-[calc(100%-2rem)] max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t.users.create_dialog_title}</DialogTitle>
            <DialogDescription>{t.users.create_dialog_desc}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 pt-2">
            <div className="space-y-2">
              <Label>{t.users.full_name} *</Label>
              <Input
                value={formData.full_name}
                onChange={(e) =>
                  setFormData({ ...formData, full_name: e.target.value })
                }
                placeholder={copy("John Doe")}
              />
            </div>
            <div className="space-y-2">
              <Label>{t.users.email} *</Label>
              <Input
                type="email"
                value={formData.email}
                onChange={(e) =>
                  setFormData({ ...formData, email: e.target.value })
                }
                placeholder="user@example.com"
              />
            </div>
            <div className="space-y-2">
              <Label>{t.users.phone} *</Label>
              <Input
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                required
                value={formData.phone}
                onChange={(e) =>
                  setFormData({ ...formData, phone: e.target.value })
                }
                placeholder="+234 800 000 0000"
              />
            </div>
            <div className="space-y-2">
              <Label>{t.users.role} *</Label>
              <Select
                value={formData.role}
                onValueChange={(v) =>
                  setFormData({ ...formData, role: v as typeof formData.role })
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="cashier">{t.users.cashier}</SelectItem>
                  <SelectItem value="admin">{t.users.admin}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>{t.users.password} *</Label>
              <Input
                type="password"
                value={formData.password}
                onChange={(e) =>
                  setFormData({ ...formData, password: e.target.value })
                }
                placeholder={copy("Min. 8 characters")}
              />
            </div>
            <div className="flex gap-3 pt-2">
              <Button
                variant="outline"
                className="flex-1"
                onClick={() => setIsCreateOpen(false)}
              >
                {t.users.cancel}
              </Button>
              <Button
                className="flex-1"
                disabled={createMutation.isPending}
                loading={createMutation.isPending}
                onClick={() => {
                  if (
                    !formData.email ||
                    !formData.full_name ||
                    !formData.password || !isValidPhoneNumber(formData.phone)
                  ) {
                    toast.error(!isValidPhoneNumber(formData.phone) ? 'Enter a valid phone number' : t.users.fill_required);
                    return;
                  }
                  createMutation.mutate(formData);
                }}
              >
                {t.users.create_user}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* ── Edit User Dialog ───────────────────────────────── */}
      <Dialog open={!!editUser} onOpenChange={(o) => !o && setEditUser(null)}>
        <DialogContent className="max-w-md w-[calc(100%-2rem)] max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t.users.edit_dialog_title}</DialogTitle>
            <DialogDescription>{t.users.edit_dialog_desc}</DialogDescription>
          </DialogHeader>
          {editUser && (
            <div className="space-y-4 pt-2">
              <div className="space-y-2">
                <Label>{t.users.full_name}</Label>
                <Input
                  value={editData.full_name ?? ""}
                  onChange={(e) =>
                    setEditData({ ...editData, full_name: e.target.value })
                  }
                />
              </div>
              <div className="space-y-2">
                <Label>{t.users.phone} *</Label>
                <Input
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel"
                  required
                  value={editData.phone ?? ""}
                  onChange={(e) =>
                    setEditData({ ...editData, phone: e.target.value })
                  }
                />
              </div>
              <div className="space-y-2">
                <Label>{t.users.role}</Label>
                <Select
                  value={editData.role ?? editUser.role}
                  onValueChange={(v) =>
                    setEditData({ ...editData, role: v as User["role"] })
                  }
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="cashier">{t.users.cashier}</SelectItem>
                    <SelectItem value="admin">{t.users.admin}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <label className="flex min-h-11 items-center gap-3 rounded-lg border p-3"><input type="checkbox" checked={Boolean(editData.can_give_discounts)} onChange={event => setEditData({ ...editData, can_give_discounts: event.target.checked })} /><span><span className="block font-medium">{copy('Can give discounts')}</span><span className="text-xs text-muted-foreground">{copy('Permission is off by default and takes effect immediately.')}</span></span></label>
              {editData.can_give_discounts && <div className="space-y-2"><Label>{copy('Maximum discount percent')}</Label><Input type="number" min="0" max="100" step="0.01" value={editData.max_discount_percent ?? ''} onChange={event => setEditData({ ...editData, max_discount_percent: Number(event.target.value) })} /></div>}
              <div className="flex gap-3 pt-2">
                <Button
                  variant="outline"
                  className="flex-1"
                  onClick={() => setEditUser(null)}
                >
                  {t.users.cancel}
                </Button>
                <Button
                  className="flex-1"
                  disabled={updateMutation.isPending || !isValidPhoneNumber(editData.phone)}
                  loading={updateMutation.isPending}
                  onClick={() =>
                    updateMutation.mutate({
                      id: editUser.id,
                      data: editData as Record<string, unknown>,
                    })
                  }
                >
                  {t.users.save_changes}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* ── Reset Password Dialog ──────────────────────────── */}
      <Dialog
        open={!!resetPwdUser}
        onOpenChange={(o) => !o && setResetPwdUser(null)}
      >
        <DialogContent className="max-w-md w-[calc(100%-2rem)] max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t.users.reset_password_title}</DialogTitle>
            <DialogDescription>{t.users.reset_password_desc}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 pt-2">
            <div className="space-y-2">
              <Label>{t.users.new_password}</Label>
              <Input
                type="password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder={copy("Min. 8 characters")}
              />
            </div>
            <div className="space-y-2">
              <Label>{t.users.confirm_password}</Label>
              <Input
                type="password"
                value={confirmNewPassword}
                onChange={(e) => setConfirmNewPassword(e.target.value)}
                placeholder={copy("Repeat password")}
                error={
                  confirmNewPassword && newPassword !== confirmNewPassword
                    ? t.users.passwords_do_not_match
                    : undefined
                }
              />
            </div>
            <div className="flex gap-3 pt-2">
              <Button
                variant="outline"
                className="flex-1"
                onClick={() => setResetPwdUser(null)}
              >
                {t.users.cancel}
              </Button>
              <Button
                className="flex-1"
                disabled={resetPwdMutation.isPending}
                loading={resetPwdMutation.isPending}
                onClick={() => {
                  if (!newPassword || newPassword.length < 8) {
                    toast.error(t.users.password_min_length);
                    return;
                  }
                  if (newPassword !== confirmNewPassword) {
                    toast.error(t.users.passwords_do_not_match);
                    return;
                  }
                  resetPwdMutation.mutate({
                    id: resetPwdUser!.id,
                    password: newPassword,
                  });
                }}
              >
                {t.users.reset_password}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* ── Delete Confirmation Dialog ─────────────────────── */}
      <Dialog
        open={!!deleteTarget}
        onOpenChange={(o) => !o && setDeleteTarget(null)}
      >
        <DialogContent className="max-w-md w-[calc(100%-2rem)] max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-destructive">
              <AlertTriangle className="h-5 w-5" strokeWidth={1.75} />
              {t.users.delete_title}
            </DialogTitle>
            <DialogDescription>{t.users.delete_warning}</DialogDescription>
          </DialogHeader>
          <div className="flex gap-3 pt-2">
            <Button
              variant="outline"
              className="flex-1"
              onClick={() => setDeleteTarget(null)}
            >
              {t.users.cancel}
            </Button>
            <Button
              variant="destructive"
              className="flex-1"
              disabled={deleteMutation.isPending}
              loading={deleteMutation.isPending}
              onClick={() => deleteMutation.mutate(deleteTarget!.id)}
            >
              {t.users.delete_user}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
