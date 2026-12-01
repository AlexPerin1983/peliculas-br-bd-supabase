// Gera supabase/functions/proposal-pdf/pdfBundle.js (ver bundleEntry.ts).
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

// Partes do jsPDF que só servem para HTML/SVG no navegador: viram módulo vazio.
const browserOnly = /^(html2canvas|dompurify|canvg|core-js)(\/.*)?$/;
const stubBrowserOnly = {
    name: 'stub-browser-only',
    setup(b) {
        b.onResolve({ filter: browserOnly }, args => ({ path: args.path, namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export default {};', loader: 'js' }));
    },
};

await build({
    entryPoints: [resolve(root, 'scripts/proposal-pdf/bundleEntry.ts')],
    outfile: resolve(root, 'supabase/functions/proposal-pdf/pdfBundle.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    legalComments: 'none',
    plugins: [stubBrowserOnly],
    banner: { js: '// Gerado por scripts/proposal-pdf/build.mjs. Não edite à mão.\n// deno-lint-ignore-file' },
    logLevel: 'info',
});
