/**
 * Paper2Flow — Serverless-Safe pdfjs-dist Loader
 *
 * Why this exists:
 * `pdfjs-dist/legacy/build/pdf.mjs` dynamically imports `./pdf.worker.mjs` with
 * a `webpackIgnore: true` comment. On Vercel Serverless, `@vercel/nft` does NOT
 * trace dynamically ignored imports, causing `pdfjs.getDocument()` to throw
 * `Setting up fake worker failed: Cannot find module '.../pdf.worker.mjs'`.
 *
 * `pdfjs-dist` checks `globalThis.pdfjsWorker?.WorkerMessageHandler` FIRST
 * before attempting any dynamic worker import. By explicitly importing
 * `pdfjs-dist/legacy/build/pdf.worker.mjs` and registering it on `globalThis`,
 * we guarantee:
 *   1. Next.js / Vercel file tracing bundles `pdf.worker.mjs`.
 *   2. Zero runtime filesystem lookup for the fake worker on Vercel Serverless.
 *   3. Safe DOMMatrix / ImageData / Path2D polyfills via `@napi-rs/canvas`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export type PdfJsModule = typeof import('pdfjs-dist/legacy/build/pdf.mjs');

interface GlobalWithPdfJs {
  pdfjsWorker?: unknown;
  DOMMatrix?: unknown;
  ImageData?: unknown;
  Path2D?: unknown;
}

let cachedPdfJsPromise: Promise<PdfJsModule> | null = null;

function resolvePdfJsAssetDirUrl(subdir: 'standard_fonts' | 'cmaps' | 'wasm'): string | undefined {
  const candidates = [
    path.join(process.cwd(), 'node_modules', 'pdfjs-dist', subdir),
    path.join('/var/task', 'node_modules', 'pdfjs-dist', subdir),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        const url = pathToFileURL(candidate).href;
        return url.endsWith('/') ? url : `${url}/`;
      }
    } catch {
      // Ignore inaccessible path probes in restricted environments
    }
  }
  return undefined;
}

async function ensureCanvasDomPolyfills(): Promise<void> {
  const g = globalThis as unknown as GlobalWithPdfJs;
  if (g.DOMMatrix && g.ImageData && g.Path2D) return;
  try {
    const canvasMod = await import('@napi-rs/canvas');
    if (!g.DOMMatrix && canvasMod.DOMMatrix) {
      g.DOMMatrix = canvasMod.DOMMatrix;
    }
    if (!g.ImageData && canvasMod.ImageData) {
      g.ImageData = canvasMod.ImageData;
    }
    if (!g.Path2D && canvasMod.Path2D) {
      g.Path2D = canvasMod.Path2D;
    }
  } catch {
    // Non-fatal for text-only PDF inspection; rendering callers handle missing canvas cleanly
  }
}

/**
 * Load `pdfjs-dist` with an in-process worker registered on `globalThis.pdfjsWorker`
 * so serverless environments never fail trying to resolve `./pdf.worker.mjs` dynamically.
 */
export async function loadPdfJs(): Promise<PdfJsModule> {
  if (!cachedPdfJsPromise) {
    cachedPdfJsPromise = (async () => {
      await ensureCanvasDomPolyfills();

      // Explicit module imports ensure bundlers & Vercel NFT trace both files.
      const [pdfjs, workerMod] = await Promise.all([
        import('pdfjs-dist/legacy/build/pdf.mjs'),
        import('pdfjs-dist/legacy/build/pdf.worker.mjs'),
      ]);

      const g = globalThis as unknown as GlobalWithPdfJs;
      if (!g.pdfjsWorker && workerMod && typeof workerMod === 'object' && 'WorkerMessageHandler' in workerMod) {
        g.pdfjsWorker = workerMod;
      }

      return pdfjs;
    })().catch((err) => {
      // Never cache a transient initialization failure
      cachedPdfJsPromise = null;
      throw err;
    });
  }

  return cachedPdfJsPromise;
}

/**
 * Open a PDF byte buffer with serverless-safe defaults and optional bundled font/CMap/WASM paths.
 */
export async function openPdfDocument(pdfBytes: Uint8Array) {
  const pdfjs = await loadPdfJs();
  const standardFontDataUrl = resolvePdfJsAssetDirUrl('standard_fonts');
  const cMapUrl = resolvePdfJsAssetDirUrl('cmaps');
  const wasmUrl = resolvePdfJsAssetDirUrl('wasm');

  return pdfjs.getDocument({
    data: new Uint8Array(pdfBytes),
    verbosity: 0,
    useSystemFonts: true,
    disableFontFace: true,
    ...(standardFontDataUrl ? { standardFontDataUrl } : {}),
    ...(cMapUrl ? { cMapUrl, cMapPacked: true } : {}),
    ...(wasmUrl ? { wasmUrl } : {}),
  });
}
