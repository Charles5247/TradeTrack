import { apiContext } from '@/lib/auth/api-context';
import { assertExpectedAccount } from '@/lib/auth/expected-account';
import { sameRequestOrigin } from '@/lib/auth/same-origin';
import { AIApiError, mapAIRpcError, toAIApiErrorResponse } from '@/lib/ai/api-error';
import { hasAIEntitlement } from '@/lib/ai/entitlement';
import { retrySupabaseRpc } from '@/lib/ai/transient-retry';
import {
  inventoryOperationRecordSchema,
  inventoryUpdateActionSchema,
  uuidSchema,
  type InventoryOperationRecord,
  type InventoryUpdateRequestItem,
} from '@/lib/ai/inventory-update-contract';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

function toRpcItem(item: InventoryUpdateRequestItem): Record<string, unknown> {
  if (item.kind === 'stock_adjustment') {
    return {
      kind: item.kind,
      product_id: item.productId,
      warehouse_id: item.warehouseId,
      ...(item.quantityDelta !== undefined ? { quantity_delta: item.quantityDelta } : {}),
      ...(item.countedQuantity !== undefined ? { counted_quantity: item.countedQuantity } : {}),
      reason_code: item.reasonCode,
      note: item.note,
    };
  }
  if (item.kind === 'reorder_level_update') {
    return {
      kind: item.kind,
      product_id: item.productId,
      warehouse_id: item.warehouseId,
      new_min_stock_level: item.newMinStockLevel,
    };
  }
  return {
    kind: item.kind,
    product_id: item.productId,
    new_selling_price_minor: item.newSellingPriceMinor,
  };
}

function mapOperationRow(row: {
  id: string;
  organization_id: string;
  owner_id: string;
  conversation_id: string | null;
  status: string;
  review_digest: string;
  requested_items: unknown[];
  preview_items: unknown[];
  result: Record<string, unknown> | null;
  expires_at: string;
  approved_at: string | null;
  executed_at: string | null;
  created_at: string;
}): InventoryOperationRecord {
  const computedStatus =
    row.status === 'previewed' && Date.parse(row.expires_at) <= Date.now()
      ? 'expired'
      : row.status;
  return inventoryOperationRecordSchema.parse({
    operationId: row.id,
    organizationId: row.organization_id,
    ownerId: row.owner_id,
    conversationId: row.conversation_id,
    status: computedStatus,
    reviewDigest: row.review_digest,
    requestedItems: row.requested_items,
    previewItems: row.preview_items,
    result: row.result,
    expiresAt: row.expires_at,
    approvedAt: row.approved_at,
    executedAt: row.executed_at,
    createdAt: row.created_at,
  });
}

function mapOperationOutcomeResponse(operation: InventoryOperationRecord) {
  if (operation.status === 'conflict') {
    return Response.json(
      {
        code: 'STALE_PREVIEW',
        error: 'Stock or price changed since preview. Refresh and review again.',
        operation,
      },
      { status: 409, headers: NO_STORE },
    );
  }
  if (operation.status === 'expired') {
    return Response.json(
      {
        code: 'APPROVAL_EXPIRED',
        error: 'This review expired. Prepare a fresh preview.',
        operation,
      },
      { status: 409, headers: NO_STORE },
    );
  }
  return Response.json({ operation }, { headers: NO_STORE });
}

function errorResponse(cause: unknown, unavailableMessage: string) {
  const res = toAIApiErrorResponse(cause, unavailableMessage);
  res.headers.set('Cache-Control', 'private, no-store');
  return res;
}

export async function GET(request: Request) {
  try {
    if (!sameRequestOrigin(request)) {
      throw new AIApiError(403, 'FORBIDDEN', 'Open the assistant from this application.');
    }
    const { db, org, profile } = await apiContext(['business_owner']);
    assertExpectedAccount(request, profile);

    const operationId = new URL(request.url).searchParams.get('operationId');
    if (operationId !== null) {
      if (!uuidSchema.safeParse(operationId).success) {
        throw new AIApiError(400, 'INVENTORY_UPDATE_INVALID', 'Invalid operation ID.');
      }
      const { data, error } = await db.rpc('get_ai_inventory_operation', {
        p_operation_id: operationId,
      });
      if (error) throw mapAIRpcError(error.message);
      return Response.json(
        { operation: inventoryOperationRecordSchema.parse(data) },
        { headers: NO_STORE },
      );
    }

    const { data, error } = await db
      .from('ai_inventory_operations')
      .select('id,organization_id,owner_id,conversation_id,status,review_digest,requested_items,preview_items,result,expires_at,approved_at,executed_at,created_at')
      .eq('organization_id', org)
      .eq('owner_id', profile.id)
      .order('created_at', { ascending: false })
      .limit(25);

    if (error) {
      throw new AIApiError(503, 'AI_UNAVAILABLE', 'Could not load inventory updates right now.');
    }

    return Response.json(
      { operations: (data ?? []).map(mapOperationRow) },
      { headers: NO_STORE },
    );
  } catch (cause) {
    return errorResponse(cause, 'Could not load inventory updates right now.');
  }
}

export async function POST(request: Request) {
  try {
    if (!sameRequestOrigin(request)) {
      throw new AIApiError(403, 'FORBIDDEN', 'Open the assistant from this application.');
    }
    const { db, profile } = await apiContext(['business_owner']);
    assertExpectedAccount(request, profile);

    const body = inventoryUpdateActionSchema.parse(await request.json());

    if (body.action !== 'status') {
      const { data: sub, error: subErr } = await retrySupabaseRpc(async () => db.rpc('verify_business_subscription'));
      if (subErr) {
        throw new AIApiError(503, 'AI_UNAVAILABLE', 'Assistant service is unavailable right now.');
      }
      if (!sub || !hasAIEntitlement(sub)) {
        throw new AIApiError(403, 'AI_ENTITLEMENT_REQUIRED', 'AI requires an active introductory period or Growth plan and above.');
      }
    }

    if (body.action === 'preview') {
      const { data, error } = await db.rpc('preview_ai_inventory_update', {
        p_operation_id: body.operationId,
        p_items: body.items.map(toRpcItem),
        p_conversation_id: body.conversationId ?? null,
      });
      if (error) throw mapAIRpcError(error.message);
      return mapOperationOutcomeResponse(inventoryOperationRecordSchema.parse(data));
    }

    if (body.action === 'approve') {
      const { data, error } = await retrySupabaseRpc(async () => db.rpc('approve_ai_inventory_update', {
        p_operation_id: body.operationId,
        p_review_digest: body.reviewDigest,
      }));
      if (error) throw mapAIRpcError(error.message);
      return mapOperationOutcomeResponse(inventoryOperationRecordSchema.parse(data));
    }

    if (body.action === 'execute') {
      const { data, error } = await retrySupabaseRpc(async () => db.rpc('execute_ai_inventory_update', {
        p_operation_id: body.operationId,
        p_review_digest: body.reviewDigest,
      }));
      if (error) throw mapAIRpcError(error.message);
      return mapOperationOutcomeResponse(inventoryOperationRecordSchema.parse(data));
    }

    // action === 'status' (lost-response recovery)
    const { data, error } = await retrySupabaseRpc(async () => db.rpc('get_ai_inventory_operation', {
      p_operation_id: body.operationId,
    }));
    if (error) throw mapAIRpcError(error.message);
    return Response.json(
      { operation: inventoryOperationRecordSchema.parse(data) },
      { headers: NO_STORE },
    );
  } catch (cause) {
    return errorResponse(cause, 'Could not process inventory update right now.');
  }
}
