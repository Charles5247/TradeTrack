/** Reserved for the existing Marvellous San private offer; never a public tier. */
export const PRIVATE_AGREEMENT_PLAN_ID = 'b6000000-0000-0000-0000-000000000006';

export function isPrivateAgreementPlan(plan: { id: string; name: string }): boolean {
  return plan.id === PRIVATE_AGREEMENT_PLAN_ID || /private agreement/i.test(plan.name);
}
