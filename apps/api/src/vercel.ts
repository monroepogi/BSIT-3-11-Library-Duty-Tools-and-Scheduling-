import 'reflect-metadata';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Observable, from, switchMap } from 'rxjs';
import { AppModule } from './app.module';
import { PostgresSyncBridge } from './database/postgres-sync.bridge';
import { configureVitsApp } from './main';

@Injectable()
class ServerlessWriteFlushInterceptor implements NestInterceptor {
  constructor(private readonly bridge: PostgresSyncBridge) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<{ method?: string }>();
    const method = (req?.method ?? 'GET').toUpperCase();
    const isMutation = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';

    return next.handle().pipe(
      switchMap((result) =>
        isMutation
          ? from(this.bridge.flushWrites().then(() => result))
          : from(Promise.resolve(result)),
      ),
    );
  }
}

type ExpressLikeHandler = (req: IncomingMessage, res: ServerResponse) => void;

interface CachedVercelRuntime {
  expressHandler: ExpressLikeHandler;
  bridge: PostgresSyncBridge;
}

let cachedRuntimePromise: Promise<CachedVercelRuntime> | null = null;

async function initVercelHandler(): Promise<CachedVercelRuntime> {
  const app = await NestFactory.create(AppModule, { logger: ['error', 'warn', 'log'] });
  await configureVitsApp(app, process.env['NODE_ENV'] !== 'test');
  const bridge = app.get(PostgresSyncBridge);
  app.useGlobalInterceptors(new ServerlessWriteFlushInterceptor(bridge));
  await app.init();
  return {
    expressHandler: app.getHttpAdapter().getInstance() as ExpressLikeHandler,
    bridge,
  };
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!cachedRuntimePromise) {
    cachedRuntimePromise = initVercelHandler().catch((err) => {
      cachedRuntimePromise = null;
      throw err;
    });
  }
  const { expressHandler, bridge } = await cachedRuntimePromise;
  const url = req.url ?? '';
  const method = (req.method ?? 'GET').toUpperCase();
  const isMutation = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
  if (
    method !== 'OPTIONS' &&
    !url.startsWith('/v1/health') &&
    !url.startsWith('/v1/admin/database/')
  ) {
    await bridge.refreshForRequest(isMutation);
  }
  expressHandler(req, res);
}
