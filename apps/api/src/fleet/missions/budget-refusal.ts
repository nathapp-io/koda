import type { BudgetPausedException } from '../budgets/budget.exceptions';

/** The detail a mission's pause for a budget rule carries: which rule refused, in which scope. */
export function budgetRefusal(error: BudgetPausedException): string {
  const { args } = error.getResponse() as { args?: { policyId?: string; scope?: string } };
  return `refused by budget rule ${args?.policyId ?? 'unknown'} (${args?.scope ?? 'unknown scope'})`;
}
