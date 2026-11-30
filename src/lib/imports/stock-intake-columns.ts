const columns = {
  name: ['name', 'product', 'productname', 'item', 'itemname'],
  sku: ['sku', 'productcode', 'itemcode'],
  barcode: ['barcode', 'ean', 'upc', 'gtin'],
  opening_stock: ['openingstock', 'quantity', 'qty', 'receivedquantity', 'quantityreceived', 'unitsreceived'],
  cost_price: ['cost', 'costprice', 'buyingcost', 'unitcost', 'purchaseprice', 'buyingprice', 'unitbuyingcost'],
  selling_price: ['sellingprice', 'retailprice', 'saleprice', 'unitsellingprice'],
  source_unit: ['unit', 'uom', 'unitofmeasure', 'stockunit', 'packsize'],
} as const;

export type StockColumn = keyof typeof columns;
export const stockColumns = Object.keys(columns) as StockColumn[];
const aliases = new Map<string, StockColumn>(stockColumns.flatMap(field => columns[field].map(alias => [alias, field])));

export function stockColumn(label: string) {
  return aliases.get(label.toLowerCase().replace(/[^a-z0-9]/g, ''));
}
