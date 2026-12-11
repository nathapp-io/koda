import { ValidationAppException } from '@nathapp/nestjs-common';
import { validateSync } from 'class-validator';
import { parseBody } from '../../approvals/route/parse-body';
import { RepoImportSettingsDto } from './repo-import.dto';

/**
 * B4 (branch fix): "optional" means absent, never `null`.
 *
 * `@IsOptional()` also skips `null`, so `PATCH {"allowedAuthors": null}` passed validation, was stored as
 * the JSON string `"null"` and read back as "everyone" — silently lifting an author restriction. A null
 * interval or mode skipped validation only to fail at the NOT NULL column, with a 500 instead of a 400.
 *
 * The options mirror `parseBody` (the approval command's re-parse of its frozen input) and the global pipe.
 */
const PIPE_OPTIONS = { whitelist: true, stopAtFirstError: true, forbidUnknownValues: false } as const;

const errorsOf = (body: Record<string, unknown>): string[] =>
  validateSync(Object.assign(new RepoImportSettingsDto(), body), PIPE_OPTIONS)
    .map((error) => error.property);

describe('RepoImportSettingsDto (B4)', () => {
  it('accepts an empty body: every field is optional', () => {
    expect(errorsOf({})).toEqual([]);
  });

  it('accepts a complete, valid body', () => {
    expect(errorsOf({ syncMode: 'polling', pollingIntervalMs: 900000, allowedAuthors: ['alice'] })).toEqual([]);
  });

  it.each([
    ['allowedAuthors', null],
    ['pollingIntervalMs', null],
    ['syncMode', null],
  ])('refuses an explicit null for %s', (property, value) => {
    expect(errorsOf({ [property]: value })).toEqual([property]);
  });

  it.each([
    ['allowedAuthors', 'alice'],
    ['pollingIntervalMs', 59999],
    ['syncMode', 'webhook'],
  ])('still refuses an invalid %s', (property, value) => {
    expect(errorsOf({ [property]: value })).toEqual([property]);
  });

  /**
   * A gated route validates twice: on the request pipe, and when the approved command re-parses its frozen
   * input (`parseBody`). A null that slipped through the first pass must not become an approved write.
   */
  it('rejects a null through the approval command\'s own parse', () => {
    expect(() => parseBody(RepoImportSettingsDto, { allowedAuthors: null }))
      .toThrow(ValidationAppException);
  });

  it('parses a valid body through the approval command\'s own parse', () => {
    expect(parseBody(RepoImportSettingsDto, { allowedAuthors: ['alice'] })).toEqual({ allowedAuthors: ['alice'] });
  });
});
