// TracKasuwa – Supabase Database Types
// Generated from migrations/001_initial_schema.sql + 003_payment_and_improvements.sql

export type PaymentMethod =
  | "cash"
  | "transfer"
  | "pos_terminal"
  | "split"
  | "partial";

type NoRel = { Relationships: [] };

export type Database = {
  public: {
    Tables: {
      merchant_optional_feature_usage: {
        Row: { organization_id: string; feature_key: 'warehouseMemos' | 'warehouses' | 'transfers'; last_used_at: string; keep_visible: boolean };
        Insert: { organization_id: string; feature_key: 'warehouseMemos' | 'warehouses' | 'transfers'; last_used_at?: string; keep_visible?: boolean };
        Update: { last_used_at?: string; keep_visible?: boolean };
        Relationships: [];
      };
      business_expenses: {
        Row: { id: string; organization_id: string; recorded_by: string; incurred_at: string; amount: number; payment_source: 'cash' | 'transfer' | 'pos_terminal'; category: 'transport' | 'loading' | 'supplies' | 'utilities' | 'rent' | 'wages' | 'other'; description: string; created_at: string };
        Insert: { id: string; organization_id: string; recorded_by: string; amount: number; payment_source: 'cash' | 'transfer' | 'pos_terminal'; category: 'transport' | 'loading' | 'supplies' | 'utilities' | 'rent' | 'wages' | 'other'; description: string; incurred_at?: string };
        Update: Record<string, never>;
        Relationships: [];
      };
      business_expense_voids: {
        Row: { id: string; organization_id: string; expense_id: string; voided_by: string; reason: string; created_at: string };
        Insert: { organization_id: string; expense_id: string; voided_by: string; reason: string };
        Update: Record<string, never>;
        Relationships: [];
      };
      ai_jobs: {
        Row: { id: string; organization_id: string; user_id: string; kind: 'inventory' | 'insights'; result: unknown; status: 'pending' | 'ready' | 'failed'; approved_at: string | null; import_batch_id: string | null; created_at: string };
        Insert: Record<string, never>; Update: Record<string, never>; Relationships: [];
      };
      ai_conversations: {
        Row: {
          id: string;
          organization_id: string;
          user_id: string;
          title: string;
          active_canvas: Record<string, unknown>;
          summary: string | null;
          archived_at: string | null;
          last_message_at: string;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          user_id: string;
          title?: string;
          active_canvas?: Record<string, unknown>;
          summary?: string | null;
          archived_at?: string | null;
          last_message_at?: string;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          title?: string;
          active_canvas?: Record<string, unknown>;
          summary?: string | null;
          archived_at?: string | null;
          last_message_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      ai_messages: {
        Row: {
          id: string;
          conversation_id: string;
          organization_id: string;
          user_id: string;
          role: 'user' | 'assistant' | 'system';
          input_mode: 'text' | 'voice' | 'file';
          content: string;
          structured_payload: Record<string, unknown>;
          created_at: string;
        };
        Insert: {
          id?: string;
          conversation_id: string;
          organization_id: string;
          user_id: string;
          role: 'user' | 'assistant' | 'system';
          input_mode?: 'text' | 'voice' | 'file';
          content: string;
          structured_payload?: Record<string, unknown>;
          created_at?: string;
        };
        Update: Record<string, never>;
        Relationships: [];
      };
      ai_merchant_memory: {
        Row: {
          id: string;
          organization_id: string;
          user_id: string;
          category: 'warehouse_default' | 'product_alias' | 'language_pref' | 'analytics_pref' | 'workflow_note';
          memory_key: string;
          memory_value: string;
          metadata: Record<string, unknown>;
          source: 'user_explicit' | 'agent_confirmed';
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          user_id: string;
          category: 'warehouse_default' | 'product_alias' | 'language_pref' | 'analytics_pref' | 'workflow_note';
          memory_key: string;
          memory_value: string;
          metadata?: Record<string, unknown>;
          source?: 'user_explicit' | 'agent_confirmed';
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          memory_value?: string;
          metadata?: Record<string, unknown>;
          source?: 'user_explicit' | 'agent_confirmed';
          updated_at?: string;
        };
        Relationships: [];
      };
      ai_agent_runs: {
        Row: {
          id: string;
          organization_id: string;
          user_id: string;
          conversation_id: string | null;
          provider: 'gemini' | 'mock';
          model: string;
          intent: string;
          step_count: number;
          tools_called: string[];
          input_tokens: number;
          output_tokens: number;
          thought_tokens: number;
          estimated_cost_usd: number;
          latency_ms: number;
          outcome: 'completed' | 'clarify' | 'rate_limited' | 'timeout' | 'failed' | 'aborted';
          error_code: string | null;
          created_at: string;
        };
        Insert: Record<string, never>;
        Update: Record<string, never>;
        Relationships: [];
      };
      ai_inventory_operations: {
        Row: {
          id: string;
          organization_id: string;
          owner_id: string;
          conversation_id: string | null;
          payload_hash: string;
          requested_items: unknown[];
          preview_items: unknown[];
          review_digest: string;
          status: 'previewed' | 'approved' | 'executed' | 'conflict' | 'expired';
          result: Record<string, unknown> | null;
          expires_at: string;
          approved_at: string | null;
          executed_at: string | null;
          created_at: string;
        };
        Insert: Record<string, never>;
        Update: Record<string, never>;
        Relationships: [];
      };
      ai_preferences: {
        Row: { id: string; organization_id: string; user_id: string; in_app: boolean; email: boolean; sms: boolean; created_at: string };
        Insert: Record<string, never>; Update: Record<string, never>; Relationships: [];
      };
      private_subscription_offers: {
        Row: { organization_id: string; plan_id: string; monthly_price: number; is_active: boolean; created_at: string };
        Insert: { organization_id: string; plan_id: string; monthly_price: number; is_active?: boolean; created_at?: string };
        Update: { plan_id?: string; monthly_price?: number; is_active?: boolean };
        Relationships: [];
      };
      product_cost_history: {
        Row: { id: string; organization_id: string; product_id: string; warehouse_id: string; source_type: 'purchase_order' | 'stock_receipt'; source_id: string; purchase_order_id: string | null; purchase_order_item_id: string | null; previous_stock: number; received_quantity: number; unit_cost: number; previous_average_cost: number; new_average_cost: number; expiry_date: string | null; batch_number: string | null; recorded_by: string; notes: string | null; created_at: string };
        Insert: Record<string, never>;
        Update: Record<string, never>;
        Relationships: [];
      };
      warehouse_memos: {
        Row: { id: string; organization_id: string; warehouse_id: string; direction: 'in' | 'out'; reference: string; status: 'draft' | 'sent' | 'submitted' | 'approved'; expected_items: Array<{ product_id: string; quantity: number }>; actual_items: Array<{ product_id: string; quantity: number }> | null; approved_items: Array<{ product_id: string; quantity: number }> | null; created_by: string; submitted_by: string | null; reviewed_by: string | null; review_reason: string | null; created_at: string; sent_at: string | null; submitted_at: string | null; reviewed_at: string | null };
        Insert: { organization_id: string; warehouse_id: string; direction: 'in' | 'out'; reference: string; expected_items: Array<{ product_id: string; quantity: number }>; created_by: string };
        Update: Record<string, never>;
        Relationships: [];
      };
      warehouse_memo_effects: {
        Row: { id: string; organization_id: string; memo_id: string; warehouse_id: string; product_id: string; stage: 'submission' | 'correction'; quantity_delta: number; actor_id: string; reason: string; created_at: string };
        Insert: Record<string, never>;
        Update: Record<string, never>;
        Relationships: [];
      };
      financial_reversals: {
        Row: { id: string; organization_id: string; sale_id: string; kind: 'void' | 'refund' | 'return' | 'vendor_payment_correction'; reason: string; amount: number; created_by: string; created_at: string };
        Insert: { id?: string; organization_id: string; sale_id: string; kind: 'void' | 'refund' | 'return' | 'vendor_payment_correction'; reason: string; amount: number; created_by: string; created_at?: string };
        Update: never;
        Relationships: [];
      };
      cash_up_closes: {
        Row: {
          id: string;
          organization_id: string;
          cashier_id: string;
          opened_at: string;
          closed_at: string;
          expected: Record<string, number>;
          counted: Record<string, number>;
          variance: Record<string, number>;
          reason: string;
          signed_by: string;
          created_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          cashier_id: string;
          opened_at: string;
          closed_at?: string;
          expected: Record<string, number>;
          counted: Record<string, number>;
          variance: Record<string, number>;
          reason: string;
          signed_by: string;
          created_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cash_up_closes"]["Insert"]>;
        Relationships: [];
      };
      historical_sales: {
        Row: {
          id: string;
          organization_id: string;
          import_batch_id: string;
          invoice_number: string;
          sold_at: string;
          total: number;
          amount_paid: number;
          payment_method: string;
          status: "active" | "reversed";
          imported: boolean;
          created_at: string;
        };
        Insert: {
          id: string;
          organization_id: string;
          import_batch_id: string;
          invoice_number: string;
          sold_at: string;
          total: number;
          amount_paid: number;
          payment_method: string;
          status?: "active" | "reversed";
          imported?: boolean;
          created_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["historical_sales"]["Insert"]>;
        Relationships: [];
      };
      sale_reset_tombstones: {
        Row: { sale_id: string; organization_id: string; created_at: string };
        Insert: { sale_id: string; organization_id: string; created_at?: string };
        Update: never;
        Relationships: [];
      };
      supplier_products: {
        Row: { id: string; organization_id: string; supplier_id: string; product_id: string; created_at: string };
        Insert: { id?: string; organization_id: string; supplier_id: string; product_id: string; created_at?: string };
        Update: { supplier_id?: string; product_id?: string };
        Relationships: [];
      };
      discount_requests: {
        Row: {
          id: string;
          organization_id: string;
          requester_id: string;
          cart_snapshot: Record<string, unknown>;
          cart_hash: string;
          cart_subtotal: number;
          discount_amount: number;
          discount_percent: number;
          reason: string;
          status: "pending" | "approved" | "rejected" | "expired";
          decider_id: string | null;
          decided_at: string | null;
          expires_at: string;
          used_at: string | null;
          sale_id: string | null;
          checkout_id: string | null;
          checkout_claimed_at: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          requester_id: string;
          cart_snapshot: Record<string, unknown>;
          cart_hash: string;
          cart_subtotal: number;
          discount_amount: number;
          discount_percent: number;
          reason: string;
          status?: "pending" | "approved" | "rejected" | "expired";
          decider_id?: string | null;
          decided_at?: string | null;
          expires_at: string;
          used_at?: string | null;
          sale_id?: string | null;
          checkout_id?: string | null;
          checkout_claimed_at?: string | null;
          created_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["discount_requests"]["Insert"]>;
        Relationships: [];
      };
      warehouse_staff: {
        Row: { id: string; organization_id: string; warehouse_id: string; user_id: string; assignment_role: 'manager' | 'cashier'; created_at: string };
        Insert: { id?: string; organization_id: string; warehouse_id: string; user_id: string; assignment_role: 'manager' | 'cashier'; created_at?: string };
        Update: { assignment_role?: 'manager' | 'cashier' };
        Relationships: [];
      };
      organizations: {
        Row: {
          id: string;
          name: string;
          slug: string;
          logo_url: string | null;
          address: string | null;
          phone: string | null;
          email: string | null;
          currency: string;
          timezone: string;
          subscription_plan_id: string | null;
          subscription_status: string;
          trial_ends_at: string | null;
          subscription_expires_at: string | null;
          settings: Record<string, unknown>;
          created_at: string;
          updated_at: string;
          max_discount_percent: number;
          discount_approval_minutes: number;
          marketing_public: boolean;
          marketing_public_name: string | null;
        };
        Insert: {
          id?: string;
          name: string;
          slug: string;
          logo_url?: string | null;
          address?: string | null;
          phone?: string | null;
          email?: string | null;
          currency?: string;
          timezone?: string;
          subscription_plan_id?: string | null;
          subscription_status?: string;
          trial_ends_at?: string | null;
          subscription_expires_at?: string | null;
          settings?: Record<string, unknown>;
          created_at?: string;
          updated_at?: string;
          max_discount_percent?: number;
          discount_approval_minutes?: number;
          marketing_public?: boolean;
          marketing_public_name?: string | null;
        };
        Update: Partial<
          Database["public"]["Tables"]["organizations"]["Insert"]
        >;
        Relationships: [];
      };
      users: {
        Row: {
          id: string;
          email: string;
          full_name: string;
          role: "platform_owner" | "business_owner" | "admin" | "cashier";
          status: "active" | "suspended" | "inactive";
          organization_id: string | null;
          avatar_url: string | null;
          phone: string | null;
          last_login: string | null;
          must_change_password: boolean;
          settings: Record<string, unknown>;
          created_at: string;
          updated_at: string;
          can_give_discounts: boolean;
          max_discount_percent: number | null;
        };
        Insert: {
          id?: string;
          email: string;
          full_name: string;
          role: "platform_owner" | "business_owner" | "admin" | "cashier";
          status?: "active" | "suspended" | "inactive";
          organization_id?: string | null;
          avatar_url?: string | null;
          phone?: string | null;
          last_login?: string | null;
          must_change_password?: boolean;
          settings?: Record<string, unknown>;
          created_at?: string;
          updated_at?: string;
          can_give_discounts?: boolean;
          max_discount_percent?: number | null;
        };
        Update: Partial<Database["public"]["Tables"]["users"]["Insert"]>;
        Relationships: [];
      };
      categories: {
        Row: {
          id: string;
          organization_id: string;
          name: string;
          merged_into: string | null;
          description: string | null;
          color: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          name: string;
          merged_into?: string | null;
          description?: string | null;
          color?: string | null;
          created_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["categories"]["Insert"]>;
        Relationships: [];
      };
      suppliers: {
        Row: {
          id: string;
          organization_id: string;
          name: string;
          phone: string | null;
          email: string | null;
          address: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          name: string;
          phone?: string | null;
          email?: string | null;
          address?: string | null;
          created_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["suppliers"]["Insert"]>;
        Relationships: [];
      };
      products: {
        Row: {
          units_per_pack: number;
          stock_unit: string;
          variant_size: string | null;
          variant_colour: string | null;
          model: string | null;
          merged_into: string | null;
          id: string;
          organization_id: string;
          name: string;
          make: string | null;
          description: string | null;
          image_url: string | null;
          sku: string;
          barcode: string | null;
          selling_price: number;
          cost_price: number;
          category_id: string | null;
          supplier_id: string | null;
          status: "active" | "inactive" | "discontinued";
          created_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          units_per_pack?: number;
          stock_unit?: string;
          variant_size?: string | null;
          variant_colour?: string | null;
          model?: string | null;
          merged_into?: string | null;
          id?: string;
          organization_id: string;
          name: string;
          make?: string | null;
          description?: string | null;
          image_url?: string | null;
          sku: string;
          barcode?: string | null;
          selling_price: number;
          cost_price: number;
          category_id?: string | null;
          supplier_id?: string | null;
          status?: "active" | "inactive" | "discontinued";
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["products"]["Insert"]>;
        Relationships: [];
      };
      warehouses: {
        Row: {
          id: string;
          organization_id: string;
          name: string;
          description: string | null;
          address: string | null;
          is_main: boolean;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          name: string;
          description?: string | null;
          address?: string | null;
          is_main?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["warehouses"]["Insert"]>;
        Relationships: [];
      };
      inventory: {
        Row: {
          id: string;
          organization_id: string;
          product_id: string;
          warehouse_id: string;
          quantity: number;
          min_stock_level: number;
          max_stock_level: number | null;
          updated_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          product_id: string;
          warehouse_id: string;
          quantity?: number;
          min_stock_level?: number;
          max_stock_level?: number | null;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["inventory"]["Insert"]>;
        Relationships: [];
      };
      inventory_movements: {
        Row: {
          id: string;
          organization_id: string;
          product_id: string;
          warehouse_id: string;
          movement_type:
            | "in"
            | "out"
            | "transfer"
            | "adjustment"
            | "sale"
            | "return";
          quantity: number;
          reference_id: string | null;
          reference_type: string | null;
          notes: string | null;
          created_by: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          product_id: string;
          warehouse_id: string;
          movement_type:
            | "in"
            | "out"
            | "transfer"
            | "adjustment"
            | "sale"
            | "return";
          quantity: number;
          reference_id?: string | null;
          reference_type?: string | null;
          notes?: string | null;
          created_by?: string | null;
          created_at?: string;
        };
        Update: Partial<
          Database["public"]["Tables"]["inventory_movements"]["Insert"]
        >;
        Relationships: [];
      };
      warehouse_transfers: {
        Row: {
          id: string;
          organization_id: string;
          from_warehouse_id: string;
          to_warehouse_id: string;
          product_id: string;
          quantity: number;
          status: "pending" | "received" | "cancelled";
          notes: string | null;
          sent_by: string;
          received_by: string | null;
          initiated_by: string | null;
          approved_by: string | null;
          coordinated_by: string | null;
          date_sent: string;
          date_received: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          from_warehouse_id: string;
          to_warehouse_id: string;
          product_id: string;
          quantity: number;
          status?: "pending" | "received" | "cancelled";
          notes?: string | null;
          sent_by: string;
          received_by?: string | null;
          initiated_by?: string | null;
          approved_by?: string | null;
          coordinated_by?: string | null;
          date_sent?: string;
          date_received?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<
          Database["public"]["Tables"]["warehouse_transfers"]["Insert"]
        >;
        Relationships: [];
      };
      purchase_orders: {
        Row: {
          id: string;
          organization_id: string;
          supplier_id: string;
          status: "draft" | "sent" | "received" | "cancelled";
          expected_date: string | null;
          total_value: number;
          notes: string | null;
          created_by: string;
          sent_at: string | null;
          received_by: string | null;
          received_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          supplier_id: string;
          status?: "draft" | "sent" | "received" | "cancelled";
          expected_date?: string | null;
          total_value?: number;
          notes?: string | null;
          created_by: string;
          sent_at?: string | null;
          received_by?: string | null;
          received_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<
          Database["public"]["Tables"]["purchase_orders"]["Insert"]
        >;
        Relationships: [];
      };
      purchase_order_items: {
        Row: {
          id: string;
          purchase_order_id: string;
          product_id: string;
          quantity_ordered: number;
          quantity_received: number;
          unit_cost: number;
          created_at: string;
        };
        Insert: {
          id?: string;
          purchase_order_id: string;
          product_id: string;
          quantity_ordered: number;
          quantity_received?: number;
          unit_cost?: number;
          created_at?: string;
        };
        Update: Partial<
          Database["public"]["Tables"]["purchase_order_items"]["Insert"]
        >;
        Relationships: [];
      };
      customers: {
        Row: {
          id: string;
          organization_id: string;
          name: string;
          phone: string | null;
          email: string | null;
          address: string | null;
          notes: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          name: string;
          phone?: string | null;
          email?: string | null;
          address?: string | null;
          notes?: string | null;
          created_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["customers"]["Insert"]>;
        Relationships: [];
      };
      sales: {
        Row: {
          id: string;
          organization_id: string;
          invoice_number: string;
          cashier_id: string;
          warehouse_id: string;
          customer_id: string | null;
          customer_name: string | null;
          customer_phone: string | null;
          sale_type: "retail" | "b2b" | "b2c";
          credit_authorized_by: string | null;
          discount_authorized_by: string | null;
          discount_request_id: string | null;
          discount_reason: string | null;
          discount_cart_hash: string | null;
          discount_permission_snapshot: Record<string, unknown> | null;
          subtotal: number;
          discount: number;
          tax: number;
          total: number;
          amount_paid: number;
          change_amount: number;
          payment_method: PaymentMethod;
          payment_breakdown: { cash?: number; transfer?: number; pos_terminal?: number } | null;
          payment_status: "paid" | "partial" | "unpaid";
          status: "completed" | "pending" | "cancelled" | "refunded";
          notes: string | null;
          receipt_url: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          invoice_number: string;
          cashier_id: string;
          warehouse_id: string;
          customer_id?: string | null;
          customer_name?: string | null;
          customer_phone?: string | null;
          sale_type?: "retail" | "b2b" | "b2c";
          credit_authorized_by?: string | null;
          discount_authorized_by?: string | null;
          discount_request_id?: string | null;
          discount_reason?: string | null;
          discount_cart_hash?: string | null;
          discount_permission_snapshot?: Record<string, unknown> | null;
          subtotal?: number;
          discount?: number;
          tax?: number;
          total: number;
          amount_paid: number;
          change_amount?: number;
          payment_method: PaymentMethod;
          payment_breakdown?: { cash?: number; transfer?: number; pos_terminal?: number } | null;
          payment_status?: "paid" | "partial" | "unpaid";
          status?: "completed" | "pending" | "cancelled" | "refunded";
          notes?: string | null;
          receipt_url?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["sales"]["Insert"]>;
        Relationships: [];
      };
      sale_items: {
        Row: {
          id: string;
          sale_id: string;
          product_id: string;
          product_name_snapshot: string | null;
          warehouse_id: string;
          quantity: number;
          unit_price: number;
          cost_price: number;
          discount: number;
          total: number;
          created_at: string;
        };
        Insert: {
          id?: string;
          sale_id: string;
          product_id: string;
          product_name_snapshot?: string | null;
          warehouse_id: string;
          quantity: number;
          unit_price: number;
          cost_price?: number;
          discount?: number;
          total: number;
          created_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["sale_items"]["Insert"]>;
        Relationships: [];
      };
      vendor_transactions: {
        Row: {
          id: string;
          organization_id: string;
          vendor_name: string;
          vendor_phone: string | null;
          vendor_email: string | null;
          date_issued: string;
          expected_payment_date: string | null;
          status: "pending" | "completed" | "cancelled" | "partial";
          total_value: number;
          amount_paid: number;
          payment_method: "cash" | "transfer" | "pos" | null;
          receipt_url: string | null;
          notes: string | null;
          created_by: string;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          vendor_name: string;
          vendor_phone?: string | null;
          vendor_email?: string | null;
          date_issued?: string;
          expected_payment_date?: string | null;
          status?: "pending" | "completed" | "cancelled" | "partial";
          total_value?: number;
          amount_paid?: number;
          payment_method?: "cash" | "transfer" | "pos" | null;
          receipt_url?: string | null;
          notes?: string | null;
          created_by: string;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<
          Database["public"]["Tables"]["vendor_transactions"]["Insert"]
        >;
        Relationships: [];
      };
      vendor_transaction_items: {
        Row: {
          id: string;
          vendor_transaction_id: string;
          product_id: string;
          quantity: number;
          unit_price: number;
          total: number;
          created_at: string;
        };
        Insert: {
          id?: string;
          vendor_transaction_id: string;
          product_id: string;
          quantity: number;
          unit_price: number;
          total: number;
          created_at?: string;
        };
        Update: Partial<
          Database["public"]["Tables"]["vendor_transaction_items"]["Insert"]
        >;
        Relationships: [];
      };
      audit_logs: {
        Row: {
          id: string;
          organization_id: string;
          user_id: string | null;
          action: string;
          resource_type: string;
          resource_id: string | null;
          old_values: Record<string, unknown> | null;
          new_values: Record<string, unknown> | null;
          ip_address: string | null;
          user_agent: string | null;
          reason: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          user_id?: string | null;
          action: string;
          resource_type: string;
          resource_id?: string | null;
          old_values?: Record<string, unknown> | null;
          new_values?: Record<string, unknown> | null;
          ip_address?: string | null;
          user_agent?: string | null;
          reason?: string | null;
          created_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["audit_logs"]["Insert"]>;
        Relationships: [];
      };
      notifications: {
        Row: {
          id: string;
          organization_id: string | null;
          user_id: string | null;
          type: string;
          title: string;
          message: string;
          body: string | null;
          recipient_role: string | null;
          severity: string;
          entity_type: string | null;
          entity_id: string | null;
          dedupe_key: string | null;
          read_at: string | null;
          staff_user_id: string | null;
          in_app_visible: boolean;
          data: Record<string, unknown>;
          is_read: boolean;
          created_at: string;
        };
        Insert: {
          id?: string;
          organization_id?: string | null;
          user_id?: string | null;
          type: string;
          title: string;
          message: string;
          body?: string | null;
          recipient_role?: string | null;
          severity?: string;
          entity_type?: string | null;
          entity_id?: string | null;
          dedupe_key?: string | null;
          read_at?: string | null;
          staff_user_id?: string | null;
          in_app_visible?: boolean;
          data?: Record<string, unknown>;
          is_read?: boolean;
          created_at?: string;
        };
        Update: Partial<
          Database["public"]["Tables"]["notifications"]["Insert"]
        >;
        Relationships: [];
      };
      notification_preferences: {
        Row: { id: string; organization_id: string; user_id: string; event_type: string; in_app_enabled: boolean; email_enabled: boolean; sms_enabled: boolean; created_at: string; updated_at: string };
        Insert: { id?: string; organization_id: string; user_id: string; event_type: string; in_app_enabled?: boolean; email_enabled?: boolean; sms_enabled?: boolean; created_at?: string; updated_at?: string };
        Update: Partial<Database["public"]["Tables"]["notification_preferences"]["Insert"]>;
        Relationships: [];
      };
      notification_channel_settings: {
        Row: { organization_id: string; sms_provider: string | null; sms_provider_enabled: boolean; sms_unit_price_kobo: number | null; low_balance_threshold_credits: number; updated_by: string | null; updated_at: string };
        Insert: { organization_id: string; sms_provider?: string | null; sms_provider_enabled?: boolean; sms_unit_price_kobo?: number | null; low_balance_threshold_credits?: number; updated_by?: string | null; updated_at?: string };
        Update: Partial<Database["public"]["Tables"]["notification_channel_settings"]["Insert"]>;
        Relationships: [];
      };
      sms_credit_accounts: {
        Row: { organization_id: string; balance_credits: number; updated_at: string };
        Insert: { organization_id: string; balance_credits?: number; updated_at?: string };
        Update: Partial<Database["public"]["Tables"]["sms_credit_accounts"]["Insert"]>;
        Relationships: [];
      };
      settings: {
        Row: {
          id: string;
          organization_id: string;
          key: string;
          value: unknown;
          updated_by: string | null;
          updated_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          key: string;
          value: unknown;
          updated_by?: string | null;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["settings"]["Insert"]>;
        Relationships: [];
      };
      offline_sync_queue: {
        Row: {
          id: string;
          organization_id: string;
          user_id: string;
          table_name: string;
          operation: "INSERT" | "UPDATE" | "DELETE";
          record_id: string;
          payload: Record<string, unknown>;
          status: "pending" | "syncing" | "synced" | "failed";
          retry_count: number;
          error: string | null;
          created_at: string;
          synced_at: string | null;
        };
        Insert: {
          id?: string;
          organization_id: string;
          user_id: string;
          table_name: string;
          operation: "INSERT" | "UPDATE" | "DELETE";
          record_id: string;
          payload: Record<string, unknown>;
          status?: "pending" | "syncing" | "synced" | "failed";
          retry_count?: number;
          error?: string | null;
          created_at?: string;
          synced_at?: string | null;
        };
        Update: Partial<
          Database["public"]["Tables"]["offline_sync_queue"]["Insert"]
        >;
        Relationships: [];
      };
      activity_logs: {
        Row: {
          id: string;
          organization_id: string;
          user_id: string | null;
          activity_type: string;
          description: string;
          metadata: Record<string, unknown>;
          created_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          user_id?: string | null;
          activity_type: string;
          description: string;
          metadata?: Record<string, unknown>;
          created_at?: string;
        };
        Update: Partial<
          Database["public"]["Tables"]["activity_logs"]["Insert"]
        >;
        Relationships: [];
      };
      subscription_plans: {
        Row: {
          id: string;
          name: string;
          price: number;
          currency: string;
          billing_cycle: string;
          max_cashiers: number;
          max_products: number | null;
          max_warehouses: number | null;
          features: string[];
          is_active: boolean;
          is_popular: boolean | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          name: string;
          price: number;
          currency?: string;
          billing_cycle?: string;
          max_cashiers: number;
          max_products?: number | null;
          max_warehouses?: number | null;
          features?: string[];
          is_active?: boolean;
          is_popular?: boolean | null;
          created_at?: string;
        };
        Update: Partial<
          Database["public"]["Tables"]["subscription_plans"]["Insert"]
        >;
        Relationships: [];
      };
      subscriptions: {
        Row: {
          id: string;
          organization_id: string;
          plan_id: string;
          status: "active" | "expired" | "cancelled" | "trial";
          starts_at: string;
          expires_at: string;
          created_by: string | null;
          created_at: string;
          auto_renew: boolean | null;
          payment_reference: string | null;
          billing_cycle: string | null;
        };
        Insert: {
          id?: string;
          organization_id: string;
          plan_id: string;
          status?: "active" | "expired" | "cancelled" | "trial";
          starts_at: string;
          expires_at: string;
          created_by?: string | null;
          created_at?: string;
          auto_renew?: boolean | null;
          payment_reference?: string | null;
          billing_cycle?: string | null;
        };
        Update: Partial<
          Database["public"]["Tables"]["subscriptions"]["Insert"]
        >;
        Relationships: [];
      };
      payment_transactions: {
        Row: {
          id: string;
          organization_id: string;
          subscription_id: string | null;
          amount: number;
          currency: string;
          status: "pending" | "success" | "failed" | "refunded";
          payment_method: string;
          provider: string;
          provider_reference: string | null;
          provider_response: Record<string, unknown> | null;
          plan_id: string | null;
          plan_name: string | null;
          initiated_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          subscription_id?: string | null;
          amount: number;
          currency?: string;
          status?: "pending" | "success" | "failed" | "refunded";
          payment_method?: string;
          provider?: string;
          provider_reference?: string | null;
          provider_response?: Record<string, unknown> | null;
          plan_id?: string | null;
          plan_name?: string | null;
          initiated_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<
          Database["public"]["Tables"]["payment_transactions"]["Insert"]
        >;
        Relationships: [];
      };
      webhook_logs: {
        Row: {
          id: string;
          provider: string;
          event_type: string;
          payload: Record<string, unknown>;
          processed: boolean;
          processing_error: string | null;
          idempotency_key: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          provider: string;
          event_type: string;
          payload: Record<string, unknown>;
          processed?: boolean;
          processing_error?: string | null;
          idempotency_key?: string | null;
          created_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["webhook_logs"]["Insert"]>;
        Relationships: [];
      };
      invoices: {
        Row: {
          id: string;
          organization_id: string;
          subscription_id: string | null;
          payment_transaction_id: string | null;
          invoice_number: string;
          amount: number;
          currency: string;
          status: "paid" | "unpaid" | "cancelled";
          due_date: string | null;
          paid_at: string | null;
          pdf_url: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          subscription_id?: string | null;
          payment_transaction_id?: string | null;
          invoice_number?: string;
          amount: number;
          currency?: string;
          status?: "paid" | "unpaid" | "cancelled";
          due_date?: string | null;
          paid_at?: string | null;
          pdf_url?: string | null;
          created_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["invoices"]["Insert"]>;
        Relationships: [];
      };
      merchants: {
        Row: {
          id: string;
          organization_id: string;
          business_name: string;
          business_type: string | null;
          registration_number: string | null;
          tax_id: string | null;
          status: "pending" | "active" | "suspended" | "deactivated";
          verification_status:
            | "unverified"
            | "pending"
            | "verified"
            | "rejected";
          contact_name: string;
          contact_email: string;
          contact_phone: string | null;
          address: string | null;
          city: string | null;
          state: string | null;
          state_confirmed_at: string | null;
          country: string;
          logo_url: string | null;
          onboarding_completed: boolean;
          onboarding_step: number;
          subscription_plan_id: string | null;
          notes: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          business_name: string;
          business_type?: string | null;
          registration_number?: string | null;
          tax_id?: string | null;
          status?: "pending" | "active" | "suspended" | "deactivated";
          verification_status?:
            | "unverified"
            | "pending"
            | "verified"
            | "rejected";
          contact_name: string;
          contact_email: string;
          contact_phone?: string | null;
          address?: string | null;
          city?: string | null;
          state?: string | null;
          state_confirmed_at?: string | null;
          country?: string;
          logo_url?: string | null;
          onboarding_completed?: boolean;
          onboarding_step?: number;
          subscription_plan_id?: string | null;
          notes?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["merchants"]["Insert"]>;
        Relationships: [];
      };
    };
    Views: {
      [_ in never]: never;
    };
    Functions: {
      merge_duplicate_categories: { Args: { p_source: string; p_target: string }; Returns: number };
      merge_duplicate_products: { Args: { p_source: string; p_target: string }; Returns: number };
      merge_duplicate_product_group: { Args: { p_sources: string[]; p_target: string }; Returns: number };
      restore_optional_menu_tools: { Args: Record<string, never>; Returns: void };
      verify_business_subscription: { Args: Record<string, never>; Returns: { organization_id: string; active: boolean; server_time: string; plan_id: string | null; trial_ends_at: string | null; valid_until: string | null } };
      reserve_ai_job: { Args: { job_kind: string }; Returns: string };
      finish_ai_job: { Args: { job: string; output: unknown; failed: boolean }; Returns: undefined };
      approve_ai_job: { Args: { job: string; batch: string | null }; Returns: undefined };
      set_ai_preferences: { Args: { in_app_enabled: boolean; email_enabled: boolean; sms_enabled: boolean }; Returns: undefined };
      reserve_ai_delivery: { Args: { job: string; delivery_channel: string }; Returns: string };
      complete_ai_delivery: { Args: { delivery: string; succeeded: boolean }; Returns: undefined };
      attach_ai_stock_source: { Args: { p_job_id: string; p_kind: string; p_content: string; p_metadata: Record<string, unknown> }; Returns: unknown };
      save_ai_stock_review: { Args: { p_job_id: string; p_expected_revision: number | null; p_rows: unknown }; Returns: unknown };
      preview_ai_stock_selection: { Args: { p_job_id: string; p_revision: number; p_row_indices: number[]; p_physical_received: boolean; p_delivery_reference?: string | null; p_distinct_delivery?: boolean }; Returns: unknown };
      approve_ai_stock_selection: { Args: { p_job_id: string; p_selection_id: string; p_revision: number; p_review_digest: string }; Returns: unknown };
      execute_ai_stock_selection_row: { Args: { p_job_id: string; p_approval_id: string; p_row_index: number }; Returns: unknown };
      get_ai_stock_review: { Args: { p_job_id?: string | null }; Returns: unknown };
      manage_ai_price_change: {
        Args: {
          p_actor_id: string;
          p_organization_id: string;
          p_action: "prepare" | "approve" | "status";
          p_operation_id: string;
          p_job_id?: string;
          p_row_index?: number;
          p_new_price_minor?: number;
          p_review_digest?: string;
          p_access_until?: string;
        };
        Returns: unknown;
      };
      close_ai_stock_review: { Args: { p_job_id: string; p_expected_revision: number | null }; Returns: unknown };
      purge_closed_ai_stock_sources: { Args: { p_retention_days?: number }; Returns: number };
      preview_ai_inventory_update: { Args: { p_operation_id: string; p_items: unknown; p_conversation_id?: string | null }; Returns: unknown };
      approve_ai_inventory_update: { Args: { p_operation_id: string; p_review_digest: string }; Returns: unknown };
      execute_ai_inventory_update: { Args: { p_operation_id: string; p_review_digest: string }; Returns: unknown };
      get_ai_inventory_operation: { Args: { p_operation_id: string }; Returns: unknown };
      record_ai_agent_run: {
        Args: {
          p_conversation_id?: string | null;
          p_provider?: 'gemini' | 'mock';
          p_model?: string;
          p_intent?: string;
          p_step_count?: number;
          p_tools_called?: string[];
          p_input_tokens?: number;
          p_output_tokens?: number;
          p_thought_tokens?: number;
          p_estimated_cost_usd?: number;
          p_latency_ms?: number;
          p_outcome?: 'completed' | 'clarify' | 'rate_limited' | 'timeout' | 'failed' | 'aborted';
          p_error_code?: string | null;
        };
        Returns: string;
      };
      purge_expired_ai_conversations: { Args: { p_days?: number }; Returns: number };
      receive_stock_at_cost: { Args: { p_receipt_id: string; p_product_id: string; p_warehouse_id: string; p_quantity: number; p_unit_cost: number; p_notes?: string | null }; Returns: number };
      receive_expiring_stock_at_cost: { Args: { p_receipt_id: string; p_product_id: string; p_warehouse_id: string; p_quantity: number; p_unit_cost: number; p_expiry_date: string; p_batch_number?: string | null; p_notes?: string | null }; Returns: number };
      create_warehouse_memo: { Args: { p_warehouse: string; p_direction: string; p_reference: string; p_items: Array<{ product_id: string; quantity: number }>; p_send?: boolean }; Returns: string };
      edit_warehouse_memo_draft: { Args: { p_memo: string; p_warehouse: string; p_direction: string; p_reference: string; p_items: Array<{ product_id: string; quantity: number }> }; Returns: void };
      send_warehouse_memo: { Args: { p_memo: string }; Returns: void };
      submit_warehouse_memo: { Args: { p_memo: string; p_items: Array<{ product_id: string; quantity: number }> }; Returns: void };
      review_warehouse_memo: { Args: { p_memo: string; p_items: Array<{ product_id: string; quantity: number }>; p_reason: string }; Returns: void };
      reverse_financial_sale: { Args: { target: string; reversal_kind: string; reversal_reason: string }; Returns: string };
      close_cash_up: { Args: { cashier: string; opened: string; counted_values: Record<string, number>; close_reason: string }; Returns: string };
      reverse_unapplied_duplicate_sale: { Args: { target: string; reversal_reason: string }; Returns: string };
      apply_sale_stock: { Args: { p_sale_id: string }; Returns: number };
      get_marketing_traction: { Args: Record<string, never>; Returns: Record<string, unknown> };
      request_discount_approval: { Args: { p_cart_snapshot: Record<string, unknown>; p_cart_hash: string; p_cart_subtotal: number; p_discount_amount: number; p_reason: string }; Returns: string };
      claim_discount_checkout: { Args: { p_request_id: string; p_checkout_id: string; p_cart_hash: string; p_cart_subtotal: number; p_discount_amount: number }; Returns: void };
      decide_discount_request: { Args: { p_request_id: string; p_approve: boolean; p_reason?: string | null }; Returns: Record<string, unknown> };
    };
    Enums: {
      [_ in never]: never;
    };
  };
};

// Suppress unused import warning
export type { NoRel };
