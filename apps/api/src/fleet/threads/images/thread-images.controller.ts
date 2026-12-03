import { Controller, Delete, Headers, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiParam, ApiProperty, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal } from '@nathapp/nestjs-auth';
import { JsonResponse } from '@nathapp/nestjs-common';
import type { KodaPrincipal } from '../../../auth/principal/koda-principal.types';
import { Requires } from '../../../permissions/requires.decorator';
import { RequiresGuard } from '../../../permissions/requires.guard';
import { CurrentProject } from '../../../projects/current-project.decorator';
import { ProjectMembershipGuard } from '../../../projects/project-membership.guard';
import type { ProjectContext } from '../../../projects/project-context';
import { requestStream } from '../../artifacts/bundle-upload.controller';
import { THREAD_IMAGE_LIMITS } from '../../common/thread-jobs';
import { ThreadImagesService } from './thread-images.service';

/** thread-images US-004: what an accepted upload answers. */
export class ThreadImageDto {
  @ApiProperty({ description: 'The image id a send names in `imageIds`', example: 'clu3v0m9b0000t3rm9t1s0f0a' }) id: string;
  @ApiProperty({ enum: [...THREAD_IMAGE_LIMITS.mimeTypes], description: 'The type the bytes sniff as, never the declared Content-Type' }) mime: string;
  @ApiProperty({ description: 'The stored size in bytes' }) sizeBytes: number;
  @ApiProperty({ nullable: true, type: Number, description: 'Null for JPEG, whose header the sniffer does not read' }) width: number | null;
  @ApiProperty({ nullable: true, type: Number }) height: number | null;
}

/**
 * thread-images US-004: the two thread image upload routes.
 *
 * The body is the raw image bytes: the four image content-type parsers (`bundle-content-parser.ts`)
 * hand the request stream through, and any other content type keeps Fastify's own 415. Neither route is
 * approval-gated and neither key is approvable (spec §"API: upload": an upload stores bytes and nothing
 * else, and a raw stream cannot go through the approval gate).
 *
 * The project route declares `ProjectMembershipGuard, RequiresGuard` in that order, so membership is
 * resolved before the key check; the workspace route reads the caller's global key, as the workspace
 * thread routes do. The services only delegate to `ThreadImagesService`.
 */
@ApiTags('fleet threads')
@ApiBearerAuth()
@ApiConsumes(...THREAD_IMAGE_LIMITS.mimeTypes)
@Controller()
export class ThreadImagesController {
  constructor(private readonly images: ThreadImagesService) {}

  @Post('projects/:slug/thread-images')
  @HttpCode(201)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('thread.image.upload')
  @ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
  @ApiOperation({ summary: 'Upload one image into a project thread (thread.image.upload)' })
  @ApiResponse({ status: 201, type: ThreadImageDto })
  @ApiResponse({ status: 403, description: 'thread.image.upload is missing' })
  @ApiResponse({ status: 413, description: 'threads.imageTooLarge: larger than 3,932,160 bytes' })
  @ApiResponse({ status: 415, description: 'threads.imageType: not PNG, JPEG, GIF or WebP (the declared Content-Type is never trusted)' })
  @ApiResponse({ status: 429, description: 'threads.imageQuota: the caller already holds 20 unattached images' })
  async uploadForProject(
    @CurrentProject() ctx: ProjectContext,
    @Principal() principal: KodaPrincipal,
    @Headers('content-type') contentType: string,
    @Req() req: unknown,
  ) {
    return JsonResponse.Ok(await this.images.upload({ projectId: ctx.project.id }, principal.id, contentType, requestStream(req)));
  }

  @Post('thread-images')
  @HttpCode(201)
  @UseGuards(RequiresGuard)
  @Requires('thread.workspace.image.upload')
  @ApiOperation({ summary: 'Upload one image into a workspace thread (thread.workspace.image.upload)' })
  @ApiResponse({ status: 201, type: ThreadImageDto })
  @ApiResponse({ status: 403, description: 'thread.workspace.image.upload is missing' })
  @ApiResponse({ status: 413, description: 'threads.imageTooLarge: larger than 3,932,160 bytes' })
  @ApiResponse({ status: 415, description: 'threads.imageType: not PNG, JPEG, GIF or WebP (the declared Content-Type is never trusted)' })
  @ApiResponse({ status: 429, description: 'threads.imageQuota: the caller already holds 20 unattached images' })
  async uploadForWorkspace(
    @Principal() principal: KodaPrincipal,
    @Headers('content-type') contentType: string,
    @Req() req: unknown,
  ) {
    return JsonResponse.Ok(await this.images.upload({ projectId: null }, principal.id, contentType, requestStream(req)));
  }

  /**
   * Pre-release review R5: the composer's chip remove. Only the uploader's own unattached image in this
   * scope can be removed; anything else answers 404. Same keys as the upload, so not approvable either.
   */
  @Delete('projects/:slug/thread-images/:imageId')
  @HttpCode(204)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('thread.image.upload')
  @ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
  @ApiParam({ name: 'imageId', required: true, schema: { type: 'string' } })
  @ApiOperation({ summary: 'Remove one of your unsent project thread images (thread.image.upload)' })
  @ApiResponse({ status: 204, description: 'Removed; its slot in the unattached quota is free' })
  @ApiResponse({ status: 404, description: 'Not your unsent image in this project' })
  async discardForProject(
    @CurrentProject() ctx: ProjectContext,
    @Principal() principal: KodaPrincipal,
    @Param('imageId') imageId: string,
  ): Promise<void> {
    await this.images.discard({ projectId: ctx.project.id }, principal.id, imageId);
  }

  @Delete('thread-images/:imageId')
  @HttpCode(204)
  @UseGuards(RequiresGuard)
  @Requires('thread.workspace.image.upload')
  @ApiParam({ name: 'imageId', required: true, schema: { type: 'string' } })
  @ApiOperation({ summary: 'Remove one of your unsent workspace thread images (thread.workspace.image.upload)' })
  @ApiResponse({ status: 204, description: 'Removed; its slot in the unattached quota is free' })
  @ApiResponse({ status: 404, description: 'Not your unsent workspace image' })
  async discardForWorkspace(
    @Principal() principal: KodaPrincipal,
    @Param('imageId') imageId: string,
  ): Promise<void> {
    await this.images.discard({ projectId: null }, principal.id, imageId);
  }
}
