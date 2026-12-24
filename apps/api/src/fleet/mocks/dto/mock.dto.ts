import { ApiProperty } from '@nestjs/swagger';

/** One stored version of a mock. Its bytes are read from the content route, never from this answer. */
export class MockVersionDto {
  @ApiProperty({ description: 'The version number, 1 for the first publish' })
  version: number;
  @ApiProperty({ description: 'Size of the stored document in bytes' })
  bytes: number;
  @ApiProperty({ description: 'The note given with the version; empty when none was' })
  note: string;
  @ApiProperty({ type: String, nullable: true, description: 'The tool call that stored the version' })
  toolCallId: string | null;
  @ApiProperty({ type: Date })
  createdAt: Date;
  @ApiProperty({ description: 'True once retention has deleted the bytes' })
  expired: boolean;
}

/** Who approved a version of a mock. */
export class MockApproverDto {
  @ApiProperty({ enum: ['USER', 'AGENT'] })
  type: 'USER' | 'AGENT';
  @ApiProperty()
  id: string;
  @ApiProperty({ description: "The approver's name; 'Unknown' once the principal no longer exists" })
  name: string;
}

/** A versioned HTML mock of a thread. */
export class MockDto {
  @ApiProperty()
  id: string;
  @ApiProperty()
  title: string;
  @ApiProperty({ description: 'Lowercase letters, digits and dashes; unique within the thread' })
  slug: string;
  @ApiProperty({ enum: ['ACTIVE', 'ARCHIVED'] })
  status: string;
  @ApiProperty()
  latestVersion: number;
  @ApiProperty()
  threadId: string;
  @ApiProperty({ type: String, nullable: true })
  ticketId: string | null;
  @ApiProperty({ type: Date })
  updatedAt: Date;
  @ApiProperty({ type: Number, nullable: true, description: 'The approved version; null until one is approved' })
  approvedVersion: number | null;
  @ApiProperty({ type: Date, nullable: true })
  approvedAt: Date | null;
  @ApiProperty({ type: MockApproverDto, nullable: true })
  approvedBy: MockApproverDto | null;
  @ApiProperty({ type: [String], description: 'The repositories the mock is aimed at; empty for the default' })
  targetRepoIds: string[];
  @ApiProperty({ type: [MockVersionDto], description: 'Newest first' })
  versions: MockVersionDto[];
  @ApiProperty({ description: 'Top-level comments that are neither resolved nor deleted' })
  openComments: number;
  @ApiProperty({ description: 'Open comments not yet sent to the agent' })
  unsentComments: number;
  @ApiProperty({ description: "True when the mock's thread is archived" })
  threadArchived: boolean;
  @ApiProperty({ description: 'True on one mock when its thread has a message in a turn or queued for one; always false in a list' })
  threadTurnOpen: boolean;
}

/** One mock of the project's list: no versions and no HTML. */
export class MockListItemDto {
  @ApiProperty()
  id: string;
  @ApiProperty()
  title: string;
  @ApiProperty()
  slug: string;
  @ApiProperty({ enum: ['ACTIVE', 'ARCHIVED'] })
  status: string;
  @ApiProperty()
  latestVersion: number;
  @ApiProperty({ type: Number, nullable: true, description: 'The approved version; null until one is approved' })
  approvedVersion: number | null;
  @ApiProperty()
  threadId: string;
  @ApiProperty()
  threadTitle: string;
  @ApiProperty({ type: String, nullable: true })
  ticketId: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'KEY-N; null for no ticket or a deleted one' })
  ticketRef: string | null;
  @ApiProperty({ description: 'Top-level comments that are neither resolved nor deleted' })
  openComments: number;
  @ApiProperty({ type: Date })
  updatedAt: Date;
}

/** A page of a project's mocks. */
export class MockListDto {
  @ApiProperty({ type: [MockListItemDto], description: 'Most recently updated first' })
  items: MockListItemDto[];
  @ApiProperty({ description: 'Mocks that match the filters, on all pages' })
  total: number;
  @ApiProperty()
  page: number;
  @ApiProperty()
  limit: number;
}
