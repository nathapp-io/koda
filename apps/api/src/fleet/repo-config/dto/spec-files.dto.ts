import { ApiProperty } from '@nestjs/swagger';

export class SpecFileEntryDto {
  @ApiProperty()
  path!: string;

  @ApiProperty({ nullable: true, type: String })
  feature!: string | null;
}

export class SpecFileListDto {
  @ApiProperty()
  ref!: string;

  @ApiProperty({ type: [SpecFileEntryDto] })
  files!: SpecFileEntryDto[];

  @ApiProperty()
  truncated!: boolean;
}
