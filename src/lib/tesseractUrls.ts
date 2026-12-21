/**
 * tesseractUrls.ts — Shared Tesseract.js language-data URL configuration.
 *
 * Kept dependency-free so lightweight UI modules (e.g. `assetCache.ts` inside
 * Settings) can reference the exact same `tessdata` URL as `ocrEngines.ts`
 * without pulling heavy OCR runtime code into the settings chunk.
 */

export const TESS_LANGS = "https://tessdata.projectnaptha.com/4.0.0";

export function getTesseractTrainedDataUrl(lang: string): string {
  const safe = lang.trim() || "eng";
  return `${TESS_LANGS}/${safe}.traineddata.gz`;
}
