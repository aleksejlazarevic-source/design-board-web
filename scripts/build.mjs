import { cpSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outdir = path.join(root, 'public', 'vendor');
const ortDist = path.join(root, 'node_modules', 'onnxruntime-web', 'dist');

const imglyPkg = JSON.parse(readFileSync(path.join(root, 'node_modules', '@imgly', 'background-removal', 'package.json'), 'utf8'));
const publicPath = `https://staticimgly.com/@imgly/background-removal-data/${imglyPkg.version}/dist/`;

mkdirSync(outdir, { recursive: true });

const ortFiles = [
  'ort.wasm.bundle.min.mjs',
  'ort.webgpu.bundle.min.mjs',
  'ort-wasm-simd-threaded.wasm',
  'ort-wasm-simd-threaded.mjs',
];
for (const name of ortFiles) cpSync(path.join(ortDist, name), path.join(outdir, name));

const ortAlias = {
  'onnxruntime-web': './ort.wasm.bundle.min.mjs',
  'onnxruntime-web/webgpu': './ort.webgpu.bundle.min.mjs',
};

await esbuild.build({
  absWorkingDir: root,
  entryPoints: [path.join(root, 'src', 'photo-nobg-entry.js')],
  outfile: path.join(outdir, 'photo-nobg.bundle.js'),
  bundle: true,
  format: 'esm',
  minify: true,
  platform: 'browser',
  target: 'es2022',
  legalComments: 'none',
  define: {
    'process.env.NODE_ENV': '"production"',
    '__NOBG_PUBLIC_PATH__': JSON.stringify(publicPath),
  },
  plugins: [{
    name: 'onnxruntime-sidecar',
    setup(build) {
      build.onResolve({ filter: /^onnxruntime-web(\/.*)?$/ }, (args) => ({
        path: ortAlias[args.path] || './ort.wasm.bundle.min.mjs',
        external: true,
      }));
    },
  }],
});
