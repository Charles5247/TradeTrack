"use client";
import { TranslatedLabel, TranslatedText, useCopy } from '@/i18n/text';


import React, { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ChevronDown, ChevronLeft, ChevronRight, Store, Shield, LogOut } from "lucide-react";
import { cn } from "@/lib/utils/cn";
import { useUIStore, useAuthStore, useNotificationStore } from "@/store";
import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";
import { useOrganization } from "@/components/shared/organization-provider";
import { Logo } from "@/components/layout/logo";
import { getMobileNavGroups, getNavGroupsForRole } from "@/components/layout/nav-config";
import { isPosRoute } from "@/lib/utils/route-mode";
import type { UserRole } from "@/types";
import { useAndroidUpdate } from '@/lib/downloads/use-android-update';
import { createClient } from '@/lib/supabase/client';
import { OPTIONAL_FEATURES, featureForPath, isFeatureHidden, type FeatureUsage } from '@/lib/navigation/optional-features';

/**
 * Rebuilt per README §6.3 / design_files/shell.jsx's `Sidebar` +
 * `NAV_GROUPS_BO` / `NAV_GROUPS_PO`: 4 nav groups (Operate/Inventory/
 * Insights/Admin) for Business Owner/Admin/Cashier, 2 groups (Platform/
 * Admin) for Platform Owner. Group/role data now lives in
 * `nav-config.ts`, shared with the ⌘K command palette.
 *
 * Preserves all pre-existing behavior from the old flat-list sidebar:
 * role-based filtering (via nav-config's getNavGroupsForRole, which
 * replaces the old inline `navItems.filter` + `PLATFORM_OWNER_ORDER`
 * re-sort — the grouped structure itself now encodes platform_owner's
 * distinct order/content, so no separate re-sort step is needed),
 * collapse-to-icon-only via useUIStore.sidebarOpen (persisted), the
 * active-item highlighting + collapsed-state tooltip, and the
 * organization name / user info footer.
 *
 * On desktop, POS routes retain the icon-only rail. On mobile, the
 * drawer uses transient state independent of the persisted desktop
 * collapse preference, so the header menu can open it on every route.
 */
export function Sidebar() {
  const copy = useCopy();
  const pathname = usePathname();
  const {
    sidebarOpen: sidebarOpenPref,
    setSidebarOpen,
    mobileSidebarOpen,
    setMobileSidebarOpen,
  } = useUIStore();
  const { user } = useAuthStore();
  const { organization, industry } = useOrganization();
  const { t } = useI18n();
  const { available: androidUpdateAvailable } = useAndroidUpdate();

  const [isMobile, setIsMobile] = useState(false);
  const [openMobileGroup, setOpenMobileGroup] = useState<string | null>(null);
  const [trackedFeatures, setTrackedFeatures] = useState<{ orgId: string; rows: FeatureUsage[] } | null>(null);
  const forceCollapsed = isPosRoute(pathname ?? "");

  useEffect(() => {
    const media = window.matchMedia("(max-width: 1023px)");
    const updateViewport = () => {
      setIsMobile(media.matches);
      if (!media.matches) setMobileSidebarOpen(false);
    };
    updateViewport();
    media.addEventListener("change", updateViewport);
    return () => media.removeEventListener("change", updateViewport);
  }, [setMobileSidebarOpen]);

  useEffect(() => {
    const orgId = organization?.id;
    if (!orgId || user?.role === 'platform_owner') return;
    let cancelled = false;
    const pendingKey = `trackasuwa:optional-feature-use:${orgId}`;
    const activeFeature = featureForPath(pathname);
    const rememberUse = () => {
      if (!activeFeature) return;
      try {
        const pending = JSON.parse(localStorage.getItem(pendingKey) || '[]');
        const keys = Array.isArray(pending) ? pending.filter((key): key is string => typeof key === 'string') : [];
        localStorage.setItem(pendingKey, JSON.stringify([...new Set([...keys, activeFeature])]));
      } catch { /* Keep every tool visible if device storage is unavailable. */ }
    };
    const refresh = async () => {
      if (!navigator.onLine) { rememberUse(); if (!cancelled) setTrackedFeatures({ orgId, rows: [] }); return; }
      const db = createClient();
      const { data: existing, error: readError } = await db.from('merchant_optional_feature_usage')
        .select('feature_key,last_used_at,keep_visible').eq('organization_id', orgId);
      if (readError || cancelled) { if (!cancelled) setTrackedFeatures({ orgId, rows: [] }); return; }
      const missing = OPTIONAL_FEATURES.filter(key => !existing?.some(row => row.feature_key === key));
      if (missing.length) {
        const { error } = await db.from('merchant_optional_feature_usage').upsert(
          missing.map(feature_key => ({ organization_id: orgId, feature_key })),
          { onConflict: 'organization_id,feature_key', ignoreDuplicates: true },
        );
        if (error) { if (!cancelled) setTrackedFeatures({ orgId, rows: [] }); return; }
      }
      let pending: string[] = [];
      try { const stored = JSON.parse(localStorage.getItem(pendingKey) || '[]'); if (Array.isArray(stored)) pending = stored; } catch { /* Ignore malformed device data. */ }
      const touched = OPTIONAL_FEATURES.filter(key => key === activeFeature || pending.includes(key));
      for (const feature_key of touched) {
        const { error } = await db.from('merchant_optional_feature_usage').update({ last_used_at: new Date().toISOString() })
          .eq('organization_id', orgId).eq('feature_key', feature_key);
        if (error) { if (!cancelled) setTrackedFeatures({ orgId, rows: [] }); return; }
      }
      if (touched.length) try { localStorage.removeItem(pendingKey); } catch { /* Storage may be disabled. */ }
      const { data, error } = await db.from('merchant_optional_feature_usage')
        .select('feature_key,last_used_at,keep_visible').eq('organization_id', orgId);
      if (!cancelled) setTrackedFeatures({ orgId, rows: error ? [] : data ?? [] });
    };
    void refresh();
    window.addEventListener('online', refresh);
    window.addEventListener('trackasuwa:feature-usage', refresh);
    return () => { cancelled = true; window.removeEventListener('online', refresh); window.removeEventListener('trackasuwa:feature-usage', refresh); };
  }, [organization?.id, pathname, user?.role]);

  const sidebarOpen = isMobile
    ? mobileSidebarOpen
    : forceCollapsed
      ? false
      : sidebarOpenPref;
  const closeSidebar = () =>
    isMobile ? setMobileSidebarOpen(false) : setSidebarOpen(false);

  const orgLabel = user?.role === "platform_owner"
    ? "TracKasuwa Platform"
    : organization?.name ?? t.app.name;

  const simpleMenu = organization?.settings?.simple_navigation === true && user?.role !== 'platform_owner';
  const featureUsage = trackedFeatures && trackedFeatures.orgId === organization?.id ? trackedFeatures.rows : [];
  const groups = getNavGroupsForRole(user?.role as UserRole | undefined, industry).map(group => ({
    ...group,
    items: group.items.filter(item => {
      if (simpleMenu && OPTIONAL_FEATURES.some(key => key === item.navKey)) return false;
      const usage = featureUsage.find(row => row.feature_key === item.navKey);
      return !isFeatureHidden(usage);
    }),
  }));
  const visibleGroups = isMobile ? getMobileNavGroups(groups, user?.role as UserRole | undefined) : groups;
  const WorkspaceIcon = user?.role === "platform_owner" ? Shield : Store;

  return (
    <>
      {/* Mobile overlay */}
      {isMobile && sidebarOpen && (
        <div
          className="fixed inset-0 touch-none bg-[color-mix(in_oklch,var(--c-text),transparent_60%)] backdrop-blur-[2px] z-20 lg:hidden"
          onClick={closeSidebar}
          aria-hidden="true"
        />
      )}

      {/* Sidebar */}
      <aside
        id="app-sidebar"
        data-collapsed={!sidebarOpen}
        className={cn(
          "fixed left-0 top-0 z-30 h-full bg-[var(--c-surface)] border-r border-border transition-all flex flex-col",
          "[transition-duration:var(--tt-dur-panel)] [transition-timing-function:var(--tt-ease-panel)]",
          sidebarOpen ? "w-[var(--sidebar-w)]" : "w-16",
          "lg:relative lg:z-auto",
          !sidebarOpen && "max-lg:translate-x-[-100%]",
          sidebarOpen && "max-lg:translate-x-0",
        )}
      >
        {/* Logo */}
        <div className="flex items-center h-[var(--header-h)] px-4 border-b border-border shrink-0">
          {sidebarOpen ? (
            <Logo size={28} />
          ) : (
            <Logo size={28} showLabel={false} className="mx-auto" />
          )}
          {sidebarOpen && (
            <button
              onClick={closeSidebar}
              className="ml-auto p-1 rounded-md hover:bg-accent transition-colors shrink-0 tt-muted"
              aria-label={copy("Collapse sidebar")}
            >
              <ChevronLeft className="h-4 w-4" strokeWidth={1.75} />
            </button>
          )}
        </div>
        {!sidebarOpen && !forceCollapsed && !isMobile && (
          <button
            onClick={() => setSidebarOpen(true)}
            className="mx-auto mt-1 p-1 rounded-md hover:bg-accent transition-colors tt-muted"
            aria-label={copy("Expand sidebar")}
          >
            <ChevronRight className="h-4 w-4" strokeWidth={1.75} />
          </button>
        )}

        {/* Organization Name */}
        {sidebarOpen && (
          <div className="px-3 pb-3 pt-2">
            <div className="tt-card-flat flex items-center gap-2.5 rounded-lg border border-border bg-muted px-3 py-2.5">
              <WorkspaceIcon className="h-4 w-4 tt-muted shrink-0" strokeWidth={1.75} />
              <div className="min-w-0 flex-1">
                <div className="text-[11px] tt-muted leading-none">
                  <TranslatedText text={user?.role === "platform_owner"
                    ? "Platform"
                    : "Organization"} />
                </div>
                <div className="text-[13px] font-semibold text-foreground truncate">
                  {orgLabel}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Navigation groups */}
        <nav className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-none px-3 pb-3">
          {visibleGroups.map((group) => {
            const mobileGroupExpanded = openMobileGroup === null
              ? group.items.some(item => {
                  const itemPath = item.href.split('#')[0];
                  return pathname === itemPath || (itemPath !== '/dashboard' && pathname?.startsWith(`${itemPath}/`));
                })
              : openMobileGroup === group.title;
            const groupId = `mobile-nav-${group.title.toLowerCase().replaceAll(' ', '-')}`;
            return (
              <div key={group.title} className="mb-2">
              {isMobile && group.title !== 'Quick access' && <button type="button" className="flex min-h-11 w-full items-center justify-between rounded-md px-3 text-sm font-semibold text-foreground hover:bg-[var(--c-surfaceAlt)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary" aria-expanded={mobileGroupExpanded} aria-controls={groupId} onClick={() => setOpenMobileGroup(mobileGroupExpanded ? '' : group.title)}><TranslatedLabel>{group.title}</TranslatedLabel><ChevronDown className={cn('h-4 w-4 transition-transform', mobileGroupExpanded && 'rotate-180')} aria-hidden="true" /></button>}
              {sidebarOpen && !isMobile && (
                <div className="tt-nav-section-label px-2 pt-3 pb-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--c-textFaint)]">
                  <TranslatedLabel>{group.title}</TranslatedLabel>
                </div>
              )}
              {isMobile && group.title === 'Quick access' && <div className="tt-nav-section-label px-2 pt-3 pb-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--c-textFaint)]"><TranslatedLabel>{group.title}</TranslatedLabel></div>}
              <div id={isMobile && group.title !== 'Quick access' ? groupId : undefined} className={cn('flex flex-col gap-[1px]', isMobile && group.title !== 'Quick access' && !mobileGroupExpanded && 'hidden')}>
                {group.items.map((item) => {
                  const isActive =
                    (user?.role === "platform_owner" && pathname === "/dashboard" && item.href === "/admin") ||
                    pathname === item.href ||
                    (item.href !== "/dashboard" &&
                      pathname.startsWith(item.href));
                  const Icon = item.icon;
                  const label =
                    t.nav[item.navKey as keyof typeof t.nav] ?? item.label ?? item.navKey;

                  const link = (
                    <Link
                      key={item.href}
                      href={item.href}
                      className={cn(
                        "flex items-center gap-3 px-3 py-2 min-h-11 rounded-[var(--radius)] text-sm font-medium transition-all duration-[140ms] group relative",
                        isActive
                          ? "bg-[color-mix(in_oklch,var(--c-primary),transparent_90%)] text-primary font-semibold"
                          : "text-[var(--c-textMuted)] hover:bg-[var(--c-surfaceAlt)] hover:text-foreground",
                        !sidebarOpen && "justify-center",
                      )}
                      onClick={() => {
                        if (isMobile) { setOpenMobileGroup(null); setMobileSidebarOpen(false); }
                      }}
                    >
                      {isActive && (
                        <span
                          className="absolute -left-3 top-[20%] bottom-[20%] w-[3px] rounded-r-[3px] bg-primary"
                          aria-hidden="true"
                        />
                      )}
                      <Icon className="h-4 w-4 shrink-0" strokeWidth={1.75} />
                      {sidebarOpen && (
                        <>
                          <span className="flex-1 truncate"><TranslatedLabel>{label}</TranslatedLabel></span>
                          {item.navKey === "notifications" && (
                            <NotificationBadge />
                          )}
                          {item.navKey === "appUpdate" && androidUpdateAvailable && (
                            <Badge variant="destructive" className="text-[10px] py-0 px-1.5 h-5">New</Badge>
                          )}
                        </>
                      )}
                      {!sidebarOpen && item.navKey === "appUpdate" && androidUpdateAvailable && (
                        <span className="absolute right-1 top-1 h-2 w-2 rounded-full bg-red-500" aria-label="Update available" />
                      )}
                    </Link>
                  );

                  if (sidebarOpen) return link;

                  return (
                    <Tooltip key={item.href} delayDuration={0}>
                      <TooltipTrigger asChild>{link}</TooltipTrigger>
                      <TooltipContent side="right"><TranslatedLabel>{label}</TranslatedLabel></TooltipContent>
                    </Tooltip>
                  );
                })}
              </div>
              </div>
            );
          })}
        </nav>

        {/* User Info */}
        {sidebarOpen && user && (
          <div className="p-3 border-t border-border">
            <div className="flex items-center gap-2.5 min-w-0">
              <div
                className="tt-avatar"
                style={{
                  background: "var(--c-primary)",
                  color: "var(--c-primaryFg)",
                }}
              >
                {user.full_name?.charAt(0).toUpperCase()}
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-semibold leading-tight truncate">
                  {user.full_name}
                </p>
                <p className="text-[11px] tt-muted capitalize truncate">
                  {user.role.replace("_", " ")}
                </p>
              </div>
              <LogOut
                className="h-3.5 w-3.5 tt-faint shrink-0"
                strokeWidth={1.75}
              />
            </div>
          </div>
        )}
      </aside>
    </>
  );
}

function NotificationBadge() {
  const { unreadCount } = useNotificationStore();
  if (!unreadCount) return null;
  return (
    <Badge variant="destructive" className="text-[10px] py-0 px-1.5 h-5">
      {unreadCount > 99 ? "99+" : unreadCount}
    </Badge>
  );
}
