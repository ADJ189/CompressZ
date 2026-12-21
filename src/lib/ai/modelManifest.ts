/**
 * modelManifest.ts — Immutable, commit-pinned and SHA-256-verified Hugging Face AI manifest.
 *
 * Security invariants:
 * - Zero `pytorch_model.bin` / pickle weights; only Safetensors, ONNX, JSON, and UTF-8 vocab files.
 * - Every repository is pinned to an immutable 40-char Git commit SHA (never `main` or branch tags).
 * - Every file includes exact byte size, hard upper bound, and lowercase SHA-256 digest.
 */

export interface VerifiedModelFileSpec {
  repo: string;
  revision: string;
  path: string;
  bytes: number;
  maxBytes: number;
  sha256: string;
}

export interface VerifiedModelSpec {
  id: string;
  repo: string;
  revision: string;
  format: "safetensors" | "onnx";
  estimatedMb: number;
  files: VerifiedModelFileSpec[];
}

const PINNED_HF_URL_RE =
  /^https:\/\/huggingface\.co\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/resolve\/([0-9a-f]{40})\/.+$/;

export function isPinnedHfAssetUrl(url: string): boolean {
  return PINNED_HF_URL_RE.test(url);
}

export function buildPinnedHfUrl(file: Pick<VerifiedModelFileSpec, "repo" | "revision" | "path">): string {
  if (!/^[0-9a-f]{40}$/.test(file.revision)) {
    throw new Error(`Refusing unpinned Hugging Face revision: ${file.revision}`);
  }
  return `https://huggingface.co/${file.repo}/resolve/${file.revision}/${file.path}`;
}

function makeFiles(
  repo: string,
  revision: string,
  entries: Array<{ path: string; bytes: number; sha256: string; maxBytes?: number }>,
): VerifiedModelFileSpec[] {
  return entries.map((e) => ({
    repo,
    revision,
    path: e.path,
    bytes: e.bytes,
    maxBytes: e.maxBytes ?? Math.ceil(e.bytes * 1.05) + 4096,
    sha256: e.sha256,
  }));
}

export const AI_MODEL_MANIFEST = {
  "classify-efficient": {
    id: "onnx-community/mobilenet_v2_1.0_224",
    repo: "onnx-community/mobilenet_v2_1.0_224",
    revision: "c5903ea5f5bb219f02c85a778af0fedf14f502d8",
    format: "onnx",
    estimatedMb: 4,
    files: makeFiles(
      "onnx-community/mobilenet_v2_1.0_224",
      "c5903ea5f5bb219f02c85a778af0fedf14f502d8",
      [
        {
          path: "config.json",
          bytes: 69787,
          sha256: "03a616e64c6ddd4c5b83a73eb7b486e5709e5cfedeff49e5acb586c19c527736",
        },
        {
          path: "onnx/model_quantized.onnx",
          bytes: 3696179,
          sha256: "fa1251c88a258b3f897bf3718f224e29956206a6878f8651d29e474bbff23630",
        },
      ],
    ),
  },
  "classify-powerful": {
    id: "google/vit-base-patch16-224",
    repo: "google/vit-base-patch16-224",
    revision: "3f49326eb077187dfe1c2a2bb15fbd74e6ab91e3",
    format: "safetensors",
    estimatedMb: 330,
    files: makeFiles(
      "google/vit-base-patch16-224",
      "3f49326eb077187dfe1c2a2bb15fbd74e6ab91e3",
      [
        {
          path: "config.json",
          bytes: 69665,
          sha256: "abdf73cc4ce79495a83f32a8c9265daa7a1363f5a3efa4704c88a6e7f45ad19d",
        },
        {
          path: "model.safetensors",
          bytes: 346293852,
          sha256: "1cea07110a4a47edc51420b2dda6f3b8b58e7256e8f44b4ea6aa9696162ccb5d",
        },
      ],
    ),
  },
  "ocr-handwriting": {
    id: "Xenova/trocr-small-handwritten",
    repo: "Xenova/trocr-small-handwritten",
    revision: "02bea33ca09a70e2e2d91140a7e6e1a729606a5b",
    format: "onnx",
    estimatedMb: 65,
    files: makeFiles(
      "Xenova/trocr-small-handwritten",
      "02bea33ca09a70e2e2d91140a7e6e1a729606a5b",
      [
        {
          path: "config.json",
          bytes: 4515,
          sha256: "ab388d889bdead2a554fc77ae4899caabdb279318e660b457afd29394e8ee43d",
        },
        {
          path: "tokenizer.json",
          bytes: 4494727,
          sha256: "68bcb5468c854362a615f3d2ff6a5e4091a85f4c8198993ed9a30afe0b143737",
        },
        {
          path: "onnx/encoder_model_quantized.onnx",
          bytes: 23082942,
          sha256: "2f29edbd925f8a49c9c7d1349895f960cf09d2efdc76fe23f957048d476e0d03",
        },
        {
          path: "onnx/decoder_model_quantized.onnx",
          bytes: 40159904,
          sha256: "40166e4f975b3cecd24bb422db80eb06912777c8e8a56ab44f6bd771ec5df553",
        },
      ],
    ),
  },
  "ocr-paddle-det": {
    id: "PaddlePaddle/PP-OCRv5_mobile_det_onnx",
    repo: "PaddlePaddle/PP-OCRv5_mobile_det_onnx",
    revision: "e6f4fa85f00e168c862bc462aebca69eef9b3d3d",
    format: "onnx",
    estimatedMb: 5,
    files: makeFiles(
      "PaddlePaddle/PP-OCRv5_mobile_det_onnx",
      "e6f4fa85f00e168c862bc462aebca69eef9b3d3d",
      [
        {
          path: "inference.onnx",
          bytes: 4826518,
          sha256: "a431985659dc921974177a95adcfbb90fd9e51989a5e04d70d0b75f597b6e61d",
        },
      ],
    ),
  },
  "ocr-paddle-rec-en": {
    id: "PaddlePaddle/en_PP-OCRv5_mobile_rec_onnx",
    repo: "PaddlePaddle/en_PP-OCRv5_mobile_rec_onnx",
    revision: "3fafbc3b5dcf93dd72add9f48368be8a3a2cd33b",
    format: "onnx",
    estimatedMb: 8,
    files: makeFiles(
      "PaddlePaddle/en_PP-OCRv5_mobile_rec_onnx",
      "3fafbc3b5dcf93dd72add9f48368be8a3a2cd33b",
      [
        {
          path: "inference.onnx",
          bytes: 7848423,
          sha256: "b5f833dfc5d0eb71da397b4efa06ebeee9b431b690a47d6af40d77d8eabc557f",
        },
      ],
    ),
  },
  "ocr-paddle-dict-en": {
    id: "monkt/paddleocr-onnx/languages/english/dict",
    repo: "monkt/paddleocr-onnx",
    revision: "7b02d0a30a07ba2b92ad1ff5a8941ae2c633de65",
    format: "onnx",
    estimatedMb: 1,
    files: makeFiles(
      "monkt/paddleocr-onnx",
      "7b02d0a30a07ba2b92ad1ff5a8941ae2c633de65",
      [
        {
          path: "languages/english/dict.txt",
          bytes: 1416,
          sha256: "e025a66d31f327ba0c232e03f407ae8d105e1e709e7ccb3f408aa778c24e70d6",
        },
      ],
    ),
  },
  "ocr-paddle-rec-ch": {
    id: "PaddlePaddle/PP-OCRv5_mobile_rec_onnx",
    repo: "PaddlePaddle/PP-OCRv5_mobile_rec_onnx",
    revision: "ed152b8b495f84de93cda5709d768548a9127622",
    format: "onnx",
    estimatedMb: 16,
    files: makeFiles(
      "PaddlePaddle/PP-OCRv5_mobile_rec_onnx",
      "ed152b8b495f84de93cda5709d768548a9127622",
      [
        {
          path: "inference.onnx",
          bytes: 16534782,
          sha256: "da72dc72ca4dc220df0dfde68c1dedc31c58d3e76a25871122e5056227d50092",
        },
      ],
    ),
  },
  "ocr-paddle-dict-ch": {
    id: "monkt/paddleocr-onnx/languages/chinese/dict",
    repo: "monkt/paddleocr-onnx",
    revision: "7b02d0a30a07ba2b92ad1ff5a8941ae2c633de65",
    format: "onnx",
    estimatedMb: 1,
    files: makeFiles(
      "monkt/paddleocr-onnx",
      "7b02d0a30a07ba2b92ad1ff5a8941ae2c633de65",
      [
        {
          path: "languages/chinese/dict.txt",
          bytes: 74012,
          sha256: "d1979e9f794c464c0d2e0b70a7fe14dd978e9dc644c0e71f14158cdf8342af1b",
        },
      ],
    ),
  },
  "vision-rmbg": {
    id: "briaai/RMBG-1.4",
    repo: "briaai/RMBG-1.4",
    revision: "da1d078376e6691105a5530a374a010627fc60b5",
    format: "onnx",
    estimatedMb: 42,
    files: makeFiles(
      "briaai/RMBG-1.4",
      "da1d078376e6691105a5530a374a010627fc60b5",
      [
        {
          path: "onnx/model_quantized.onnx",
          bytes: 44403226,
          sha256: "a6648479275dfd0ede0f3a8abc20aa5c437b394681b05e5af6d268250aaf40f3",
        },
      ],
    ),
  },
  "vision-depth": {
    id: "depth-anything/Depth-Anything-V2-Small-hf",
    repo: "depth-anything/Depth-Anything-V2-Small-hf",
    revision: "5426e4f0f36572d16453bbda7a8389317b1bef99",
    format: "safetensors",
    estimatedMb: 95,
    files: makeFiles(
      "depth-anything/Depth-Anything-V2-Small-hf",
      "5426e4f0f36572d16453bbda7a8389317b1bef99",
      [
        {
          path: "model.safetensors",
          bytes: 99173660,
          sha256: "3152477ce0d8d6978d76b995120de97cb5b928701fd0f817769f59e249a16b70",
        },
      ],
    ),
  },
  "vision-upscale": {
    id: "Xenova/swin2SR-classical-sr-x2-64",
    repo: "Xenova/swin2SR-classical-sr-x2-64",
    revision: "71e28a83cfb61f5dc95bafdeebf2815167914f2b",
    format: "onnx",
    estimatedMb: 20,
    files: makeFiles(
      "Xenova/swin2SR-classical-sr-x2-64",
      "71e28a83cfb61f5dc95bafdeebf2815167914f2b",
      [
        {
          path: "onnx/model_quantized.onnx",
          bytes: 21471413,
          sha256: "83cff83efba9df253c5d11cda5b944d0ce4d4ef595d2669dc268421519fe34ec",
        },
      ],
    ),
  },
  "vision-sam": {
    id: "lmz/candle-sam",
    repo: "lmz/candle-sam",
    revision: "8b4cb7c743f3b3cb8afd212a86ae15b1bbfdac97",
    format: "safetensors",
    estimatedMb: 39,
    files: makeFiles(
      "lmz/candle-sam",
      "8b4cb7c743f3b3cb8afd212a86ae15b1bbfdac97",
      [
        {
          path: "mobile_sam-tiny-vitt.safetensors",
          bytes: 40613024,
          sha256: "5ad43a841b57cc798e2837e251c15aa9f602868a1780d195459383d117784cf7",
        },
      ],
    ),
  },
  "vision-privacy": {
    id: "Xenova/detr-resnet-50",
    repo: "Xenova/detr-resnet-50",
    revision: "8be7ab59ff663484ee9ba2e8d8f267330d5ad03e",
    format: "onnx",
    estimatedMb: 41,
    files: makeFiles(
      "Xenova/detr-resnet-50",
      "8be7ab59ff663484ee9ba2e8d8f267330d5ad03e",
      [
        {
          path: "config.json",
          bytes: 4812,
          sha256: "2daaf8af0b4fe9d075fd728a6967b89a1084849d1b25de26338f97cd6ef41466",
        },
        {
          path: "onnx/model_quantized.onnx",
          bytes: 43102531,
          sha256: "cae09a307ed9247da7e2ce8bcf81522a6817f1ea2e82b9c4dde59f5964b62b4f",
        },
      ],
    ),
  },
} as const satisfies Record<string, VerifiedModelSpec>;

export type AiModelManifestKey = keyof typeof AI_MODEL_MANIFEST;
