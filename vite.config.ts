import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// App version for Settings → General. The fallback only matters when
// package.json cannot be read; keep it in sync with package.json's version.
let appVersion = "1.16.5";
try {
  appVersion =
    (JSON.parse(
      readFileSync(
        fileURLToPath(new URL("./package.json", import.meta.url)),
        "utf8",
      ),
    ).version as string) || appVersion;
} catch {
  // Fallback if package.json read fails
}

// Content-Security-Policy. `public/_headers` ships the enforcing copy to
// Cloudflare Pages; the dev server sends the same policy as Report-Only so a
// violation shows up in the console without blocking HMR, and `vite preview`
// enforces it so the built bundle can be checked before deploy.
// `tests/securityCsp.test.ts` asserts the two copies stay identical.
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval' blob: https://cdn.jsdelivr.net/npm/mammoth@1.11.0/ https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/ https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/ https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.0/ https://cdn.jsdelivr.net/npm/7z-wasm@1.2.0/ https://cdn.jsdelivr.net/npm/@neslinesli93/qpdf-wasm@0.3.0/ https://cdn.jsdelivr.net/npm/pdfjs-dist@4.4.168/ https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/ https://cdn.jsdelivr.net/npm/@pdf-lib/fontkit@1.1.1/ https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.10/ https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/ https://cdn.jsdelivr.net/npm/@ffmpeg/core-mt@0.12.6/ https://cdn.jsdelivr.net/npm/zxing-wasm@2.2.2/ https://esm.sh/@ffmpeg/ffmpeg@0.12.10 https://esm.sh/@ffmpeg/ffmpeg@0.12.10/ https://esm.sh/@ffmpeg/util@0.12.2 https://esm.sh/@ffmpeg/util@0.12.2/ https://esm.sh/@jsquash/avif@1.3.0/ https://esm.sh/@jsquash/jxl@1.3.0/ https://esm.sh/@jsquash/jpeg@1.6.0 https://esm.sh/@jsquash/jpeg@1.6.0/ https://esm.sh/@jsquash/webp@1.5.0 https://esm.sh/@jsquash/webp@1.5.0/ https://esm.sh/@jsquash/oxipng@2.3.0/ https://esm.sh/utif@3.1.0 https://esm.sh/utif@3.1.0/ https://esm.sh/upng-js@2.1.0 https://esm.sh/upng-js@2.1.0/ https://esm.sh/heic2any@0.0.4 https://esm.sh/heic2any@0.0.4/ https://esm.sh/mediabunny@1.62.1 https://esm.sh/mediabunny@1.62.1/",
  "worker-src 'self' blob: https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/ https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.0/ https://cdn.jsdelivr.net/npm/7z-wasm@1.2.0/ https://cdn.jsdelivr.net/npm/@neslinesli93/qpdf-wasm@0.3.0/ https://cdn.jsdelivr.net/npm/pdfjs-dist@4.4.168/ https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.10/ https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/ https://cdn.jsdelivr.net/npm/@ffmpeg/core-mt@0.12.6/ https://cdn.jsdelivr.net/npm/zxing-wasm@2.2.2/",
  "child-src 'self' blob:",
  "connect-src 'self' blob: data: https://cdn.jsdelivr.net https://esm.sh https://tessdata.projectnaptha.com https://huggingface.co https://cdn-lfs.huggingface.co https://cdn-lfs-us-1.huggingface.co https://cdn-lfs-eu-1.huggingface.co https://*.cdn.hf.co https://cas-bridge.xethub.hf.co https://fonts.googleapis.com https://fonts.gstatic.com https://*.ingest.us.sentry.io https://*.sentry.io",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' blob: data:",
  "media-src 'self' blob: data:",
  "frame-src 'self' blob: data:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "require-trusted-types-for 'script'",
].join("; ");

export default defineConfig(({ mode }) => ({
  root: ".",
  publicDir: "public",
  plugins: [svelte()],
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },
  build: {
    outDir: "dist",
    target: "esnext",
    sourcemap: mode !== "production",
    rollupOptions: {
      input: {
        main: "index.html",
      },
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/svelte/")) return "svelte-vendor";
          if (id.includes("node_modules/@noble/")) return "crypto-vendor";
          return undefined;
        },
      },
    },
  },
  server: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "credentialless",
      "Content-Security-Policy-Report-Only": CSP,
    },
  },
  preview: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "credentialless",
      "Content-Security-Policy": CSP,
    },
  },
}));
