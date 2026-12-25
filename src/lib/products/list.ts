export function attachProductInventory<
  TProduct extends { id: string },
  TInventory extends { product_id: string; warehouse_id: string },
>(
  products: TProduct[],
  inventory: TInventory[],
  visibleWarehouseIds: Set<string> | null,
  warehouseId: string,
) {
  return products.map(product => ({
    ...product,
    inventory: inventory.filter(row =>
      row.product_id === product.id
      && (!visibleWarehouseIds || visibleWarehouseIds.has(row.warehouse_id))
      && (warehouseId === 'all' || row.warehouse_id === warehouseId),
    ),
  }));
}
