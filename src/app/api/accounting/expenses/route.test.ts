import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ context: vi.fn(), from: vi.fn() }));
vi.mock('@/lib/auth/api-context', () => ({ apiContext: mocks.context }));
import { POST } from './route';

const expenseId = '20000000-0000-4000-8000-000000000001';
const post = (body: Record<string, unknown>) => POST(new Request('https://app.example/api/accounting/expenses', { method: 'POST', body: JSON.stringify(body) }));
const entry = { id: expenseId, amount: 5000, payment_source: 'cash', category: 'loading', description: 'Paid unloading staff' };

function lookup(data: unknown) {
  const chain = { select: vi.fn(), eq: vi.fn(), maybeSingle: vi.fn(), insert: vi.fn() };
  chain.select.mockReturnValue(chain);
  chain.eq.mockReturnValue(chain);
  chain.maybeSingle.mockResolvedValue({ data, error: null });
  chain.insert.mockResolvedValue({ error: null });
  return chain;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.context.mockResolvedValue({ db: { from: mocks.from }, profile: { id: 'owner' }, org: 'own-org' });
});

it('saves a cash expense under the signed-in organization and actor', async () => {
  const expenses = lookup(null);
  mocks.from.mockReturnValue(expenses);
  const response = await post(entry);
  expect(response.status).toBe(201);
  expect(mocks.context).toHaveBeenCalledWith(['business_owner', 'admin', 'cashier']);
  expect(expenses.insert).toHaveBeenCalledWith(expect.objectContaining({ organization_id: 'own-org', recorded_by: 'owner', amount: 5000 }));
  expect(expenses.eq).toHaveBeenCalledWith('organization_id', 'own-org');
});

it('rejects a changed retry instead of silently recording a second amount', async () => {
  const expenses = lookup({ id: expenseId, recorded_by: 'owner', amount: 4000, payment_source: 'cash', category: 'loading', description: 'Paid unloading staff' });
  mocks.from.mockReturnValue(expenses);
  expect((await post(entry)).status).toBe(409);
  expect(expenses.insert).not.toHaveBeenCalled();
});

it('records a cashier expense using the signed-in cashier identity', async () => {
  mocks.context.mockResolvedValue({ db: { from: mocks.from }, profile: { id: 'cashier' }, org: 'own-org' });
  const expenses = lookup(null);
  mocks.from.mockReturnValue(expenses);
  expect((await post(entry)).status).toBe(201);
  expect(expenses.insert).toHaveBeenCalledWith(expect.objectContaining({ recorded_by: 'cashier', organization_id: 'own-org' }));
});

it('does not treat another staff member’s expense ID as an identical retry', async () => {
  mocks.context.mockResolvedValue({ db: { from: mocks.from }, profile: { id: 'cashier' }, org: 'own-org' });
  const expenses = lookup({ ...entry, recorded_by: 'owner' });
  mocks.from.mockReturnValue(expenses);
  expect((await post(entry)).status).toBe(409);
  expect(expenses.insert).not.toHaveBeenCalled();
});

it('does not void an expense outside the current organization', async () => {
  const expenses = lookup(null);
  mocks.from.mockReturnValue(expenses);
  const response = await post({ action: 'void', expense_id: expenseId, reason: 'Entered twice' });
  expect(response.status).toBe(404);
  expect(mocks.context).toHaveBeenCalledWith(['business_owner']);
  expect(expenses.eq).toHaveBeenCalledWith('organization_id', 'own-org');
  expect(mocks.from).not.toHaveBeenCalledWith('business_expense_voids');
});
