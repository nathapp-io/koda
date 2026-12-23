import { ApiProperty } from '@nestjs/swagger';
import { IsString } from 'class-validator';

/** What a title may be is `cleanMockTitle`'s rule, which answers `mocks.titleInvalid`. */
export class RenameMockDto {
  @ApiProperty({ description: 'The new title: one line of 1 to 120 characters once trimmed' })
  @IsString({ message: 'common.validation.isString' })
  title: string;
}
