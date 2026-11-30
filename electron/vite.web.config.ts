import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';
import { rewriteDevApiProxyPath } from './src/shared/web-api-routing.ts';
import { DEFAULT_BACKEND_PORT, DEFAULT_WEB_PORT, PRODUCT_NAME } from '../config/app-config.mjs';
import { buildCommit } from '../config/build-commit.mjs';

const root = resolve(import.meta.dirname, 'src/renderer');
const webDist = resolve(import.meta.dirname, '../frontend/dist');
const version = JSON.parse(
  readFileSync(resolve(import.meta.dirname, '../package.json'), 'utf8'),
).version;
const backendPort = process.env.OMNIVOICE_PORT || String(DEFAULT_BACKEND_PORT);
// A static hosted build (Vercel): the backend is another origin, chosen at
// runtime in Settings or defaulted by VITE_VOICE_SUITE_BACKEND_URL.
const hosted = process.env.VOICE_SUITE_HOSTED === '1';

/**
 * The hosted page talks to a backend on another origin, so its CSP must let
 * fetch/WebSocket/media reach HTTPS (and loopback HTTP for a backend on the
 * same computer). Everything else stays as strict as the desktop page.
 */
export function hostedCsp(html: string): string {
  return html.replace(/content="default-src 'self';[^"]*"/, () => {
    const policy = [
      "default-src 'self'",
      // The ONNX runtime loader and WebAssembly ship with the site. Allow
      // WebAssembly compilation without JS eval.
      "script-src 'self' 'wasm-unsafe-eval'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https: http://localhost:* http://127.0.0.1:*",
      "media-src 'self' blob: data: https: http://localhost:* http://127.0.0.1:*",
      'frame-src https://forms.gle https://docs.google.com',
      "connect-src 'self' blob: https: wss: http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:*",
      "font-src 'self' data:",
      "worker-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ];
    return `content="${policy.join('; ')}"`;
  });
}

export default defineConfig({
  root,
  publicDir: resolve(import.meta.dirname, 'public'),
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'app-identity',
      transformIndexHtml(html) {
        const named = html.replaceAll('__APP_PRODUCT_NAME__', PRODUCT_NAME);
        return hosted ? hostedCsp(named) : named;
      },
    },
    {
      name: 'renderer-boot-script',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'early-error-capture.js',
          source: readFileSync(resolve(import.meta.dirname, 'public/early-error-capture.js')),
        });
      },
    },
  ],
  define: {
    __APP_VERSION__: JSON.stringify(version),
    __BUILD_COMMIT__: JSON.stringify(buildCommit()),
    __WEB_DEPLOYMENT__: true,
    __HOSTED_FRONTEND__: hosted,
  },
  resolve: {
    alias: {
      '@': resolve(root, 'src'),
      '@shared': resolve(import.meta.dirname, 'src/shared'),
      // Free Browser Mode serves the ONNX runtime itself instead of loading it from a CDN.
      '@ort-dist': resolve(import.meta.dirname, '../node_modules/@huggingface/transformers/dist'),
      '@vercel/oidc': resolve(root, 'src/lib/vercel-oidc-browser.ts'),
    },
    dedupe: ['react', 'react-dom'],
  },
  optimizeDeps: { exclude: ['@scalar/api-reference-react'] },
  server: {
    host: 'localhost',
    // Same name the backend reads for its CORS/CSRF allow-list (core/csrf.py);
    // VOICESTUDIO_UI_PORT remains an accepted alias.
    port:
      Number(process.env.OMNIVOICE_UI_PORT || process.env.VOICESTUDIO_UI_PORT) || DEFAULT_WEB_PORT,
    strictPort: true,
    proxy: {
      '/api/ws': {
        target: `http://127.0.0.1:${backendPort}`,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ''),
        ws: true,
      },
      // Exactly /api or /api/...: a bare '/api' prefix also proxies app paths such as
      // /api-reference/..., where Settings > API (Scalar) leaves the page, so a reload broke.
      '^/api(?:[/?]|$)': {
        target: `http://127.0.0.1:${backendPort}`,
        changeOrigin: true,
        // Four backend router families genuinely own `/api`; every other
        // renderer request uses `/api` only as the Vite/Electron proxy prefix.
        rewrite: rewriteDevApiProxyPath,
      },
    },
  },
  build: {
    outDir: webDist,
    emptyOutDir: true,
    rollupOptions: { input: resolve(root, 'index.html') },
  },
});
