import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

/** One minute: a poll per minute is the fastest a repo-bound import runs (US-006). */
export const REPO_IMPORT_MIN_INTERVAL_MS = 60000;
/** One day: the longest interval a repo-bound import may be set to. */
export const REPO_IMPORT_MAX_INTERVAL_MS = 86400000;

/**
 * The sync modes a repo-bound record supports. Webhook sync is refused for them (feature spec
 * "Out of scope"): an App `issues` event or a GitLab repo webhook never drives their import, so the
 * body accepts only these two — unlike the legacy record, whose mode also covers `webhook`.
 */
export const REPO_IMPORT_SYNC_MODES = ['off', 'polling'] as const;

export type RepoImportSyncMode = (typeof REPO_IMPORT_SYNC_MODES)[number];

/**
 * The settings body of `POST /:repoId` and (US-007) `PATCH /:repoId`. Every field is optional, so the
 * same DTO serves a create (defaults applied) and a patch (only the fields it carries change).
 *
 * B4: "optional" means *absent*, never `null`. `@IsOptional()` also skips `null`, so `PATCH
 * {"allowedAuthors": null}` passed validation, was stored as the JSON string `"null"` and silently lifted
 * an author restriction (an unreadable filter means "everyone"); `pollingIntervalMs: null` reached a NOT
 * NULL column instead of answering 400. `@ValidateIf(value !== undefined)` keeps omission legal and makes
 * every explicit `null` fail the field's own rule — on the request pipe and again when an approved
 * command re-parses its frozen input (`parseBody`).
 */
export class RepoImportSettingsDto {
  @ApiPropertyOptional({ enum: REPO_IMPORT_SYNC_MODES })
  @ValidateIf((_object, value) => value !== undefined)
  @IsIn(REPO_IMPORT_SYNC_MODES)
  syncMode?: RepoImportSyncMode;

  @ApiPropertyOptional({ type: Number, minimum: REPO_IMPORT_MIN_INTERVAL_MS, maximum: REPO_IMPORT_MAX_INTERVAL_MS })
  @ValidateIf((_object, value) => value !== undefined)
  @IsInt()
  @Min(REPO_IMPORT_MIN_INTERVAL_MS)
  @Max(REPO_IMPORT_MAX_INTERVAL_MS)
  pollingIntervalMs?: number;

  /** Stored as JSON; an empty list means every author is imported. */
  @ApiPropertyOptional({ type: [String], description: 'Authors to import; empty means everyone' })
  @ValidateIf((_object, value) => value !== undefined)
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  allowedAuthors?: string[];
}

/** The record's newest sync log, projected for the Repositories page. */
export class RepoImportLastSyncDto {
  @ApiProperty({ type: String, description: 'When the newest sync started (ISO 8601)' })
  startedAt: string;

  @ApiProperty({ type: String, nullable: true, description: 'When it finished, or null while it runs' })
  completedAt: string | null;

  @ApiProperty({ type: Number })
  issuesSynced: number;

  @ApiProperty({ type: Number })
  issuesSkipped: number;

  @ApiProperty({ type: String, nullable: true })
  errorMessage: string | null;
}

/** One repo-bound issue-import record, as the per-repo routes answer it. */
export class RepoImportDto {
  @ApiProperty({ type: String, description: 'The record id' })
  id: string;

  @ApiProperty({ type: String, description: 'The repository this record imports issues from' })
  fleetRepoId: string;

  @ApiProperty({ enum: REPO_IMPORT_SYNC_MODES })
  syncMode: RepoImportSyncMode;

  @ApiProperty({ type: Number })
  pollingIntervalMs: number;

  @ApiProperty({ type: [String], description: 'Authors to import; empty means everyone' })
  allowedAuthors: string[];

  @ApiProperty({ type: String, nullable: true })
  lastSyncedAt: string | null;

  @ApiProperty({ type: RepoImportLastSyncDto, nullable: true })
  lastSync: RepoImportLastSyncDto | null;
}
