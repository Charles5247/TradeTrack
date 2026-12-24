-- A sale insert may commit remotely while its upload response is lost.
-- Replaying that exact checkout must be idempotent without reusing approval
-- for a different sale or accepting an expired, unclaimed request.
BEGIN;

DO $$
DECLARE
  definition text;
  old_used_check text := 'approval.used_at IS NOT NULL';
  new_used_check text := '(approval.used_at IS NOT NULL AND approval.sale_id IS DISTINCT FROM NEW.id)';
  old_claim_check text := 'approval.checkout_id = NEW.id AND approval.checkout_claimed_at <= approval.expires_at';
  new_claim_check text := 'COALESCE(approval.checkout_id = NEW.id AND approval.checkout_claimed_at <= approval.expires_at, false) OR (approval.used_at IS NOT NULL AND approval.sale_id = NEW.id)';
  old_consume text := 'used_at = now()';
  new_consume text := 'used_at = COALESCE(used_at, now())';
BEGIN
  definition := pg_get_functiondef('track_private.guard_financial_change()'::regprocedure);
  IF position(old_used_check IN definition) = 0
     OR position(old_claim_check IN definition) = 0
     OR position(old_consume IN definition) = 0 THEN
    RAISE EXCEPTION 'Discount approval guard changed; review idempotent checkout retry migration';
  END IF;
  definition := replace(definition, old_used_check, new_used_check);
  definition := replace(definition, old_claim_check, new_claim_check);
  definition := replace(definition, old_consume, new_consume);
  EXECUTE definition;
END $$;

COMMIT;