export interface PasswordRuleChecks {
  length: boolean
  lower: boolean
  upper: boolean
  digit: boolean
  symbol: boolean
}

export function passwordRuleChecks(password: string): PasswordRuleChecks {
  return {
    length: password.length >= 8,
    lower: /[a-z]/.test(password),
    upper: /[A-Z]/.test(password),
    digit: /\d/.test(password),
    symbol: /[^A-Za-z\d]/.test(password),
  }
}
