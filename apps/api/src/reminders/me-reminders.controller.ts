import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal } from '@nathapp/nestjs-auth';
import { ForbiddenAppException, JsonResponse } from '@nathapp/nestjs-common';
import { isUserPrincipal, KodaPrincipal, UserPrincipal } from '../auth/principal/koda-principal.types';
import { parseQuery } from '../common/dto/koda-page.query';
import { Requires } from '../permissions/requires.decorator';
import { RequiresGuard } from '../permissions/requires.guard';
import { CreateReminderDto, ReminderDto, ReminderListQuery, ReminderPageDto, UpdateReminderDto } from './dto/reminder.dto';
import { RemindersService } from './reminders.service';

function caller(principal: KodaPrincipal): UserPrincipal {
  if (!principal || !isUserPrincipal(principal)) throw new ForbiddenAppException({}, 'reminders');
  return principal;
}

@ApiTags('reminders')
@ApiBearerAuth()
@UseGuards(RequiresGuard)
@Controller('me/reminders')
export class MeRemindersController {
  constructor(private readonly reminders: RemindersService) {}

  @Get()
  @Requires('reminder.read')
  @ApiOperation({ summary: 'My reminders (users only)' })
  @ApiResponse({ status: 200, type: ReminderPageDto })
  @ApiResponse({ status: 403, description: 'Users only' })
  async list(@Principal() principal: KodaPrincipal, @Query() query: ReminderListQuery) {
    return JsonResponse.Ok(await this.reminders.list(caller(principal), parseQuery(ReminderListQuery, query)));
  }

  @Post()
  @Requires('reminder.manage')
  @ApiOperation({ summary: 'Create my reminder' })
  @ApiResponse({ status: 201, type: ReminderDto })
  @ApiResponse({ status: 400, description: 'Invalid schedule or no future occurrence' })
  @ApiResponse({ status: 403, description: 'Users only, or project not readable' })
  @ApiResponse({ status: 409, description: 'Open reminder limit reached' })
  async create(@Principal() principal: KodaPrincipal, @Body() body: CreateReminderDto) {
    return JsonResponse.Ok(await this.reminders.create(caller(principal), body));
  }

  @Patch(':id')
  @Requires('reminder.manage')
  @ApiOperation({ summary: 'Change my reminder' })
  @ApiResponse({ status: 200, type: ReminderDto })
  @ApiResponse({ status: 400, description: 'Invalid schedule or no future occurrence' })
  @ApiResponse({ status: 403, description: 'Users only, or project not readable' })
  @ApiResponse({ status: 404, description: 'Reminder not found' })
  @ApiResponse({ status: 409, description: 'Open reminder limit reached' })
  async update(@Principal() principal: KodaPrincipal, @Param('id') id: string, @Body() body: UpdateReminderDto) {
    return JsonResponse.Ok(await this.reminders.update(caller(principal), id, body));
  }

  @Post(':id/acknowledge')
  @HttpCode(200)
  @Requires('reminder.manage')
  @ApiOperation({ summary: 'Acknowledge my due reminder' })
  @ApiResponse({ status: 200, type: ReminderDto })
  @ApiResponse({ status: 403, description: 'Users only' })
  @ApiResponse({ status: 404, description: 'Reminder not found' })
  @ApiResponse({ status: 409, description: 'Reminder not due, or a later occurrence is due now' })
  async acknowledge(@Principal() principal: KodaPrincipal, @Param('id') id: string) {
    return JsonResponse.Ok(await this.reminders.acknowledge(caller(principal), id));
  }

  @Delete(':id')
  @HttpCode(204)
  @Requires('reminder.manage')
  @ApiOperation({ summary: 'Delete my reminder' })
  @ApiResponse({ status: 204, description: 'Reminder deleted' })
  @ApiResponse({ status: 403, description: 'Users only' })
  @ApiResponse({ status: 404, description: 'Reminder not found' })
  async remove(@Principal() principal: KodaPrincipal, @Param('id') id: string): Promise<void> {
    await this.reminders.remove(caller(principal), id);
  }
}
