import { ApiProperty } from '@nestjs/swagger';

/**
 * US-005 (R3-42): one repo's share of a project's AST symbol index.
 *
 * `lastIndexedAt` and `commitHash` describe the same latest symbol row, so a client that shows
 * "last indexed at X (commit Y)" never mixes two indexing runs. The index reported here is the AST
 * symbol index only — a repo's knowledge-index state is a different store.
 */
export class CodeIntelRepoStatusDto {
  @ApiProperty({ description: 'Repository the symbols were indexed from', example: 'repo_1' })
  declare repoId: string;

  @ApiProperty({ description: 'Symbols this repo contributes to the project', example: 412 })
  declare symbolCount: number;

  @ApiProperty({
    description: 'ISO-8601 timestamp of the latest symbol indexed for this repo',
    example: '2026-12-01T09:12:00.000Z',
  })
  declare lastIndexedAt: string;

  @ApiProperty({ description: 'Commit of that latest indexed symbol', example: '4eb5539c2' })
  declare commitHash: string;
}

/**
 * US-005 (R3-42): `GET /code-intel/status` — what the project's AST symbol index holds. A project
 * that was never indexed answers `{ symbolCount: 0, repos: [] }`.
 */
export class CodeIntelStatusDto {
  @ApiProperty({ description: 'Symbols the project holds across every repo', example: 412 })
  declare symbolCount: number;

  @ApiProperty({
    type: [CodeIntelRepoStatusDto],
    description: 'One entry per repo with symbols, ordered by lastIndexedAt descending',
  })
  declare repos: CodeIntelRepoStatusDto[];
}
