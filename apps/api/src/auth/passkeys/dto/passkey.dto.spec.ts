import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { RegisterPasskeyDto } from './passkey.dto';

async function errorsFor(name: unknown): Promise<string[]> {
  const dto = plainToInstance(RegisterPasskeyDto, { challengeId: 'c', name, credential: {} });
  const errors = await validate(dto);
  return errors.flatMap((e) => Object.values(e.constraints ?? {}));
}

describe('RegisterPasskeyDto name', () => {
  it('accepts an ordinary and an astral name', async () => {
    expect(await errorsFor('Laptop 💻')).toEqual([]);
  });
  it('rejects NUL and lone surrogates with the localized key', async () => {
    expect(await errorsFor('a\u0000b')).toContain('common.validation.storableText');
    expect(await errorsFor('a\uD800b')).toContain('common.validation.storableText');
  });
});
