# Lifetime Founding Offer rollout

This offer is developed on `lifetime-founding-offer` and is disabled unless the server has `LIFETIME_OFFER_ENABLED=true`. The closing instant and global slot cap live in `public.lifetime_offer_settings`; the five tier prices, product limits, cashier limits, yearly care fees, and proposed AI caps live in `public.lifetime_offer_tiers`. Prices are stored in kobo. The close is midnight Lagos time after 11 January 2027, so 11 January is included.

## Migration

Apply `supabase/migrations/20261216120000_lifetime_founding_offer.sql` through the repository migration workflow on a disposable project first. It assumes the existing merchant state, subscription plans, private offers, Zainpay checkout tables, notification outbox and audit trail are present. The migration fails if it cannot match exactly one active NGN monthly plan for each tier. It adds the lifetime billing cycle, nullable lifetime subscription expiry, purchase/payment/upgrade records, service-only RPCs, RLS, and care reminders. It does not change any merchant's current plan or charge anyone.

The migration has only been exercised against a PGlite fixture. Before production, compare target plan IDs, current constraints and function definitions with the actual schema. Confirm the target project ref matches Production `NEXT_PUBLIC_SUPABASE_URL`. Do not replay already applied migration history or assume a local fixture proves remote compatibility.

## Enablement

Keep `LIFETIME_OFFER_ENABLED` unset or `false` in every environment until the migration, checkout callbacks, offline verification, care reminders, and AI entitlement have been validated in an authorised disposable environment. Enable it only on the server aftzer that validation. Set `ZAINPAY_TEST_LIFETIME_ZAINBOX` or `ZAINPAY_LIVE_LIFETIME_ZAINBOX` (matching `ZAINPAY_MODE`) to the dedicated lifetime Zainbox code before accepting new lifetime payments. Ordinary subscriptions continue to use `*_DEFAULT_ZAINBOX`; previously reserved lifetime checkouts keep their recorded destination. The same Zainpay API credentials and `CRON_SECRET` are reused; the notification cron generates and sends care reminders. Turning the offer flag off after an active lifetime purchase does not undo that purchase. Keep the flag on while any instalment purchase is pending so the ordinary checkout guard remains in effect.

Care reminders and `care_status` do not limit merchant access. The user requested a separate enforcement flag before unpaid care can restrict features; no such restriction is implemented or enabled.

## In-app announcement

When the server flag is on and the offer is open, a Kano or Kaduna shop sees a dismissible announcement on each app load after entry messages. Business owners, managers and cashiers can see it; only the business owner gets the link to review terms and reserve the offer on the billing screen. It does not appear during POS checkout or while offline. Eligibility and prices come from the server's current offer settings and tier table. A shop with zero or one product may choose any tier. Every shop may choose a tier larger than its current catalog, but cannot choose one below its current product count. The announcement omits custom-priced shops, Enterprise, shops with an existing lifetime purchase, and shops above the largest tier. It never displays the number of slots used or remaining. The ordinary monthly plans remain available. Apply `20261218120000_lifetime_offer_any_current_product_count.sql` after the original lifetime migration before enabling this behavior in production.

## Remaining launch work

### Marvellous San private founding offer

The supplied poster is a separate, organization-specific commercial offer, valid through 11 January 2027. Its three choices are (1) continue the existing ₦45,000 monthly custom agreement, (2) pay ₦200,000 once for lifetime Starter platform access plus ₦20,000 monthly for custom features, cloud and support, or (3) pay ₦1,200,000 in four ₦300,000 instalments for lifetime Standard and existing custom features, then ₦60,000 yearly cloud and support from year two. Its one-business, non-transferable, AI-limit and full-payment terms also apply. This poster must be visible only to Marvellous San's organization and must not appear in the public Kano/Kaduna tier picker.

The current `lifetime_custom_deals` row can describe only one price, tier, care fee and instalment count. It cannot represent all three choices or the continuing monthly fee in choice 2. Do not map either private choice to a public lifetime tier or start a Zainpay checkout from a poster alone. Before enabling private purchase, add a versioned organization-scoped offer and acceptance record, a separately reconciled recurring charge for choice 2, a four-payment private schedule for choice 3, and owner-only administration with audit history. Preserve the existing ₦45,000 monthly subscription and its Zainpay payment setup. A poster may advertise the private terms with a contact-support action until the separate checkout contract is implemented and verified.

`20261220120000_marvellous_private_lifetime_poster.sql` adds the informational poster. It checks the exact organization and existing ₦45,000 private monthly offer before inserting anything. The merchant announcement endpoint serves the three quotes only to that organization, with a support contact action. It does not create a purchase, charge a card or change entitlements. Rehearse the migration against the intended database before applying it to production.

- The tier table records AI ceilings of 0, 0, 100, 200 and 400 monthly requests. The effective lower-of-tier-and-monthly-plan entitlement, usage count, reset, bulk parsing count and clear cap error need integration with the AI entitlement path. This crosses the requested billing-only scope. The offer must remain disabled until that is done.
- Care fee payment collection and `paid` status recording require an explicit payment product and reconciliation design. Current code tracks due dates and sends reminders but cannot collect or reconcile the second-year fee.
- Rehearse the migration on the full schema and test a real sandbox Zainpay round trip, including delayed and repeated callbacks. No production database or payment was touched in this branch.
- Review the exact treatment of already active private offers. The migration marks them `custom_pricing`; a platform owner may set a separate lifetime custom deal, but the existing private subscription price stays unchanged.

The user terms are versioned `2026-12-16`. An upgrade charges the difference between tier prices and updates the care fee only after the verified upgrade payment.
