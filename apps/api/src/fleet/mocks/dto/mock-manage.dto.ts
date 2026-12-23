import { ApiProperty } from '@nestjs/swagger';
import { IsArray, IsString } from 'class-validator';

/** What a title may be is `cleanMockTitle`'s rule, which answers `mocks.titleInvalid`. */
export class RenameMockDto {
  @ApiProperty({ description: 'The new title: one line of 1 to 120 characters once trimmed' })
  @IsString({ message: 'common.validation.isString' })
  title: string;
}

/** What the list may hold is `MockManageService`'s rule, which answers `mocks.targetInvalid`. */
export class SetMockTargetsDto {
  @ApiProperty({
    type: [String],
    description: 'At most 10 repositories of live worktrees of the thread; empty for the default',
  })
  @IsArray({ message: 'common.validation.isArray' })
  @IsString({ each: true, message: 'common.validation.isString' })
  repoIds: string[];
}
