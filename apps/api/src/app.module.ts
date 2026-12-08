import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { JwtAuthGuard, RolesGuard } from './common/auth.guards';
import { CorrelationMiddleware } from './common/correlation.middleware';
import { FcmPushAdapter, InMemoryStorageAdapter } from './common/ports';
import { DualSupabaseService } from './database/dual-supabase.service';
import { PostgresSyncBridge } from './database/postgres-sync.bridge';
import { AdminController, AdminRequestDecisionController } from './modules/admin/admin.controller';
import { AnalyticsController, AnalyticsService } from './modules/analytics/analytics.controller';
import { WarehousePoolService } from './modules/analytics/warehouse-pool.service';
import { AuthController, AuthService } from './modules/auth/auth.controller';
import { HealthController } from './modules/health/health.controller';
import { NotificationsController } from './modules/notifications/notifications.controller';
import { MessagesController } from './modules/notifications/messages.controller';
import { RequestsController, RequestsService } from './modules/requests/requests.controller';
import { RosterController } from './modules/roster/roster.controller';
import { SyncController, SyncEngineService } from './modules/sync/sync.controller';
import { TasksController } from './modules/tasks/tasks.controller';
import { TrustController } from './modules/trust/trust.controller';
import { VisitorsController, VisitorsService } from './modules/visitors/visitors.controller';
import { InMemoryApiStore } from './repositories/in-memory.store';
import { PostgresRepositoryAdapter } from './repositories/postgres-repository.adapter';

@Module({
  imports: [JwtModule.register({})],
  controllers: [
    HealthController,
    AuthController,
    TrustController,
    SyncController,
    RosterController,
    TasksController,
    RequestsController,
    VisitorsController,
    AdminController,
    AdminRequestDecisionController,
    AnalyticsController,
    NotificationsController,
    MessagesController,
  ],
  providers: [
    DualSupabaseService,
    WarehousePoolService,
    PostgresRepositoryAdapter,
    InMemoryApiStore,
    PostgresSyncBridge,
    InMemoryStorageAdapter,
    FcmPushAdapter,
    AuthService,
    RequestsService,
    VisitorsService,
    SyncEngineService,
    AnalyticsService,
    JwtAuthGuard,
    RolesGuard,
  ],
  exports: [InMemoryApiStore],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationMiddleware).forRoutes('*');
  }
}
