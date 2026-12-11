#!/usr/bin/env node
/**
 * scripts/verify-ai-manifest.mjs
 *
 * Queries Hugging Face Hub (`?blobs=true`) for pinned model repositories,
 * resolves exact 40-char commit SHAs, byte sizes, and SHA-256 digests (computing
 * SHA-256 directly over HTTP for non-LFS JSON/text files), and verifies or prints
 * canonical `MODEL_MANIFEST` entries for `src/lib/ai/modelManifest.ts`.
 */
import { createHash } from "node:crypto";

const CANDIDATE_REPOS = [
  { key: "classify-efficient-timm", repo: "timm/mobilenetv4_conv_small.e2400_r224_in1k", patterns: ["model.safetensors", "config.json"] },
  { key: "classify-efficient-onnx", repo: "onnx-community/mobilenet_v2_1.0_224", patterns: ["onnx/model_quantized.onnx", "onnx/model.onnx", "config.json"] },
  { key: "classify-efficient-google", repo: "google/mobilenet_v2_1.0_224", patterns: ["model.safetensors", "config.json", "preprocessor_config.json"] },
  { key: "classify-powerful", repo: "google/vit-base-patch16-224", patterns: ["model.safetensors", "config.json", "preprocessor_config.json"] },
  { key: "ocr-handwriting-xenova", repo: "Xenova/trocr-small-handwritten", patterns: [/\.onnx$/i, "config.json", "tokenizer.json", "generation_config.json"] },
  { key: "ocr-handwriting-ms", repo: "microsoft/trocr-small-handwritten", patterns: [/safetensors|bin|config\.json|tokenizer\.json|vocab\.json|merges\.txt/i] },
  { key: "ocr-paddle", repo: "monkt/paddleocr-onnx", patterns: [/detection\/.*\.onnx$/i, /languages\/english\/.*\.onnx$/i, /languages\/english\/dict\.txt$/i, /languages\/chinese\/.*\.onnx$/i, /languages\/chinese\/dict\.txt$/i] },
  { key: "ocr-paddle-alt", repo: "deepghs/paddleocr", patterns: [/PP-OCRv4.*\.onnx$/i, /en_PP-OCRv4.*\.onnx$/i, /ch_PP-OCRv4.*\.onnx$/i] },
  { key: "vision-rmbg", repo: "briaai/RMBG-1.4", patterns: ["onnx/model.onnx", "onnx/model_quantized.onnx", "model.safetensors", "config.json"] },
  { key: "vision-depth", repo: "depth-anything/Depth-Anything-V2-Small-hf", patterns: ["model.safetensors", "config.json"] },
  { key: "vision-upscale", repo: "Xenova/swin2SR-classical-sr-x2-64", patterns: ["onnx/model.onnx", "onnx/model_quantized.onnx", "config.json"] },
  { key: "vision-sam", repo: "lmz/candle-sam", patterns: [/mobile_sam.*\.safetensors$/i, /sam.*\.safetensors$/i] },
  { key: "vision-privacy", repo: "Xenova/detr-resnet-50", patterns: ["onnx/model.onnx", "onnx/model_quantized.onnx", "config.json"] },
];

async function sha256Url(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const sha256 = createHash("sha256").update(buf).digest("hex");
  return { sha256, bytes: buf.byteLength };
}

function matchesPattern(filename, patterns) {
  return patterns.some((p) => (p instanceof RegExp ? p.test(filename) : filename === p));
}

async function main() {
  for (const item of CANDIDATE_REPOS) {
    const revPart = item.revision ? `/revision/${encodeURIComponent(item.revision)}` : "";
    const apiUrl = `https://huggingface.co/api/models/${item.repo}${revPart}?blobs=true`;
    try {
      const res = await fetch(apiUrl);
      if (!res.ok) {
        console.log(`[${item.key}] ${item.repo} -> HTTP ${res.status}`);
        continue;
      }
      const data = await res.json();
      const sha = data.sha;
      console.log(`\n=== ${item.key}: ${item.repo} @ ${sha} ===`);
      const siblings = (data.siblings || []).filter((s) => matchesPattern(s.rfilename, item.patterns));
      for (const s of siblings.slice(0, 30)) {
        const size = s.size ?? s.lfs?.size ?? 0;
        let digest = s.lfs?.sha256 ?? null;
        if (!digest && size > 0 && size <= 8 * 1024 * 1024) {
          const rawUrl = `https://huggingface.co/${item.repo}/resolve/${sha}/${s.rfilename}`;
          const h = await sha256Url(rawUrl);
          digest = h.sha256;
        }
        let redirectHost = "";
        if (s.lfs?.sha256) {
          try {
            const rawUrl = `https://huggingface.co/${item.repo}/resolve/${sha}/${s.rfilename}`;
            const headRes = await fetch(rawUrl, { method: "HEAD", redirect: "manual" });
            const loc = headRes.headers.get("location");
            if (loc) redirectHost = ` redirectHost=${new URL(loc).host}`;
          } catch { /* ignore */ }
        }
        console.log(`  - ${s.rfilename} | bytes=${size} | sha256=${digest ?? "pending"}${redirectHost}`);
      }
    } catch (err) {
      console.log(`[${item.key}] ${item.repo} -> ERR: ${err.message}`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
