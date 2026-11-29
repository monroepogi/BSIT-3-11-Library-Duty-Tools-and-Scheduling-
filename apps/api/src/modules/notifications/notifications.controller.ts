import { Controller, Get, HttpCode, Inject, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { InAppNotificationsResponseDto, UserProfileDto } from '@vits/shared-types';
import { CurrentUser, JwtAuthGuard } from '../../common/auth.guards';
import { FcmPushAdapter } from '../../common/ports';

@ApiTags('notifications')
@ApiBearerAuth()
@Controller('notifications')
@UseGuards(JwtAuthGuard)
export class NotificationsController {
  constructor(@Inject(FcmPushAdapter) private readonly notifications: FcmPushAdapter) {}

  @Get()
  listMine(@CurrentUser() user: UserProfileDto): Promise<InAppNotificationsResponseDto> {
    return this.notifications.listForUser(user.id);
  }

  @Patch(':id/read')
  markRead(
    @Param('id') id: string,
    @CurrentUser() user: UserProfileDto,
  ): Promise<{ updated: boolean }> {
    return this.notifications.markRead(user.id, id);
  }

  @Post('read-all')
  @HttpCode(200)
  markAllRead(@CurrentUser() user: UserProfileDto): Promise<{ updatedCount: number }> {
    return this.notifications.markAllRead(user.id);
  }
}
