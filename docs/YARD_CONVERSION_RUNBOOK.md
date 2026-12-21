# Convert an existing whole-yard product

New products can use decimal yard quantities through the `half-yard` ledger unit. An existing `yard` product with sales or stock history must keep its original ID and unit so old receipts remain correct. Migration `20261220140000_yard_product_conversion.sql` adds an atomic replacement operation; it does not convert any merchant automatically. The business owner can start it from the existing product form after the migration is deployed.

## Before a merchant conversion

1. Confirm the production Supabase project, applied migration, merchant organization, product ID, owner ID, and a **new** SKU. The source must be an active, non-medical `yard` product. Do not change its unit in the product form.
2. Ask the shop to stop selling, receiving, transferring, and adjusting this SKU temporarily. Every device that used the shop must come online and finish its pending uploads. Check each device's offline queue and drafts. A server query cannot prove that another device has no unsent IndexedDB work.
3. Close open purchase orders, transfers, vendor transactions, and warehouse memos that reference this product. The RPC also rejects unresolved expiry batches and any open warehouse memo in the organization.
4. Check that both old selling and cost prices divide into two exact kobo values. If one price contains an odd number of kobo, agree on the replacement half-yard price separately; the RPC refuses to round.
5. With sales paused, read the source inventory from the server, ordered by `warehouse_id`, and prepare this exact JSON array for `p_expected_inventory`:

   ```json
   [{"warehouse_id":"<warehouse UUID>","quantity":5}]
   ```

   Include **every** warehouse row, including zero rows. If there are none, use `[]`.
6. The business owner opens the whole-yard product and selects **Enable half-yard sales**. The app checks this device's queued changes, asks the owner to confirm every shop device has finished uploading, and calls the authenticated server route. That route checks the active owner and organization, reads current stock, then calls `convert_yard_product_to_half_yard` with a service-role server client. The same operation ID can be retried safely after a lost response. The service key never enters the browser. For assisted support conversion, record the owner's approval and reason and call the same RPC server-side.
7. Confirm the old product is inactive, new stock in each warehouse is exactly twice the old whole-yard count, the new unit is `half-yard`, selling and cost prices are half, and old receipts still reference the old product. The barcode must resolve to the replacement SKU only. Verify the audit entry and inform each device to refresh its catalog before resuming sales. The converting device retires its cached source and downloads the replacement; if that download fails, it must reconnect and refresh before selling.

The migration rejects subsequent writes to the retired product. A device that was offline and still holds an old sale or stock change will show a sync conflict; preserve that queue item and reconcile it explicitly against the old sale and replacement product. Never delete the queue blindly or re-run a sale. A later return of an old sale can similarly require a supervised compensating stock movement into the replacement SKU.

The operation cannot safely proceed merely because one device reports “online.” If all devices cannot be accounted for, leave the original product active and create a separate half-yard product for *new* stock, then reconcile the physical inventory when the shop can pause.
