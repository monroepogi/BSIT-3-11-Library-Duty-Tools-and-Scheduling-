import 'reflect-metadata';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  ValidationPipe,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import { Observable, from, switchMap } from 'rxjs';
import { AppModule } from './app.module';
import { ApiExceptionFilter } from './common/api-error';
import { loadApiConfig } from './common/config';
import { PostgresSyncBridge } from './database/postgres-sync.bridge';

export function createVitsOpenApiDocument(
  app: Awaited<ReturnType<typeof NestFactory.create>>,
): OpenAPIObject {
  const swaggerConfig = new DocumentBuilder()
    .setTitle('VITS Library Duty & Scheduling API')
    .setDescription(
      'Offline-first Student/OIC mobile sync API and Admin Web management API for University Library duty operations.',
    )
    .setVersion('1.0')
    .addBearerAuth()
    .build();
  return SwaggerModule.createDocument(app, swaggerConfig);
}

function makeRateLimitEnvelope(message: string) {
  return {
    error: {
      code: 'RATE_LIMITED',
      message,
      correlationId: 'rate-limit',
      timestamp: new Date().toISOString(),
    },
  };
}

export async function configureVitsApp(
  app: Awaited<ReturnType<typeof NestFactory.create>>,
  enableRateLimit = true,
) {
  const cfg = loadApiConfig();

  app.setGlobalPrefix('v1');
  const expressApp = app as NestExpressApplication;
  expressApp.set?.('trust proxy', 1);
  expressApp.useBodyParser?.('json', { limit: '8mb' });
  app.use(helmet());
  app.enableCors({
    origin: cfg.corsOrigins,
    credentials: false,
  });

  if (enableRateLimit) {
    const isProd = process.env['VERCEL'] === '1' || process.env['NODE_ENV'] === 'production';
    app.use(
      '/v1/auth/login',
      rateLimit({
        windowMs: 15 * 60 * 1000,
        limit: isProd ? 20 : 1000,
        standardHeaders: true,
        legacyHeaders: false,
        message: makeRateLimitEnvelope(
          'Too many login attempts. Please wait before trying again.',
        ),
      }),
    );
    app.use(
      '/v1/auth/refresh',
      rateLimit({
        windowMs: 15 * 60 * 1000,
        limit: isProd ? 30 : 1000,
        standardHeaders: true,
        legacyHeaders: false,
        message: makeRateLimitEnvelope('Too many token refresh attempts. Please wait.'),
      }),
    );
    app.use(
      '/v1',
      rateLimit({
        windowMs: 60 * 1000,
        limit: isProd ? 300 : 5000,
        standardHeaders: true,
        legacyHeaders: false,
        message: makeRateLimitEnvelope('API rate limit exceeded. Slow down requests.'),
      }),
    );
  }

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: false,
    }),
  );
  app.useGlobalFilters(new ApiExceptionFilter());

  if (process.env['VERCEL'] !== '1' && process.env['NODE_ENV'] !== 'production') {
    const doc = createVitsOpenApiDocument(app);
    SwaggerModule.setup('v1/docs', app, doc);
  }

  return cfg;
}

@Injectable()
class LocalWriteFlushInterceptor implements NestInterceptor {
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

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  const cfg = await configureVitsApp(app, cfgShouldLimit());
  const bridge = app.get(PostgresSyncBridge);
  app.useGlobalInterceptors(new LocalWriteFlushInterceptor(bridge));
  app.use((req: IncomingMessage, _res: ServerResponse, next: (err?: unknown) => void) => {
    const url = req.url ?? '';
    const method = (req.method ?? 'GET').toUpperCase();
    const isMutation = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
    if (
      method !== 'OPTIONS' &&
      !url.startsWith('/v1/health') &&
      !url.startsWith('/v1/admin/database/')
    ) {
      void bridge
        .refreshForRequest(isMutation)
        .then(() => next())
        .catch(() => next());
      return;
    }
    next();
  });
  await app.listen(cfg.port);
  console.log(`VITS API listening on http://localhost:${cfg.port}/v1 (OpenAPI: /v1/docs)`);
}

function cfgShouldLimit(): boolean {
  return process.env['NODE_ENV'] !== 'test';
}

const entryArg = process.argv[1]?.replace(/\\/g, '/') ?? '';
const isEntrypoint = entryArg.endsWith('main.ts') || entryArg.endsWith('main.cjs');

if (isEntrypoint || process.env['VITS_API_AUTOSTART'] === 'true') {
  void bootstrap();
}
