import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type Property = { type?: string; nullable?: boolean; description?: string; items?: { $ref?: string }; enum?: string[]; allOf?: Array<{ $ref?: string }> };
type Schema = { properties?: Record<string, Property> };
type Operation = { responses?: Record<string, { content?: Record<string, { schema?: { items?: { $ref?: string } } }> }> };
type OpenApi = { components: { schemas: Record<string, Schema> }; paths: Record<string, Record<string, Operation>> };

const spec = JSON.parse(readFileSync(join(__dirname, '../../../../../openapi.json'), 'utf8')) as OpenApi;

/**
 * thread-spec-panel-flow US-003: the panel reads a worktree's spec identities from the thread detail and its stored
 * drafts from the two new routes, so the committed contract has to publish both — a client (the web page of US-009,
 * the CLI's generated types) cannot read a field or call a route the spec never names.
 */
describe('thread spec version OpenAPI contract', () => {
  it('publishes latestSpecVersion, latestSpecSha256 and publishedSpecSha256 on ThreadWorktreeDto', () => {
    const properties = spec.components.schemas['ThreadWorktreeDto']?.properties ?? {};

    expect(properties['latestSpecVersion']).toEqual(expect.objectContaining({ nullable: true }));
    expect(properties['latestSpecVersion']?.type).toBe('number');
    expect(properties['latestSpecSha256']).toEqual(expect.objectContaining({ nullable: true }));
    expect(properties['latestSpecSha256']?.type).toBe('string');
    expect(properties['publishedSpecSha256']).toEqual(expect.objectContaining({ nullable: true }));
    expect(properties['publishedSpecSha256']?.type).toBe('string');
    expect(properties['latestSpecUiImpact']).toEqual(expect.objectContaining({ nullable: true, enum: ['none', 'changes'] }));
    expect(properties['latestSpecUiImpact']?.type).toBe('string');
  });

  it('publishes the version list and single-version read routes with their DTOs', () => {
    const base = '/api/projects/{slug}/threads/{id}/worktrees/{repoId}/spec-versions';

    expect(spec.paths[base]?.['get']?.responses?.['200']?.content?.['application/json']?.schema?.items?.$ref)
      .toBe('#/components/schemas/ThreadSpecVersionDto');
    expect(spec.paths[`${base}/{version}`]?.['get']?.responses?.['200']?.content?.['application/json']?.schema)
      .toEqual(expect.objectContaining({ $ref: '#/components/schemas/ThreadSpecVersionContentDto' }));
    expect(Object.keys(spec.components.schemas['ThreadSpecVersionDto']?.properties ?? {}).sort())
      .toEqual(['bytes', 'createdAt', 'sha256', 'version']);
    expect(Object.keys(spec.components.schemas['ThreadSpecVersionContentDto']?.properties ?? {}).sort())
      .toEqual(['bytes', 'content', 'createdAt', 'sha256', 'version']);
  });
});
