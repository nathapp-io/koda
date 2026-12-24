import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ValidationAppException } from '@nathapp/nestjs-common';
import { Allow, IsBoolean, IsInt, IsString, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';

/** Where on a mock version a comment is pinned. */
export class MockAnchorDto {
  @ApiPropertyOptional({ description: "The element's `data-mock-id`, when it has one", maxLength: 64 })
  mockElementId?: string;
  @ApiProperty({ description: '`body`, then `tag:nth-of-type(n)` steps joined by " > "', maxLength: 500 })
  selector: string;
  @ApiProperty({ description: "The element's text; may be empty", maxLength: 80 })
  text: string;
  @ApiProperty({ minimum: 0, maximum: 1 })
  x: number;
  @ApiProperty({ minimum: 0, maximum: 1 })
  y: number;
  @ApiProperty({ type: 'integer', minimum: 1, maximum: 10000 })
  frameWidth: number;
}

export class CreateMockCommentDto {
  @ApiProperty({ type: 'integer', minimum: 1, description: "The mock version; a reply takes its parent's" })
  @IsInt({ message: 'common.validation.isInt' })
  @Min(1, { message: 'common.validation.min|{"min":1}' })
  version: number;

  @ApiProperty({ description: 'At most 4000 characters once cleaned and trimmed' })
  @IsString({ message: 'common.validation.isString' })
  body: string;

  // `unknown`, with no nested validation: the object reaches `parseAnchor` as the client sent it.
  @ApiPropertyOptional({ type: MockAnchorDto, nullable: true, description: 'Omit for the whole mock; ignored on a reply' })
  @Allow()
  anchor?: unknown;

  @ApiPropertyOptional({ description: 'The top-level comment this replies to', minLength: 1, maxLength: 64 })
  @ValidateIf((_object, value) => value !== undefined)
  @IsString({ message: 'common.validation.isString' })
  @MinLength(1, { message: 'common.validation.minLength|{"min":1}' })
  @MaxLength(64, { message: 'common.validation.maxLength|{"max":64}' })
  parentId?: string;
}

export class EditMockCommentDto {
  @ApiProperty({ description: 'At most 4000 characters once cleaned and trimmed' })
  @IsString({ message: 'common.validation.isString' })
  body: string;
}

export class ResolveMockCommentDto {
  @ApiProperty()
  @IsBoolean({ message: 'common.validation.isBoolean' })
  resolved: boolean;
}

export class MockCommentPrincipalDto {
  @ApiProperty({
    enum: ['USER', 'AGENT', 'ASSISTANT'],
    description: "ASSISTANT is a thread's assistant acting for a person: the id and name are that person's",
  })
  type: 'USER' | 'AGENT' | 'ASSISTANT';
  @ApiProperty()
  id: string;
  @ApiProperty({ description: 'Display name; "Unknown" when the user or agent no longer exists' })
  name: string;
}

export class MockCommentDto {
  @ApiProperty()
  id: string;
  @ApiProperty()
  mockId: string;
  @ApiProperty()
  version: number;
  @ApiProperty({ type: String, nullable: true, description: 'Null for a top-level comment' })
  parentId: string | null;
  @ApiProperty({ type: MockCommentPrincipalDto })
  author: MockCommentPrincipalDto;
  @ApiProperty({ description: 'Untrusted text; empty once deleted' })
  body: string;
  @ApiProperty({ type: MockAnchorDto, nullable: true })
  anchor: MockAnchorDto | null;
  @ApiProperty({ type: Date, nullable: true })
  resolvedAt: Date | null;
  @ApiProperty({ type: MockCommentPrincipalDto, nullable: true })
  resolvedBy: MockCommentPrincipalDto | null;
  @ApiProperty({ type: Date, nullable: true, description: 'When the comment was sent to the agent' })
  sentAt: Date | null;
  @ApiProperty({ description: 'A send held for approval carries the comment; it is not sent yet' })
  pendingSend: boolean;
  @ApiProperty({ type: Date })
  createdAt: Date;
  @ApiProperty({ type: Date, nullable: true })
  editedAt: Date | null;
  @ApiProperty()
  deleted: boolean;
  @ApiProperty({ type: () => [MockCommentDto], description: 'Oldest first; empty for a reply' })
  replies: MockCommentDto[];
}

export class SendMockCommentsDto {
  // `unknown`: `parseSendMine` refuses a non-boolean under the mocks' own key.
  @ApiPropertyOptional({ type: Boolean, description: 'True sends only comments you wrote, and comments you were the last person to reply to, edit or reopen' })
  @Allow()
  mine?: unknown;
}

/** Whether a send asks for the caller's comments only; absent is no. */
export function parseSendMine(raw: unknown): boolean {
  if (raw === undefined) return false;
  if (typeof raw === 'boolean') return raw;
  throw new ValidationAppException({ reason: 'mine' }, 'mocks.input');
}

export class SendMockCommentsResultDto {
  @ApiProperty({ description: 'How many comments are marked sent with this message' })
  sent: number;
  @ApiProperty({
    description: 'How many comments the delivered message carried that a person changed while it was being sent; ' +
      'they stay unsent and go with the next send. 0 for a message that never reaches the agent',
  })
  changed: number;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The thread message that carries them; null when a `mine` send found nothing to send and made none',
  })
  messageId: string | null;
}
