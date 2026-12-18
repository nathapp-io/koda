import { ApiProperty } from '@nestjs/swagger';

/**
 * thread-spec-panel-flow US-003: one stored spec draft of a worktree, as the list route answers it. The text is not
 * here — a worktree's history is listed to name its versions, and the text comes from the single-version read.
 */
export class ThreadSpecVersionDto {
  @ApiProperty({ description: 'The draft number, 1 for the first upload of the worktree and +1 per stored change' })
  version: number;
  @ApiProperty({ description: 'Lowercase hex SHA-256 of the draft text' })
  sha256: string;
  @ApiProperty({ description: 'UTF-8 length of the draft text in bytes' })
  bytes: number;
  @ApiProperty({ type: Date, description: 'When the draft was stored' })
  createdAt: Date;
}

/** thread-spec-panel-flow US-003: one stored spec draft with its text, as the single-version route answers it. */
export class ThreadSpecVersionContentDto extends ThreadSpecVersionDto {
  @ApiProperty({ description: 'The spec file text, exactly as the runner uploaded it' })
  content: string;
}
