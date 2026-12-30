import { Body, Controller, Delete, Get, HttpCode, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { ForbiddenAppException, JsonResponse } from '@nathapp/nestjs-common';
import { Principal } from '@nathapp/nestjs-auth';
import { Throttle } from '@nathapp/nestjs-throttler';
import { isUserPrincipal, KodaPrincipal, UserPrincipal } from '../auth/principal/koda-principal.types';
import { Requires } from '../permissions/requires.decorator';
import { RequiresGuard } from '../permissions/requires.guard';
import {
  TelegramLinkRequestDto,
  TelegramLinkStartDto,
  TelegramSettingsDto,
} from './dto/telegram-settings.dto';
import { UpdateTelegramSettingsDto } from './dto/update-telegram-settings.dto';
import { TelegramSettingsService } from './telegram-settings.service';

/** Five connect codes a minute: each one is a message a person may send to the bot. */
const TELEGRAM_LINK_LIMIT = 5;
const TELEGRAM_LINK_TTL_MS = 60_000;

function caller(principal: KodaPrincipal): UserPrincipal {
  if (!principal || !isUserPrincipal(principal)) throw new ForbiddenAppException({}, 'telegram');
  return principal;
}

/**
 * operator-telegram US-003: the signed-in user's Telegram chat. Users only; never takes a user id.
 *
 * Both write routes declare the implicit key `notification.telegram.update`, so any authenticated
 * principal passes `RequiresGuard` and the users-only refusal (`403 telegram`) stays in `caller`.
 */
@ApiTags('telegram')
@ApiBearerAuth()
@Controller('me/telegram')
export class TelegramSettingsController {
  constructor(private readonly settings: TelegramSettingsService) {}

  @Get()
  @UseGuards(RequiresGuard)
  @Requires('notification.telegram.read')
  @ApiOperation({ summary: 'My Telegram chat and a waiting connect code (users only)' })
  @ApiResponse({ status: 200, type: TelegramSettingsDto })
  @ApiResponse({ status: 403, description: 'Agents and runners have no Telegram settings' })
  async get(@Principal() principal: KodaPrincipal) {
    return JsonResponse.Ok(await this.settings.settings(caller(principal).id));
  }

  @Post('link')
  @UseGuards(RequiresGuard)
  @Requires('notification.telegram.update')
  @Throttle({ default: { limit: TELEGRAM_LINK_LIMIT, ttl: TELEGRAM_LINK_TTL_MS } })
  @ApiOperation({ summary: 'Start connecting a Telegram chat: one fresh code, shown once' })
  @ApiResponse({ status: 201, type: TelegramLinkStartDto })
  @ApiResponse({ status: 400, description: 'Unknown time zone or malformed body' })
  @ApiResponse({ status: 403, description: 'Agents and runners have no Telegram settings' })
  @ApiResponse({ status: 409, description: 'This server has no Telegram bot token' })
  @ApiResponse({ status: 503, description: 'Telegram cannot be reached; no code was stored' })
  async startLink(@Body() dto: TelegramLinkRequestDto, @Principal() principal: KodaPrincipal) {
    return JsonResponse.Ok(await this.settings.startLink(caller(principal).id, dto.timezone));
  }

  @Patch()
  @UseGuards(RequiresGuard)
  @Requires('notification.telegram.update')
  @ApiOperation({ summary: 'Change my Telegram chat settings and digest time' })
  @ApiResponse({ status: 200, type: TelegramSettingsDto })
  @ApiResponse({ status: 400, description: 'Unknown time zone, malformed digest time or body' })
  @ApiResponse({ status: 403, description: 'Agents and runners have no Telegram settings' })
  @ApiResponse({ status: 404, description: 'No Telegram chat is connected' })
  async update(@Body() dto: UpdateTelegramSettingsDto, @Principal() principal: KodaPrincipal) {
    return JsonResponse.Ok(await this.settings.updateSettings(caller(principal).id, dto));
  }

  @Delete()
  @HttpCode(204)
  @UseGuards(RequiresGuard)
  @Requires('notification.telegram.update')
  @ApiOperation({ summary: 'Disconnect my Telegram chat and forget a waiting code (idempotent)' })
  @ApiResponse({ status: 204, description: 'Disconnected, also when nothing was connected' })
  @ApiResponse({ status: 403, description: 'Agents and runners have no Telegram settings' })
  async disconnect(@Principal() principal: KodaPrincipal): Promise<void> {
    await this.settings.disconnect(caller(principal).id);
  }
}
