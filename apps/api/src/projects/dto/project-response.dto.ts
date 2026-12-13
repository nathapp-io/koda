import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class ProjectResponseDto {
  @ApiProperty({
    description: 'Unique project identifier',
    example: 'proj-123',
  })
  id!: string;

  @ApiProperty({
    description: 'Project name',
    example: 'Koda',
  })
  name!: string;

  @ApiProperty({
    description: 'Project slug',
    example: 'koda',
  })
  slug!: string;

  @ApiProperty({
    description: 'Project key for ticket references',
    example: 'KODA',
  })
  key!: string;

  @ApiProperty({
    description: 'Project description',
    example: 'Dev ticket tracker',
    required: false,
  })
  description?: string | null;

  @ApiPropertyOptional({
    description: 'Curated short project brief (at most 3000 characters)',
    example: 'Koda is a fleet platform that tracks tickets for humans and agents.',
    nullable: true,
    required: false,
  })
  brief?: string | null;

  @ApiProperty({
    description: 'Git remote repository URL',
    example: 'https://github.com/nathapp-io/koda',
    required: false,
  })
  gitRemoteUrl?: string | null;

  @ApiProperty({
    description: 'Automatically index commits on ticket close',
    example: true,
  })
  autoIndexOnClose!: boolean;

  @ApiProperty({
    description: 'Project creation timestamp',
  })
  createdAt!: Date;

  @ApiProperty({
    description: 'Last update timestamp',
  })
  updatedAt!: Date;

  @ApiProperty({
    description: 'Soft delete timestamp (null if not deleted)',
    required: false,
  })
  deletedAt?: Date | null;

  @ApiPropertyOptional({
    description: 'Auto assign mode',
    required: false,
  })
  autoAssign?: string | null;

  @ApiProperty({
    description: 'Graphify feature enabled for this project',
    example: false,
  })
  graphifyEnabled!: boolean;

  @ApiPropertyOptional({
    description: 'Last timestamp when graphify KB was imported',
    required: false,
  })
  graphifyLastImportedAt?: Date | null;

  @ApiProperty({
    description: 'Web tools enabled for this project’s native threads',
    example: false,
  })
  webEnabled!: boolean;

  @ApiProperty({
    description: 'Ordered recommended machine-profile names for dispatch',
    example: ['native', 'codex'],
    type: [String],
  })
  recommendedProfiles!: string[];

  @ApiProperty({
    description: 'Thread-published PR bodies link back to the koda thread',
    example: true,
  })
  threadPrKodaLink!: boolean;

  @ApiPropertyOptional({
    description: 'Search backend for web tools: tavily, brave, exa or searxng (null when unset)',
    example: 'searxng',
    nullable: true,
  })
  webSearchBackend?: string | null;

  @ApiPropertyOptional({
    description: 'Base URL of the project’s searxng instance; only kept while the backend is searxng',
    example: 'http://searx.lan:8080',
    nullable: true,
  })
  webSearchBaseUrl?: string | null;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  static from(project: any): ProjectResponseDto {
    return {
      id: project.id,
      name: project.name,
      slug: project.slug,
      key: project.key,
      description: project.description,
      brief: project.brief,
      gitRemoteUrl: project.gitRemoteUrl,
      autoIndexOnClose: project.autoIndexOnClose,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      deletedAt: project.deletedAt,
      autoAssign: project.autoAssign,
      graphifyEnabled: project.graphifyEnabled,
      graphifyLastImportedAt: project.graphifyLastImportedAt,
      webEnabled: project.webEnabled ?? false,
      webSearchBackend: project.webSearchBackend ?? null,
      webSearchBaseUrl: project.webSearchBaseUrl ?? null,
      threadPrKodaLink: project.threadPrKodaLink ?? true,
      recommendedProfiles: project.recommendedProfiles ?? [],
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  static fromMany(projects: any[]): ProjectResponseDto[] {
    return projects.map(p => ProjectResponseDto.from(p));
  }
}
