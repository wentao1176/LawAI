import { build as bundle } from 'esbuild';
import { build as buildUi } from 'vite';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = resolve(root, 'dist');
await Promise.all([
  bundle({
    absWorkingDir: root, entryPoints: {
      main: 'src/desktop/main.ts', preload: 'src/desktop/preload.ts', worker: 'src/desktop/worker.ts'
    }, outdir: output, outExtension: { '.js': '.cjs' }, platform: 'node', target: 'node24',
    bundle: true, format: 'cjs', external: ['electron'], logLevel: 'info'
  }),
  buildUi({
    root: resolve(root, 'src/ui'), base: './', configFile: false,
    build: { outDir: resolve(output, 'ui'), emptyOutDir: true, assetsInlineLimit: 4096, target: 'chrome137' }
  })
]);
