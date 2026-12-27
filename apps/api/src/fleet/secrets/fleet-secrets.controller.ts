import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal } from '@nathapp/nestjs-auth';
import { JsonResponse } from '@nathapp/nestjs-common';
import { RequiresIdentityProof } from '../../auth/identity-proof/identity-proof.decorator';
import type { KodaPrincipal } from '../../auth/principal/koda-principal.types';
import { parseQuery, toPageResult } from '../../common/dto/koda-page.query';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { CreateSecretDto, DeleteSecretDto, ListSecretsQuery, SECRET_STORE_503_DESCRIPTION, SecretDto, UpdateSecretDto } from './dto/secret.dto';
import { SecretsService } from './secrets.service';

/**
 * GLOBAL secret management. The writes are for people: each needs a fresh proof of identity, so none is
 * approval-gated. Every answer is metadata; no route returns a value. The body is never handed on as a
 * whole, because it carries the proof.
 */
@ApiTags('fleet')
@ApiBearerAuth()
@Controller('fleet/secrets')
@UseGuards(RequiresGuard)
export class FleetSecretsController {
  constructor(private readonly secrets: SecretsService) {}

  @Get()
  @Requires('fleet.secret.read')
  @ApiOperation({ summary: 'List the global secrets as metadata only (fleet.secret.read)' })
  @ApiResponse({ status: 200, description: 'Page of SecretDto; never carries a value' })
  @ApiResponse({ status: 403, description: 'fleet.secret.read is missing' })
  async list(@Query() rawQuery: ListSecretsQuery) {
    const { current, size } = parseQuery(ListSecretsQuery, rawQuery);
    return JsonResponse.Ok(toPageResult(await this.secrets.listGlobal({ current, size })));
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Requires('fleet.secret.create')
  @ApiResponse({ status: 503, description: SECRET_STORE_503_DESCRIPTION })
  @RequiresIdentityProof()
  @ApiOperation({ summary: 'Create a global secret (fleet.secret.create)' })
  @ApiResponse({ status: 201, type: SecretDto })
  @ApiResponse({ status: 400, description: 'Invalid name, level, value, deliveries or mask hosts' })
  @ApiResponse({ status: 409, description: 'A secret with this name already exists (fleet.secrets.duplicate)' })
  async create(@Body() dto: CreateSecretDto, @Principal() principal: KodaPrincipal) {
    const { name, level, value, deliveries, maskHosts } = dto;
    const body = { name, level, value, deliveries, maskHosts };
    return JsonResponse.Ok(await this.secrets.createGlobal(principal.id, body));
  }

  @Patch(':id')
  @Requires('fleet.secret.update')
  @ApiResponse({ status: 503, description: SECRET_STORE_503_DESCRIPTION })
  @RequiresIdentityProof()
  @ApiOperation({ summary: 'Rotate or update a global secret; the level cannot change (fleet.secret.update)' })
  @ApiResponse({ status: 200, type: SecretDto })
  @ApiResponse({ status: 400, description: 'Invalid or empty patch' })
  @ApiResponse({ status: 404, description: 'No global secret has that id' })
  @ApiResponse({ status: 409, description: 'The secret changed during the update (fleet.secrets.conflict)' })
  async update(@Param('id') id: string, @Body() dto: UpdateSecretDto, @Principal() principal: KodaPrincipal) {
    const { value, deliveries, maskHosts, disabled, repoId } = dto;
    const patch = { value, deliveries, maskHosts, disabled, repoId };
    return JsonResponse.Ok(await this.secrets.updateGlobal(principal.id, id, patch));
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @Requires('fleet.secret.delete')
  @RequiresIdentityProof()
  @ApiOperation({ summary: 'Delete a global secret; the proof of identity goes in a JSON body (fleet.secret.delete)' })
  @ApiResponse({ status: 200, description: 'Secret deleted' })
  @ApiResponse({ status: 404, description: 'No global secret has that id' })
  async remove(@Param('id') id: string, @Body() dto: DeleteSecretDto, @Principal() principal: KodaPrincipal) {
    await this.secrets.removeGlobal(principal.id, id, dto.keepForgeCopies);
    return JsonResponse.Ok({ deleted: true });
  }
}
