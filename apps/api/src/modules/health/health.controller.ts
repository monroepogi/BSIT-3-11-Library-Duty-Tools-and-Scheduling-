import { Controller, Get, Inject } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { DualSupabaseService, type DualDatabaseHealth } from '../../database/dual-supabase.service';

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(@Inject(DualSupabaseService) private readonly dualDb: DualSupabaseService) {}

  @Get()
  async getHealth(): Promise<{
    status: 'ok';
    serverTime: string;
    database: DualDatabaseHealth;
  }> {
    return {
      status: 'ok',
      serverTime: new Date().toISOString(),
      database: await this.dualDb.checkHealth(),
    };
  }
}
