import { beforeEach, expect, it, vi } from 'vitest';
const mock = vi.hoisted(() => ({ context: vi.fn(), rpc: vi.fn(), from: vi.fn(), provider: vi.fn(), adapter: vi.fn() }));
vi.mock('@/lib/auth/api-context', () => ({ apiContext: mock.context }));
vi.mock('@/lib/ai/provider', () => ({ getAIProvider: mock.provider }));
vi.mock('@/lib/ai/local-price', () => ({ isLocalPriceSearchEnabled: () => false }));
vi.mock('@/lib/ai/delivery', () => ({ deliveryAdapter: mock.adapter }));
import { GET, POST } from '@/app/api/ai/route';
import { PLAN_ORDER, THRIVE_WELL_PIONEER_ORG_ID } from '../entitlement';
import { scrubStockIntakePii } from '@/lib/ai/pii-scrub';
import { prepareStockSpreadsheet } from '@/lib/ai/stock-spreadsheet';
import { readStockIntakeSpreadsheet } from '@/lib/imports/stock-intake-file';
import type { ImportRow } from '@/lib/imports/preview';
import * as XLSX from 'xlsx';
beforeEach(() => {
  vi.resetAllMocks();
  mock.context.mockResolvedValue({ db: { rpc: mock.rpc, from: mock.from }, org: 'own-org', profile: { id: 'own-user', email: 'owner@example.test' } });
  mock.rpc.mockImplementation(async (name: string) => ({ data: name === 'verify_business_subscription' ? { active: true, plan_id: PLAN_ORDER[2], server_time: '2026-09-01' } : 'job-1', error: null }));
  mock.adapter.mockReturnValue({ enabled: false });
});
const getRequest = () => new Request('http://localhost/api/ai');
const request = (body: Record<string, unknown>) => new Request('http://localhost/api/ai', { method: 'POST', body: JSON.stringify(body) });
it('enforces server entitlement on reads and every action', async () => {
  mock.rpc.mockResolvedValue({ data: { active: true, plan_id: PLAN_ORDER[0], server_time: '2026-09-01' }, error: null });
  expect((await GET(getRequest())).status).toBe(403);
  for (const action of ['inventory', 'insights', 'approve', 'preferences', 'deliver']) {
    expect((await POST(request({ action, confirm: true }))).status).toBe(403);
  }
  expect(mock.from).not.toHaveBeenCalled(); expect(mock.provider).not.toHaveBeenCalled();
});
it('permits the active Thrive-Well owner pioneer exception without changing plan', async () => {
  mock.rpc.mockImplementation(async (name: string) => ({
    data: name === 'verify_business_subscription'
      ? { active: true, organization_id: THRIVE_WELL_PIONEER_ORG_ID, plan_id: PLAN_ORDER[1], server_time: '2026-09-01' }
      : 'job-1',
    error: null,
  }));
  mock.from.mockReturnValue({ select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }) });
  mock.provider.mockReturnValue({ name: 'mock', stub: true });
  expect((await GET(getRequest())).status).toBe(200);
});
it('requires a business owner for every assistant request', async () => {
  await GET(getRequest());
  await POST(request({ action: 'preferences', confirm: true }));
  expect(mock.context).toHaveBeenCalledWith(['business_owner']);
});
it('requires explicit confirmation before approvals, preferences or deliveries', async () => {
  for (const action of ['approve','preferences','deliver']) {
    const response = await POST(request({ action })); expect(response.status).toBe(400);
    expect((await response.json()).error).toContain('confirm');
  }
  expect(mock.rpc.mock.calls.every(([name]) => name === 'verify_business_subscription')).toBe(true);
});
it('scrubs emails and phones before storing source or invoking the provider while preserving 13-digit barcodes', async () => {
  const mapInventory = vi.fn().mockResolvedValue([{ name: 'Rice', sku: 'RICE' }]);
  mock.provider.mockReturnValue({ stub: true, mapInventory });
  const response = await POST(request({
    action: 'inventory',
    text: 'Rice 5 100 0801234567890 owner@example.test +234 800 123 4567, 0801 234 5678',
    organization_id: 'other-org',
  }));
  expect(response.status).toBe(200);
  expect(mapInventory.mock.calls[0][0]).toContain('0801234567890');
  expect(mapInventory.mock.calls[0][0]).not.toContain('owner@example.test');
  expect(mapInventory.mock.calls[0][0]).not.toContain('+234');
  expect(mapInventory.mock.calls[0][0]).not.toContain('0801 234 5678');
  expect(mock.rpc.mock.calls.map(([name]) => name)).toEqual(['verify_business_subscription', 'reserve_ai_job', 'attach_ai_stock_source', 'finish_ai_job']);
  expect(mock.rpc).toHaveBeenCalledWith('attach_ai_stock_source', expect.objectContaining({
    p_kind: 'text',
    p_content: 'Rice 5 100 0801234567890 [email removed] [phone removed], [phone removed]',
    p_metadata: { purpose: 'stock_intake' },
  }));
  expect(mock.from).not.toHaveBeenCalled();
});

it('preserves trailing quantities after + international phones and never merges TSV/XLSX columns across tabs', () => {
  expect(scrubStockIntakePii('Supplier +234 803 123 4567 12 bags Rice')).toBe(
    'Supplier [phone removed] 12 bags Rice',
  );
  expect(scrubStockIntakePii('Supplier +234 803 123 4567 500')).toBe(
    'Supplier [phone removed] 500',
  );
  expect(scrubStockIntakePii('Supplier +234 8031234567 500')).toBe(
    'Supplier [phone removed] 500',
  );
  expect(
    scrubStockIntakePii(
      'Calls: +234 800 123 4567, +234-803-123-4567, +234 (803) 123-4567, +44 20 7946 0958, +1 415 555 0199',
    ),
  ).toBe(
    'Calls: [phone removed], [phone removed], [phone removed], [phone removed], [phone removed]',
  );
  expect(
    scrubStockIntakePii(
      'Trunk: +234 (0)803 123 4567, +234 (0)803-123-4567, +234 (0)8031234567, +44 (0)20 7946 0958, +44 (0)7911 123456, +234 (0) 803 123 4567',
    ),
  ).toBe(
    'Trunk: [phone removed], [phone removed], [phone removed], [phone removed], [phone removed], [phone removed]',
  );
  expect(scrubStockIntakePii('Supplier +234 (0)803 123 4567 12 bags Rice')).toBe(
    'Supplier [phone removed] 12 bags Rice',
  );
  expect(scrubStockIntakePii('Supplier +234 (0)803 123 4567 500')).toBe(
    'Supplier [phone removed] 500',
  );
  expect(
    scrubStockIntakePii(
      'Double-zero: 00234 (0) 803-123-4567, 00234 (0)803 123 4567, 00234 803 123 4567, 0044 (0) 20 7946 0958, 00 234 (0) 803 123 4567',
    ),
  ).toBe(
    'Double-zero: [phone removed], [phone removed], [phone removed], [phone removed], [phone removed]',
  );
  expect(scrubStockIntakePii('Supplier 00234 (0) 803-123-4567 12 bags Rice')).toBe(
    'Supplier [phone removed] 12 bags Rice',
  );
  expect(
    scrubStockIntakePii(
      'Barcodes: 5901234123457, 070123456789, 0801234567890, 0012345678905, 007012345678; SKUs: SKU-0803-123-4567, SKU-00234-803-123-4567, 00234-803-123-4567-99',
    ),
  ).toBe(
    'Barcodes: 5901234123457, 070123456789, 0801234567890, 0012345678905, 007012345678; SKUs: SKU-0803-123-4567, SKU-00234-803-123-4567, 00234-803-123-4567-99',
  );
  const stress = `${'+1 234 567 8901 '.repeat(3000)}+123456789012345678901234567890`;
  const startedAt = performance.now();
  expect(scrubStockIntakePii(stress)).toContain('[phone removed]');
  expect(performance.now() - startedAt).toBeLessThan(250);

  const tsv = 'name\tcode\tcol3\tcol4\tcol5\topening_stock\nItemA\t0803\t123\t4567\t00\t5\nItemB\t+234\t803\t123\t4567\t8';
  const scrubbedTsv = scrubStockIntakePii(tsv);
  expect(scrubbedTsv).toBe(tsv);
  const parsed = prepareStockSpreadsheet('xlsx', scrubbedTsv);
  expect('rows' in parsed).toBe(true);
  if ('rows' in parsed) {
    expect(parsed.rows[0]).toMatchObject({ name: 'ItemA', opening_stock: '5' });
    expect(parsed.rows[1]).toMatchObject({ name: 'ItemB', opening_stock: '8' });
  }
});

it('rejects an account-switch precondition before storing source or invoking the provider', async () => {
  const response = await POST(new Request('http://localhost/api/ai', { method: 'POST',
    headers: { 'X-Track-Expected-Owner': 'another-owner' }, body: JSON.stringify({ action: 'inventory', text: 'Rice 4' }) }));
  expect(response.status).toBe(409);
  expect((await response.json()).code).toBe('ACCOUNT_CHANGED');
  expect(mock.rpc.mock.calls.map(([name]) => name)).toEqual(['verify_business_subscription']);
  expect(mock.provider).not.toHaveBeenCalled();
});

it.each<Record<string, string>>([
  { Origin: 'https://foreign.example', Host: 'localhost' },
  { 'Sec-Fetch-Site': 'cross-site' },
])('blocks cross-origin GET and POST requests before authentication: %j', async headers => {
  expect((await GET(new Request('http://localhost/api/ai', { headers }))).status).toBe(403);
  expect((await POST(new Request('http://localhost/api/ai', { method: 'POST', headers, body: '{}' }))).status).toBe(403);
  expect(mock.context).not.toHaveBeenCalled();
});

it('maps auth failures, rate limits, and internal errors without leaking internal messages', async () => {
  mock.context.mockRejectedValueOnce(new Error('Sign in required'));
  expect((await GET(new Request('http://localhost/api/ai'))).status).toBe(401);

  mock.context.mockRejectedValueOnce(new Error('Permission denied'));
  expect((await POST(request({ action: 'preferences', confirm: true }))).status).toBe(403);

  mock.rpc.mockImplementationOnce(async () => ({ data: { active: true, plan_id: PLAN_ORDER[2], server_time: '2026-09-01' }, error: null }))
    .mockImplementationOnce(async () => ({ data: null, error: { message: 'AI request limit reached. Try again later' } }));
  mock.provider.mockReturnValue({ stub: true, mapInventory: vi.fn() });
  expect((await POST(request({ action: 'inventory', text: 'Rice 4' }))).status).toBe(429);

  mock.rpc.mockImplementationOnce(async () => ({ data: { active: true, plan_id: PLAN_ORDER[2], server_time: '2026-09-01' }, error: null }))
    .mockImplementationOnce(async () => ({ data: null, error: { message: 'relation internal_secret_table does not exist' } }));
  const failure = await POST(request({ action: 'inventory', text: 'Rice 4' }));
  expect(failure.status).toBe(503);
  expect(JSON.stringify(await failure.json())).not.toContain('internal_secret_table');
});

it('retains original CSV text separately from prepared provider input', async () => {
  mock.provider.mockReturnValue({ stub: true, mapInventory: vi.fn().mockResolvedValue([{ name: 'Rice' }]) });
  const response = await POST(request({ action: 'inventory', text: 'name\tquantity\nRice\t4',
    source: { kind: 'csv', text: 'name,quantity\n"Rice",4', file_name: 'stock.csv' } }));
  expect(response.status).toBe(200);
  expect(mock.rpc).toHaveBeenCalledWith('attach_ai_stock_source', { p_job_id: 'job-1', p_kind: 'csv',
    p_content: 'name,quantity\n"Rice",4', p_metadata: { purpose: 'stock_intake', file_name: 'stock.csv' } });
});

it('returns the entitled assistant status when the model is unavailable', async () => {
  mock.from.mockReturnValue({ select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null }) }) }) }) });
  mock.provider.mockImplementation(() => { throw new Error('private provider configuration'); });
  const response = await GET(getRequest());
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    provider: 'unavailable', providerAvailable: false, stub: false,
    capabilities: { inventoryPhoto: false, inventoryVoice: false, invoicePhoto: false },
  });
});

it.each([128, 256])('keeps all %i labelled CSV rows and bypasses Gemini', async count => {
  mock.provider.mockImplementation(() => { throw new Error('Unavailable'); });
  const source = ['Product name,SKU,Barcode,Quantity,Unit cost,Selling price,Unit',
    ...Array.from({ length: count }, (_, index) => `"Supplier, item ${index}",SKU-${index},0000${index},4,190.15,250,carton`),
  ].join('\r\n');
  const response = await POST(request({ action: 'inventory', text: 'Ignored stale input', source: { kind: 'csv', text: source, file_name: 'stock.csv' } }));
  expect(response.status).toBe(200);
  const draft = await response.json() as { rows: ImportRow[] };
  expect(draft.rows).toHaveLength(count);
  expect(draft.rows[0]).toMatchObject({ name: 'Supplier, item 0', sku: 'SKU-0', barcode: '00000', source_reference: 'CSV line 2', cost_price: '190.15', opening_stock: '4', stock_unit: 'carton' });
  expect(draft.rows.at(-1)).toMatchObject({ name: `Supplier, item ${count - 1}`, source_reference: `CSV line ${count + 1}` });
  expect(mock.provider).not.toHaveBeenCalled();
  expect(mock.rpc).toHaveBeenCalledWith('finish_ai_job', { job: 'job-1', output: { rows: draft.rows, stub: false }, failed: false });
  expect(mock.rpc.mock.calls.map(([name]) => name)).toEqual(['verify_business_subscription', 'reserve_ai_job', 'attach_ai_stock_source', 'finish_ai_job']);
});

it.each([128, 256])('keeps %i Excel row numbers, leading zero identifiers and raw numeric precision', async count => {
  const book = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet([]);
  XLSX.utils.sheet_add_aoa(sheet, [['Name', 'SKU', 'Quantity', 'Unit cost', 'Unit'],
    ['Fish\nPremium', 45, 6, 19.141, 'bag'], [],
    ...Array.from({ length: count - 1 }, (_, index) => [`Item ${index + 1}`, `SKU-${index + 1}`, 4, 12.5, 'bag']),
  ], { origin: 'A3' });
  sheet.B4.z = '0000';
  sheet.D4.z = '0.00';
  XLSX.utils.book_append_sheet(book, sheet, 'Stock');
  const bytes = XLSX.write(book, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer;
  const source = await readStockIntakeSpreadsheet(new File([bytes], 'stock.xlsx'));
  const response = await POST(request({ action: 'inventory', source }));
  expect(response.status).toBe(200);
  const { rows } = await response.json() as { rows: ImportRow[] };
  expect(rows).toHaveLength(count);
  expect(rows[0]).toMatchObject({ name: 'Fish Premium', sku: '0045', cost_price: '', source_reference: 'Worksheet row 4' });
  expect(rows[1]).toMatchObject({ name: 'Item 1', opening_stock: '4', cost_price: '12.5', source_reference: 'Worksheet row 6' });
  expect(rows.at(-1)).toMatchObject({ name: `Item ${count - 1}`, source_reference: `Worksheet row ${count + 4}` });
  expect(mock.provider).not.toHaveBeenCalled();
  expect(mock.rpc).toHaveBeenCalledWith('attach_ai_stock_source', expect.objectContaining({ p_kind: 'xlsx', p_content: source.text }));
});

it('holds a duplicate header before reserving any draft or sending data to Gemini', async () => {
  const response = await POST(request({ action: 'inventory', source: { kind: 'csv', text: 'Name,Qty,Quantity\nRice,6,2' } }));
  expect(response.status).toBe(400);
  expect((await response.json()).error).toContain('more than one column');
  expect(mock.rpc).toHaveBeenCalledOnce();
  expect(mock.provider).not.toHaveBeenCalled();
});

it('refuses a fallback that loses original rows, even with an otherwise good extraction', async () => {
  const mapInventory = vi.fn().mockResolvedValue([{ name: 'Rice', opening_stock: '4', source_reference: 'CSV line 2' }]);
  mock.provider.mockReturnValue({ stub: false, mapInventory });
  const response = await POST(request({ action: 'inventory', source: { kind: 'csv', text: 'Description,Quantity\nRice,4\nBeans,2' } }));
  expect(response.status).toBe(400);
  expect((await response.json()).error).toContain('verify every spreadsheet row');
  expect(mock.rpc).toHaveBeenLastCalledWith('finish_ai_job', { job: 'job-1', output: { error: 'Generation failed' }, failed: true });
});

it('uses fallback suggestions only for source-backed identifiers and preserves the quantity in its labelled column', async () => {
  const mapInventory = vi.fn().mockResolvedValue([
    { name: 'Invented', opening_stock: '10', cost_price: '100', source_reference: 'CSV line 4' },
    { name: 'Rice', sku: '4', opening_stock: '200', cost_price: '200', source_reference: 'CSV line 2' },
  ]);
  mock.provider.mockReturnValue({ stub: false, mapInventory });
  const response = await POST(request({ action: 'inventory',
    source: { kind: 'csv', text: 'Description;Quantity;Line total\r\nRice;4;200\r\n\r\nBeans;2;100' } }));
  expect(response.status).toBe(200);
  const { rows } = await response.json() as { rows: ImportRow[] };
  expect(rows).toMatchObject([
    { name: 'Rice', sku: '', opening_stock: '4', cost_price: '', source_reference: 'CSV line 2' },
    { name: '', opening_stock: '2', cost_price: '', source_reference: 'CSV line 4' },
  ]);
  expect(mapInventory).toHaveBeenCalledOnce();
});

it('rejects large unknown-header sheets before reserving a draft', async () => {
  const text = ['Description,Shipped', ...Array.from({ length: 41 }, () => 'Item,4')].join('\n');
  const response = await POST(request({ action: 'inventory', source: { kind: 'csv', text } }));
  expect(response.status).toBe(400);
  expect((await response.json()).error).toContain('Product name and Quantity');
  expect(mock.rpc).toHaveBeenCalledOnce();
  expect(mock.provider).not.toHaveBeenCalled();
});
it('records provider failures without executing an import or exposing raw internal errors', async () => {
  mock.provider.mockReturnValue({ stub: true, mapInventory: vi.fn().mockRejectedValue(new Error('secret-provider-stack')) });
  const response = await POST(request({ action: 'inventory', text: 'Rice 5 100' }));
  expect(response.status).toBe(503);
  expect(JSON.stringify(await response.json())).not.toContain('secret-provider-stack');
  expect(mock.rpc).toHaveBeenLastCalledWith('finish_ai_job', { job: 'job-1', output: { error: 'Generation failed' }, failed: true });
});
it('keeps photo and voice stock extraction as owner-reviewed drafts and scrubs voice PII', async () => {
  const mapInventoryImage = vi.fn().mockResolvedValue([{ name: 'Rice', opening_stock: '5' }]);
  const transcribeInventoryAudio = vi.fn().mockResolvedValue('Rice 5 100 owner@example.test 08012345678');
  const mapInventory = vi.fn().mockResolvedValue([{ name: 'Rice', opening_stock: '5' }]);
  mock.provider.mockReturnValue({ stub: false, mapInventoryImage, transcribeInventoryAudio, mapInventory });
  const image = await POST(request({ action: 'inventory_image', image: 'data:image/jpeg;base64,YWJj' }));
  expect(image.status).toBe(200);
  expect((await image.json()).rows).toEqual([{ name: 'Rice', opening_stock: '5' }]);
  const voice = await POST(request({ action: 'inventory_audio', audio: 'data:audio/webm;base64,YWJj' }));
  expect(voice.status).toBe(200);
  expect(transcribeInventoryAudio).toHaveBeenCalledOnce();
  expect(mapInventory).toHaveBeenCalledWith('Rice 5 100 [email removed] [phone removed]');
  expect(mock.rpc.mock.calls.filter(([name]) => name === 'approve_ai_job')).toHaveLength(0);
});
it('marks invoice extraction as an invoice job and never applies stock', async () => {
  const mapInvoiceImage = vi.fn().mockResolvedValue([{ name: 'Peak Milk', opening_stock: '4', cost_price: '120' }]);
  mock.provider.mockReturnValue({ stub: false, mapInvoiceImage });
  const response = await POST(request({ action: 'invoice_image', image: 'data:image/jpeg;base64,YWJj' }));
  expect(response.status).toBe(200);
  expect(mock.rpc).toHaveBeenLastCalledWith('finish_ai_job', {
    job: 'job-1', output: { rows: [{ name: 'Peak Milk', opening_stock: '4', cost_price: '120' }], source: 'invoice', stub: false }, failed: false,
  });
  expect(mock.rpc.mock.calls.some(([name]) => name.startsWith('apply_'))).toBe(false);
});

function aggregateRecords(invalidQuantity = false) {
  const records: Record<string, unknown[]> = {
    warehouses: [{ id: 'w1', name: 'Main Store', is_main: true }],
    products: [{ id: 'p1', name: 'Rice', sku: 'RICE', cost_price: 100, status: 'active' }],
    inventory: [{ id: 'i1', product_id: 'p1', warehouse_id: 'w1', quantity: invalidQuantity ? null : 10 }],
    sales: [
      { id: 's1', warehouse_id: 'w1', total: 400, amount_paid: 400, change_amount: 0, payment_method: 'cash', status: 'completed', created_at: new Date().toISOString(), cashier_id: 'cashier', sale_items: [{ product_id: 'p1', quantity: 2, unit_price: 200, cost_price: 100, total: 400 }] },
      { id: 's2', warehouse_id: 'w1', total: 300, amount_paid: 300, change_amount: 0, payment_method: 'cash', status: 'completed', created_at: new Date().toISOString(), cashier_id: 'cashier', sale_items: [] },
      { id: 's3', warehouse_id: 'w1', total: 50, amount_paid: 50, change_amount: 0, payment_method: 'cash', status: 'cancelled', created_at: new Date().toISOString(), cashier_id: 'cashier', sale_items: [] },
    ],
    financial_reversals: [{ id: 'r1', sale_id: 's2', kind: 'void' }],
  };
  const chains: Array<{ eq: ReturnType<typeof vi.fn> }> = [];
  mock.from.mockImplementation((table: string) => {
    const chain = { select: vi.fn(), eq: vi.fn(), order: vi.fn(), range: vi.fn().mockResolvedValue({ data: records[table], error: null }) };
    chain.select.mockReturnValue(chain); chain.eq.mockReturnValue(chain); chain.order.mockReturnValue(chain);
    chains.push(chain); return chain;
  });
  return chains;
}

it('validates business records and sends deterministic scoped totals to the insight provider', async () => {
  const chains = aggregateRecords();
  const insights = vi.fn().mockResolvedValue([{ title: 'Sales', message: 'Reviewed figures', source: 'organization-data-only' }]);
  mock.provider.mockReturnValue({ stub: true, insights });
  const response = await POST(request({ action: 'insights', organization_id: 'foreign-org' }));
  expect(response.status).toBe(200);
  expect(insights).toHaveBeenCalledWith(expect.objectContaining({
    productCount: 1, salesTotal: 400, saleCount: 1,
  }), undefined);
  expect(chains).toHaveLength(5);
  expect(chains.every(chain => chain.eq.mock.calls.some(call => call[0] === 'organization_id' && call[1] === 'own-org'))).toBe(true);
});

it('refuses malformed analytical records instead of converting unknown stock into a numerical claim', async () => {
  aggregateRecords(true); const insights = vi.fn();
  mock.provider.mockReturnValue({ stub: true, insights });
  expect((await POST(request({ action: 'insights' }))).status).toBe(400);
  expect(insights).not.toHaveBeenCalled();
  expect(mock.rpc).toHaveBeenLastCalledWith('finish_ai_job', { job: 'job-1', output: { error: 'Generation failed' }, failed: true });
});
