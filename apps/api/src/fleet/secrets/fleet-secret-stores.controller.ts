import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JsonResponse } from '@nathapp/nestjs-common';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { SecretStoreStatusDto } from './dto/secret-store-status.dto';
import { SecretsService } from './secrets.service';

/** The secret stores, read-only: bindings change by configuration and a restart. */
@ApiTags('fleet')
@ApiBearerAuth()
@Controller('fleet/secret-stores')
@UseGuards(RequiresGuard)
export class FleetSecretStoresController {
  constructor(private readonly secrets: SecretsService) {}

  @Get()
  @Requires('fleet.secret.read')
  @ApiOperation({ summary: 'Report the secret stores and level bindings (fleet.secret.read)' })
  @ApiResponse({ status: 200, type: SecretStoreStatusDto })
  @ApiResponse({ status: 403, description: 'fleet.secret.read is missing' })
  async status() {
    return JsonResponse.Ok(await this.secrets.storeStatus());
  }
}
