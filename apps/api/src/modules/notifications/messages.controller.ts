import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { UserProfileDto } from '@vits/shared-types';
import { CurrentUser, JwtAuthGuard, Roles, RolesGuard } from '../../common/auth.guards';
import { FcmPushAdapter } from '../../common/ports';
import { InMemoryApiStore, type StoredMessageRecord } from '../../repositories/in-memory.store';

@ApiTags('messages')
@ApiBearerAuth()
@Controller('messages')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('student', 'oic', 'admin')
export class MessagesController {
  constructor(
    @Inject(InMemoryApiStore) private readonly store: InMemoryApiStore,
    @Inject(FcmPushAdapter) private readonly notifications: FcmPushAdapter,
  ) {}

  private canMessage(sender: UserProfileDto, recipient: UserProfileDto): boolean {
    if (sender.id === recipient.id || !recipient.active) return false;
    if (sender.role === 'student' && recipient.role === 'admin') return false;
    return true;
  }

  @Get()
  list(@CurrentUser() user: UserProfileDto): {
    contacts: Array<{ id: string; name: string; role: string; universityId: string }>;
    messages: StoredMessageRecord[];
  } {
    const contacts = this.store.users
      .map((u) => u.profile)
      .filter((profile) => this.canMessage(user, profile))
      .map((profile) => ({
        id: profile.id,
        name: profile.fullName,
        role: profile.role,
        universityId: profile.universityId,
      }));
    return {
      contacts,
      messages: this.store.listMessagesForUser(user.id),
    };
  }

  @Post()
  async send(
    @CurrentUser() user: UserProfileDto,
    @Body() body: { to?: string; text?: string },
  ): Promise<{ message: StoredMessageRecord }> {
    const recipient = this.store.users.find((u) => u.profile.id === body?.to)?.profile;
    if (!recipient || !this.canMessage(user, recipient)) {
      throw new ForbiddenException('Recipient unavailable');
    }
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    if (!text || text.length > 2000) {
      throw new BadRequestException('Enter 1–2000 characters');
    }

    const message = this.store.addMessage({
      id: `msg-${randomUUID()}`,
      from: user.id,
      to: recipient.id,
      text,
      createdAt: new Date().toISOString(),
    });

    await this.notifications.notifyUser(
      recipient.id,
      'New message',
      `Message from ${user.fullName}`,
      { route: '/messages' },
    );
    return { message };
  }
}
