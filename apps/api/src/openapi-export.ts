import 'reflect-metadata';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { configureVitsApp, createVitsOpenApiDocument } from './main';

async function exportOpenApi(): Promise<void> {
  const app = await NestFactory.create(AppModule, { logger: false });
  await configureVitsApp(app, false);
  const doc = createVitsOpenApiDocument(app);
  const outPath = resolve(process.cwd(), 'apps/api/openapi.json');
  writeFileSync(outPath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  await app.close();
  console.log(`Exported OpenAPI specification -> ${outPath} (${Object.keys(doc.paths).length} paths)`);
}

void exportOpenApi();
