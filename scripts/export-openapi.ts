import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ApplicationClient } from '../src/client/application-client';
import { makeStudio } from '../src/server/composition';
import { startHttp } from '../src/server/http';

const data = await mkdtemp(join(tmpdir(), 'lawai-openapi-'));
try {
  const studio = await makeStudio({ data, resources: resolve('resources') });
  const service = await startHttp(studio);
  try {
    const spec = await new ApplicationClient(service).get('/openapi.json');
    await writeFile(resolve('docs/openapi.json'), JSON.stringify(spec, null, 2) + '\n');
  } finally { await service.close(); }
} finally { await rm(data, { recursive: true, force: true }); }
