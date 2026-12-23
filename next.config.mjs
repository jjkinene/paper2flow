const PDFJS_SERVERLESS_FILES = [
  './node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs',
  './node_modules/pdfjs-dist/wasm/**/*',
  './node_modules/pdfjs-dist/standard_fonts/**/*',
  './node_modules/pdfjs-dist/cmaps/**/*',
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        ],
      },
    ];
  },
  experimental: {
    outputFileTracingIncludes: {
      '/api/forms/[formId]/export': ['./app/fonts/GeistVF.woff'],
      '/api/forms/[formId]/extract': PDFJS_SERVERLESS_FILES,
      '/api/forms/[formId]/source': PDFJS_SERVERLESS_FILES,
    },
    // Next's default 1 MB Server Action limit is too small for PDF uploads.
    // On Vercel, requests may still have a lower platform-level payload limit;
    // large files require direct-to-Storage uploads in a future update.
    serverActions: { bodySizeLimit: '25mb' },
    serverComponentsExternalPackages: [
      "pdfjs-dist",
      "@napi-rs/canvas",
    ],
  },
};

export default nextConfig;
