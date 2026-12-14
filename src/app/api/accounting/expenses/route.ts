import { apiContext } from '@/lib/auth/api-context';

const sources = ['cash', 'transfer', 'pos_terminal'] as const;
const categories = ['transport', 'loading', 'supplies', 'utilities', 'rent', 'wages', 'other'] as const;
function isChoice<T extends string>(value: unknown, choices: readonly T[]): value is T {
  return typeof value === 'string' && choices.some(choice => choice === value);
}

export async function POST(request: Request) {
  try {
    const body: unknown = await request.json();
    if (!body || typeof body !== 'object') return Response.json({ error: 'Invalid expense' }, { status: 400 });
    const input = body as Record<string, unknown>;
    const { db, profile, org } = await apiContext(input.action === 'void' ? ['business_owner'] : ['business_owner', 'admin', 'cashier']);
    if (input.action === 'void') {
      const expenseId = input.expense_id;
      const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
      if (typeof expenseId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(expenseId) || reason.length < 3 || reason.length > 500) {
        return Response.json({ error: 'Select an expense and give a reason' }, { status: 400 });
      }
      const { data: expense, error: expenseError } = await db.from('business_expenses').select('id').eq('id', expenseId).eq('organization_id', org).maybeSingle();
      if (expenseError) throw expenseError;
      if (!expense) return Response.json({ error: 'Expense not found' }, { status: 404 });
      const { data: existing, error: lookupError } = await db.from('business_expense_voids').select('id,reason').eq('expense_id', expenseId).eq('organization_id', org).maybeSingle();
      if (lookupError) throw lookupError;
      if (existing) return existing.reason === reason ? Response.json({ id: existing.id, already_recorded: true }) : Response.json({ error: 'This expense was already voided with a different reason' }, { status: 409 });
      const { data: voided, error } = await db.from('business_expense_voids').insert({ organization_id: org, expense_id: expenseId, voided_by: profile.id, reason }).select('id').single();
      if (error) throw error;
      return Response.json({ id: voided.id }, { status: 201 });
    }
    const id = input.id;
    const amount = input.amount;
    const paymentSource = input.payment_source;
    const category = input.category;
    const description = typeof input.description === 'string' ? input.description.trim() : '';
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
      || typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 || amount > 9999999999.99
      || Math.abs(Math.round(amount * 100) - amount * 100) > 0.000001
      || !isChoice(paymentSource, sources)
      || !isChoice(category, categories)
      || description.length < 3 || description.length > 500) {
      return Response.json({ error: 'Enter a valid amount, payment source, category and description' }, { status: 400 });
    }
    const expense = { id, organization_id: org, recorded_by: profile.id, amount, payment_source: paymentSource, category, description };
    const { data: existing, error: lookupError } = await db.from('business_expenses').select('id,recorded_by,amount,payment_source,category,description').eq('id', id).eq('organization_id', org).maybeSingle();
    if (lookupError) throw lookupError;
    if (existing) {
      if (existing.recorded_by !== profile.id || Number(existing.amount) !== amount || existing.payment_source !== expense.payment_source || existing.category !== expense.category || existing.description !== description) {
        return Response.json({ error: 'This expense ID was already used with different details' }, { status: 409 });
      }
      return Response.json({ id, already_recorded: true });
    }
    const { error } = await db.from('business_expenses').insert(expense);
    if (error) throw error;
    return Response.json({ id }, { status: 201 });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : 'Expense could not be saved' }, { status: 400 });
  }
}
