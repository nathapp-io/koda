import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { UpdateProjectDto } from './update-project.dto';
// The runner re-parses every assignment (`cleanThreadWeb`); importing it here keeps the two URL rules
// from drifting apart (review B2). Cross-app spec import, as `fleet/jobs/assign-payload.rulings.spec.ts` does.
// It is loaded through `importActual`, so tsc does not check the
// runner's source under this package's compiler options (the runner checks it under its own).
type CleanThreadWeb = (raw: unknown, ctx: { kind?: string; backendKind: string; action: string }) => unknown;

describe('UpdateProjectDto', () => {
  let cleanThreadWeb: CleanThreadWeb;
  beforeAll(async () => {
    ({ cleanThreadWeb } = await vi.importActual<{ cleanThreadWeb: CleanThreadWeb }>('../../../../runner/src/supervisor/assign-web'));
  });

  it('accepts ciWebhookToken with length >= 32', async () => {
    const dto = plainToInstance(UpdateProjectDto, {
      ciWebhookToken: '12345678901234567890123456789012',
    });

    const errors = await validate(dto);
    expect(errors).toHaveLength(0);
  });

  it('rejects ciWebhookToken shorter than 32 chars', async () => {
    const dto = plainToInstance(UpdateProjectDto, {
      ciWebhookToken: 'short-token',
    });

    const errors = await validate(dto);
    expect(errors.length).toBeGreaterThan(0);
    const ciTokenError = errors.find((error) => error.property === 'ciWebhookToken');
    expect(ciTokenError?.constraints).toHaveProperty('minLength');
  });

  /**
   * US-001 (fleet S5b): `brief` is a nullable string of at most 3000 characters.
   * The e2e suite covers the same rules through the route; these pin the pipe
   * contract (the global ValidationPipe runs with `whitelist: true`, so an
   * undeclared `brief` would be stripped instead of rejected).
   */
  describe('brief (US-001)', () => {
    it('accepts a brief of exactly 3000 characters', async () => {
      const dto = plainToInstance(UpdateProjectDto, { brief: 'k'.repeat(3000) });

      expect(await validate(dto)).toHaveLength(0);
    });

    it('rejects a brief of 3001 characters with the maxLength constraint', async () => {
      const dto = plainToInstance(UpdateProjectDto, { brief: 'k'.repeat(3001) });

      const errors = await validate(dto);
      const briefError = errors.find((error) => error.property === 'brief');
      expect(briefError?.constraints).toHaveProperty('maxLength');
    });

    it('rejects a non-string brief with the isString constraint', async () => {
      const dto = plainToInstance(UpdateProjectDto, { brief: 42 });

      const errors = await validate(dto);
      const briefError = errors.find((error) => error.property === 'brief');
      expect(briefError?.constraints).toHaveProperty('isString');
    });

    it('accepts null (clear the brief) and an empty string (stored as given)', async () => {
      expect(await validate(plainToInstance(UpdateProjectDto, { brief: null }))).toHaveLength(0);
      expect(await validate(plainToInstance(UpdateProjectDto, { brief: '' }))).toHaveLength(0);
    });

    it('keeps accepting an update that omits the brief', async () => {
      expect(await validate(plainToInstance(UpdateProjectDto, { description: 'x' }))).toHaveLength(0);
    });
  });

  /**
   * thread-web-tools US-002: the three project web settings. The route-level rules (the searxng
   * base-URL conflict) live in `ProjectsService.update`; these pin the pipe contract — a web field
   * that is not declared here is whitelisted away instead of rejected, so each one needs its own
   * constraint.
   */
  describe('recommendedProfiles (US-003)', () => {
    const propertyErrors = async (recommendedProfiles: unknown) => {
      const errors = await validate(plainToInstance(UpdateProjectDto, { recommendedProfiles }));
      return errors.find((error) => error.property === 'recommendedProfiles');
    };

    it('AC-1 accepts an ordered profile chain', async () => {
      expect(await validate(plainToInstance(UpdateProjectDto, { recommendedProfiles: ['native', 'codex-high'] }))).toHaveLength(0);
    });

    it('AC-2 rejects more than eight names', async () => {
      expect(await propertyErrors(Array.from({ length: 9 }, (_, index) => `profile-${index}`))).toBeDefined();
    });

    it('AC-3 rejects names containing a slash', async () => {
      expect(await propertyErrors(['a/b'])).toBeDefined();
    });

    it('AC-4 rejects reserved koda-job names', async () => {
      expect(await propertyErrors(['koda-job-x'])).toBeDefined();
    });

    it('AC-5 rejects duplicates', async () => {
      expect(await propertyErrors(['native', 'native'])).toBeDefined();
    });

    it('AC-6 rejects explicit null', async () => {
      expect(await propertyErrors(null)).toBeDefined();
    });

    it('AC-7 accepts an empty chain', async () => {
      expect(await validate(plainToInstance(UpdateProjectDto, { recommendedProfiles: [] }))).toHaveLength(0);
    });
  });

  describe('web settings (US-002)', () => {
    const constraintsOn = async (patch: Record<string, unknown>, property: string): Promise<string[]> => {
      const errors = await validate(plainToInstance(UpdateProjectDto, patch));
      const error = errors.find((candidate) => candidate.property === property);
      return Object.keys(error?.constraints ?? {});
    };

    it('accepts a full web patch, including null for both search fields', async () => {
      for (const patch of [
        { webEnabled: true, webSearchBackend: 'tavily', webSearchBaseUrl: null },
        { webEnabled: false, webSearchBackend: 'searxng', webSearchBaseUrl: 'http://searx.lan:8080' },
        { webSearchBackend: null, webSearchBaseUrl: null },
      ]) {
        expect(await validate(plainToInstance(UpdateProjectDto, patch))).toHaveLength(0);
      }
    });

    it('rejects a backend outside the list with isIn', async () => {
      expect(await constraintsOn({ webSearchBackend: 'google' }, 'webSearchBackend')).toEqual(['isIn']);
    });

    it.each([null, 'yes', 0, 1, {}, []].map((webEnabled) => ({ webEnabled })))(
      'rejects webEnabled $webEnabled with the boolean validation key',
      async ({ webEnabled }) => {
        const errors = await validate(plainToInstance(UpdateProjectDto, { webEnabled }));

        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatchObject({
          property: 'webEnabled',
          constraints: { isBoolean: 'common.validation.isBoolean' },
        });
      },
    );

    it.each([{}, { webEnabled: undefined }, { webEnabled: true }, { webEnabled: false }])(
      'accepts an omitted webEnabled or a boolean: %j',
      async (patch) => {
        expect(await validate(plainToInstance(UpdateProjectDto, patch))).toHaveLength(0);
      },
    );

    it('rejects a non-http(s) base URL with isUrl', async () => {
      expect(await constraintsOn({ webSearchBaseUrl: 'ftp://searx.lan' }, 'webSearchBaseUrl')).toEqual(['isUrl']);
    });

    it('accepts a base URL of exactly 2048 characters and rejects 2049 with maxLength', async () => {
      const prefix = 'https://search.example.com/';
      const baseUrl = (length: number): string => prefix + 'a'.repeat(length - prefix.length);

      expect(await validate(plainToInstance(UpdateProjectDto, { webSearchBaseUrl: baseUrl(2048) }))).toHaveLength(0);
      expect(await constraintsOn({ webSearchBaseUrl: baseUrl(2049) }, 'webSearchBaseUrl')).toEqual(['maxLength']);
    });

    // Review B2: the pipe and the runner have to agree on what a base URL is. `validator.js` accepts a
    // host with no protocol unless asked for one, so `search.example.com` passed here and was stored,
    // and every later native SESSION whose web block carried it failed the runner's `cleanThreadWeb`
    // (an absolute http/https URL) — the thread never opened. The protocol is now required.
    it.each(['search.example.com', 'searx.lan:8080', 'search.example.com/searxng'])(
      'rejects the schemeless base URL %s with isUrl',
      async (baseUrl) => {
        expect(await constraintsOn({ webSearchBaseUrl: baseUrl }, 'webSearchBaseUrl')).toEqual(['isUrl']);
      },
    );

    it('accepts exactly the base URLs the runner parser accepts', async () => {
      const prefix = 'https://search.example.com/';
      const accepted = [
        'http://searx.lan:8080',
        'https://search.example.com',
        'http://localhost:8080',
        'https://search.example.com/searxng?format=json',
        prefix + 'a'.repeat(2048 - prefix.length),
      ];
      const ctx = { kind: 'REPO', backendKind: 'native', action: 'SESSION' } as const;

      for (const baseUrl of accepted) {
        expect(await validate(plainToInstance(UpdateProjectDto, { webSearchBackend: 'searxng', webSearchBaseUrl: baseUrl })))
          .toHaveLength(0);
        // The runner re-validates the placement block; a URL the API stores but it refuses never opens a thread.
        expect(cleanThreadWeb({ search: { backend: 'searxng', baseUrl } }, ctx))
          .toEqual({ search: { backend: 'searxng', baseUrl } });
      }
    });
  });
});
