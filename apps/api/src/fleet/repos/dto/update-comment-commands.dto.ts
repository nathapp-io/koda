import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

/**
 * US-002 (PR comment commands): the body of `PATCH /fleet/repos/:id/comment-commands`.
 *
 * The field is required, so a body that omits it (or sends a non-boolean such as `"yes"`) is a 400
 * and never reaches the service — and never becomes an approval request either.
 */
export class UpdateCommentCommandsDto {
  @ApiProperty({
    description: 'Whether this repo accepts `/koda review` and `/koda fix` in its pull request comments, run as the principal who switches it on',
  })
  @IsBoolean() declare enabled: boolean;
}
