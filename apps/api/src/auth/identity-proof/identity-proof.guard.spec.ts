import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RequiresIdentityProof } from './identity-proof.decorator';
import { IdentityProofGuard } from './identity-proof.guard';
import type { IdentityProofService } from './identity-proof.service';

class Routes {
  @RequiresIdentityProof()
  always() {}

  @RequiresIdentityProof((body) => body['enabled'] === false)
  whenOff() {}

  plain() {}
}

function run(handler: () => void, body: unknown) {
  const prove = vi.fn(async () => true);
  const ctx = {
    getHandler: () => handler,
    switchToHttp: () => ({ getRequest: () => ({ body }) }),
  } as unknown as ExecutionContext;
  const guard = new IdentityProofGuard(new Reflector(), { prove } as unknown as IdentityProofService);
  return { prove, result: guard.canActivate(ctx) };
}

describe('IdentityProofGuard', () => {
  const routes = new Routes();

  it('asks for a proof on every request by default', async () => {
    const { prove, result } = run(routes.always, { password: 'pw' });
    expect(await result).toBe(true);
    expect(prove).toHaveBeenCalledWith(expect.anything(), { password: 'pw' });
  });

  it('asks only when the condition holds', async () => {
    const on = run(routes.whenOff, { enabled: true });
    expect(await on.result).toBe(true);
    expect(on.prove).not.toHaveBeenCalled();
    const off = run(routes.whenOff, { enabled: false });
    await off.result;
    expect(off.prove).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, null, 'text'])('asks when the body is not an object (%j)', async (body) => {
    const { prove, result } = run(routes.always, body);
    await result;
    expect(prove).toHaveBeenCalledWith(expect.anything(), {});
  });

  it('asks when the guard is used without the decorator', async () => {
    const { prove, result } = run(routes.plain, {});
    await result;
    expect(prove).toHaveBeenCalledTimes(1);
  });
});
