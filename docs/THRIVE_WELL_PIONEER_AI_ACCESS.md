# Thrive-Well pioneer AI access

This is an organization-specific AI exception. It does not alter the Standard
subscription, plan catalog, Zainpay checkout, price, or payment history. The
app and database continue to require an active business-owner account and an
active subscription. Cashiers and managers do not gain AI access.

## Rollout

1. Confirm the production app and SQL Editor both point to Supabase project
   `ajrflgewbsosthsjtvuj`. Confirm organization
   `461a56a3-86f0-4385-bc17-c2d0e3694ffa` is Thrive-Well Pharmacy and inspect
   the current `track_private.assert_ai_access()` definition and grants.
2. Apply `20261219120000_thrive_well_pioneer_ai_access.sql` through the normal
   migration workflow, once. Its identity and function guards abort on a
   mismatch. Do not change the subscription or plan row.
3. Deploy the app code from the same commit. A database-only rollout leaves the
   API entitlement check blocking access; an app-only rollout leaves the direct
   database guard blocking it.
4. Sign in as Thrive-Well's active business owner and open the Assistant. Check
   an AI request succeeds. Check a cashier, another Standard merchant, and a
   suspended/expired Thrive-Well account still cannot request AI assistance.

The code path uses the `organization_id` returned by
`verify_business_subscription()`; it does not trust a client-provided ID.
The migration writes an `AI_PIONEER_ACCESS_GRANTED` audit event. It cannot be
claimed live until the production migration and deployment are verified.
