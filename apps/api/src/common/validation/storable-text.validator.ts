import { ValidatorConstraint, type ValidatorConstraintInterface } from 'class-validator';

/**
 * Whether a string may be stored in a PostgreSQL `TEXT` column as it is: no NUL, which `TEXT`
 * cannot hold at all (`22P05 unsupported Unicode escape sequence` / `invalid byte sequence`), and no
 * lone surrogate, which UTF-8 cannot encode.
 *
 * The `isWellFormed` method is the standard one; the cast keeps this file compiling against a lib
 * that does not declare it yet.
 */
export function isStorableText(value: string): boolean {
  return !value.includes('\u0000') && (value as string & { isWellFormed(): boolean }).isWellFormed();
}

/**
 * The DTO constraint of `isStorableText`. Its message is the i18n key `common.validation.storableText`,
 * which the validation filter translates with the request's language.
 */
@ValidatorConstraint({ name: 'storableText', async: false })
export class StorableTextConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    return typeof value === 'string' && isStorableText(value);
  }

  defaultMessage(): string {
    return 'common.validation.storableText';
  }
}
