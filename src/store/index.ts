import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { User, CartItem, Cart, Warehouse, SyncStatus } from "@/types";
import { generateId } from "@/lib/utils/id";

// ── Auth Store ────────────────────────────────────────────────
interface AuthState {
  user: User | null;
  isLoading: boolean;
  setUser: (user: User | null) => void;
  setLoading: (loading: boolean) => void;
}

export const useAuthStore = create<AuthState>()((set) => ({
  user: null,
  isLoading: true,
  setUser: (user) => set({ user }),
  setLoading: (isLoading) => set({ isLoading }),
}));

// ── Organization Store (currency, org-level settings) ──────────
interface OrgState {
  currency: string;
  organizationName: string;
  /** Organization's postal/street address, used on receipt headers. */
  organizationAddress: string;
  /** Organization's phone number, shown as "Telp: ..." on receipt headers. */
  organizationPhone: string;
  setCurrency: (currency: string) => void;
  setOrganizationName: (name: string) => void;
  setOrganizationAddress: (address: string) => void;
  setOrganizationPhone: (phone: string) => void;
}

export const useOrgStore = create<OrgState>()(
  persist(
    (set) => ({
      currency: "NGN",
      organizationName: "TracKasuwa",
      organizationAddress: "",
      organizationPhone: "",
      setCurrency: (currency) => set({ currency }),
      setOrganizationName: (organizationName) => set({ organizationName }),
      setOrganizationAddress: (organizationAddress) =>
        set({ organizationAddress }),
      setOrganizationPhone: (organizationPhone) => set({ organizationPhone }),
    }),
    { name: "TracKasuwa-org" },
  ),
);

// ── Cart Store (POS) ──────────────────────────────────────────
interface CartState extends Cart {
  owner_scope?: string;
  checkout_id?: string;
  bindOwner: (scope: string) => void;
  restoreCart: (cart: Cart & { checkout_id?: string }) => void;
  ensureCheckoutId: () => string;
  addItem: (item: Omit<CartItem, "discount"> & { discount?: number }) => void;
  removeItem: (productId: string) => void;
  updateQuantity: (productId: string, quantity: number) => void;
  updateDiscount: (productId: string, discount: number) => void;
  setCartDiscount: (discount: number) => void;
  setTaxRate: (rate: number) => void;
  setWarehouse: (warehouseId: string) => void;
  setPaymentMethod: (method: Cart["payment_method"]) => void;
  setCustomer: (name?: string, phone?: string) => void;
  setNotes: (notes: string) => void;
  clearCart: () => void;
  getSubtotal: () => number;
  getDiscountAmount: () => number;
  getTaxAmount: () => number;
  getTotal: () => number;
}

const defaultCart: Cart = {
  items: [],
  discount: 0,
  tax_rate: 0,
  warehouse_id: "",
  payment_method: "cash",
  customer_name: undefined,
  customer_phone: undefined,
  notes: undefined,
};

export const useCartStore = create<CartState>()(
  persist(
    (set, get) => ({
      ...defaultCart,
      owner_scope: undefined,
      checkout_id: undefined,
      bindOwner: (scope) => {
        if (get().owner_scope === scope) return;
        const previous = get();
        const organizationId = scope.split(':')[0];
        // Existing installations saved a cart without an owner marker. Keep
        // that cart only when every line positively belongs to this business.
        if (!previous.owner_scope && previous.items.length > 0 &&
            previous.items.every(item => item.product.organization_id === organizationId)) {
          set({ owner_scope: scope });
          return;
        }
        set({ ...defaultCart, checkout_id: undefined, owner_scope: scope });
      },
      restoreCart: (cart) => set({ ...cart, checkout_id: cart.checkout_id || generateId() }),
      ensureCheckoutId: () => {
        const existing = get().checkout_id;
        if (existing) return existing;
        const checkout_id = generateId();
        set({ checkout_id });
        return checkout_id;
      },

      addItem: (item) => {
        const { items } = get();
        if (!get().checkout_id) set({ checkout_id: generateId() });
        const existingIndex = items.findIndex(
          (i) => i.product.id === item.product.id,
        );

        if (existingIndex >= 0) {
          const updated = [...items];
          updated[existingIndex] = {
            ...updated[existingIndex],
            quantity: updated[existingIndex].quantity + item.quantity,
          };
          set({ items: updated });
        } else {
          set({ items: [...items, { ...item, discount: item.discount ?? 0 }] });
        }
      },

      removeItem: (productId) => {
        const items = get().items.filter((i) => i.product.id !== productId);
        set({ items, checkout_id: items.length ? get().checkout_id : undefined });
      },

      updateQuantity: (productId, quantity) => {
        if (quantity <= 0) {
          get().removeItem(productId);
          return;
        }
        set({
          items: get().items.map((i) =>
            i.product.id === productId ? { ...i, quantity } : i,
          ),
        });
      },

      updateDiscount: (productId, discount) => {
        set({
          items: get().items.map((i) =>
            i.product.id === productId ? { ...i, discount } : i,
          ),
        });
      },

      setCartDiscount: (discount) => set({ discount }),
      setTaxRate: (tax_rate) => set({ tax_rate }),
      setWarehouse: (warehouse_id) => set({ warehouse_id }),
      setPaymentMethod: (payment_method) => set({ payment_method }),
      setCustomer: (customer_name, customer_phone) =>
        set({ customer_name, customer_phone }),
      setNotes: (notes) => set({ notes }),
      clearCart: () => set({ ...defaultCart, checkout_id: undefined }),

      getSubtotal: () => {
        return get().items.reduce((sum, item) => {
          const itemTotal = item.unit_price * item.quantity;
          const itemDiscount = (itemTotal * item.discount) / 100;
          return sum + itemTotal - itemDiscount;
        }, 0);
      },

      getDiscountAmount: () => {
        const subtotal = get().getSubtotal();
        return (subtotal * get().discount) / 100;
      },

      getTaxAmount: () => {
        const subtotal = get().getSubtotal();
        const discountAmount = get().getDiscountAmount();
        return ((subtotal - discountAmount) * get().tax_rate) / 100;
      },

      getTotal: () => {
        const subtotal = get().getSubtotal();
        const discount = get().getDiscountAmount();
        const tax = get().getTaxAmount();
        return subtotal - discount + tax;
      },
    }),
    {
      name: "TracKasuwa-cart",
      partialize: (state) => ({
        owner_scope: state.owner_scope,
        items: state.items,
        checkout_id: state.checkout_id,
        discount: state.discount,
        tax_rate: state.tax_rate,
        warehouse_id: state.warehouse_id,
        payment_method: state.payment_method,
        customer_name: state.customer_name,
        customer_phone: state.customer_phone,
        notes: state.notes,
      }),
    },
  ),
);

// ── UI Store ──────────────────────────────────────────────────
// `density` is the Retail design system's user-facing density preference
// (README §4.6 / §10): 'comfortable' | 'balanced' | 'dense'. It drives the
// [data-density="..."] attribute applied near the app root (see AppScreen /
// DashboardLayout), which in turn sets the --row-h/--input-h/--btn-h/
// --card-pad CSS vars in globals.css. POS/KDS screens force Comfortable and
// Reports/Admin screens force Dense regardless of this global setting, via
// their own [data-pos-mode]/[data-dense-mode] attributes (higher CSS
// specificity is not needed there since those attributes live on a
// descendant element and simply redeclare the same custom properties).
interface UIState {
  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean) => void;
  toggleSidebar: () => void;
  mobileSidebarOpen: boolean;
  setMobileSidebarOpen: (open: boolean) => void;
  toggleMobileSidebar: () => void;
  theme: "light" | "dark" | "system";
  setTheme: (theme: "light" | "dark" | "system") => void;
  density: "comfortable" | "balanced" | "dense";
  setDensity: (density: "comfortable" | "balanced" | "dense") => void;
  locale: string;
  setLocale: (locale: string) => void;
  /** ⌘K command palette open state (README §9.1) — not persisted, so it
   * always starts closed on load; shared here (rather than local
   * component state) so both the Header's search field/kbd hint and the
   * global ⌘K keyboard shortcut listener in CommandPalette can open it. */
  commandPaletteOpen: boolean;
  setCommandPaletteOpen: (open: boolean) => void;
  /** Assistant quick-launcher panel open state (UX-1) — transient, never persisted. */
  assistantPanelOpen: boolean;
  setAssistantPanelOpen: (open: boolean) => void;
  toggleAssistantPanel: () => void;
}

export const useUIStore = create<UIState>()(
  persist(
    (set, get) => ({
      sidebarOpen: true,
      setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
      toggleSidebar: () => set({ sidebarOpen: !get().sidebarOpen }),
      mobileSidebarOpen: false,
      setMobileSidebarOpen: (mobileSidebarOpen) => set({ mobileSidebarOpen }),
      toggleMobileSidebar: () =>
        set({ mobileSidebarOpen: !get().mobileSidebarOpen }),
      theme: "light",
      setTheme: (theme) => set({ theme }),
      density: "balanced",
      setDensity: (density) => set({ density }),
      locale: "en",
      setLocale: (locale) => set({ locale }),
      commandPaletteOpen: false,
      setCommandPaletteOpen: (commandPaletteOpen) =>
        set({ commandPaletteOpen }),
      assistantPanelOpen: false,
      setAssistantPanelOpen: (assistantPanelOpen) =>
        set({ assistantPanelOpen }),
      toggleAssistantPanel: () =>
        set({ assistantPanelOpen: !get().assistantPanelOpen }),
    }),
    {
      name: "TracKasuwa-ui",
      // Never persist the transient command-palette open flag across
      // reloads/tabs — only sidebarOpen/theme/density/locale are durable
      // preferences.
      partialize: (state) => ({
        sidebarOpen: state.sidebarOpen,
        theme: state.theme,
        density: state.density,
        locale: state.locale,
      }),
    },
  ),
);

// ── Sync Store ────────────────────────────────────────────────
interface SyncState {
  syncStatus: SyncStatus;
  lastSync: Date | null;
  pendingCount: number;
  setSyncStatus: (status: SyncStatus) => void;
  setLastSync: (date: Date) => void;
  setPendingCount: (count: number) => void;
}

export const useSyncStore = create<SyncState>()((set) => ({
  syncStatus: "pending",
  lastSync: null,
  pendingCount: 0,
  setSyncStatus: (syncStatus) => set({ syncStatus }),
  setLastSync: (lastSync) => set({ lastSync }),
  setPendingCount: (pendingCount) => set({ pendingCount }),
}));

// ── Notification Store ────────────────────────────────────────
interface NotificationState {
  unreadCount: number;
  setUnreadCount: (count: number) => void;
  incrementUnread: () => void;
  decrementUnread: () => void;
  selectedWarehouse: Warehouse | null;
  setSelectedWarehouse: (warehouse: Warehouse | null) => void;
}

export const useNotificationStore = create<NotificationState>()((set, get) => ({
  unreadCount: 0,
  setUnreadCount: (unreadCount) => set({ unreadCount }),
  incrementUnread: () => set({ unreadCount: get().unreadCount + 1 }),
  decrementUnread: () =>
    set({ unreadCount: Math.max(0, get().unreadCount - 1) }),
  selectedWarehouse: null,
  setSelectedWarehouse: (selectedWarehouse) => set({ selectedWarehouse }),
}));
