/**
 * imageCodecWorker.ts — Same-origin ('self') module worker executing MozJPEG,
 * OxiPNG, Palette PNG (UPNG/Rust), TIFF, QOI, and separable resampling off the main thread.
 */

import type { ResampleKernel } from "../types";
import { encodeMozjpegDirect } from "./mozjpegCodec";
import { optimizePngDirect } from "./oxipngCodec";
import {
  decodeTiffBytesDirect,
  encodeQuantizedPngDirect,
  encodeTiffBytesDirect,
} from "./tiffApngCodec";
import { decodeQoiAsyncDirect, encodeQoiAsyncDirect } from "./bmpIcoQoi";
import { resampleRgbaAsyncDirect } from "./resample";

type CodecWorkerRequest =
  | {
      id: number;
      op: "mozjpeg";
      data: ArrayBuffer;
      width: number;
      height: number;
      qualityUnit: number;
    }
  | {
      id: number;
      op: "oxipng";
      data: ArrayBuffer;
      level: number;
    }
  | {
      id: number;
      op: "imagequant";
      data: ArrayBuffer;
      width: number;
      height: number;
      qualityUnit: number;
    }
  | {
      id: number;
      op: "tiff-encode";
      data: ArrayBuffer;
      width: number;
      height: number;
    }
  | {
      id: number;
      op: "tiff-decode";
      data: ArrayBuffer;
    }
  | {
      id: number;
      op: "qoi-encode";
      data: ArrayBuffer;
      width: number;
      height: number;
      channels: 3 | 4;
    }
  | {
      id: number;
      op: "qoi-decode";
      data: ArrayBuffer;
    }
  | {
      id: number;
      op: "resample";
      data: ArrayBuffer;
      srcW: number;
      srcH: number;
      dstW: number;
      dstH: number;
      kernel: ResampleKernel;
      linearScaling: boolean;
    };

function toExactArrayBuffer(view: Uint8Array | Uint8ClampedArray): ArrayBuffer {
  if (
    view.byteOffset === 0 &&
    view.byteLength === view.buffer.byteLength &&
    view.buffer instanceof ArrayBuffer
  ) {
    return view.buffer;
  }
  return view.slice().buffer;
}

if (
  typeof self !== "undefined" &&
  typeof (self as unknown as { document?: unknown }).document === "undefined"
) {
  self.onmessage = async (event: MessageEvent<CodecWorkerRequest>) => {
    if (event.origin === "null") return;
    if (event.origin !== "" && event.origin !== self.location?.origin) return;

    const req = event.data;
    try {
      switch (req.op) {
        case "mozjpeg": {
          const pixels = new Uint8ClampedArray(req.data);
          const img =
            typeof ImageData !== "undefined"
              ? new ImageData(pixels, req.width, req.height)
              : ({ data: pixels, width: req.width, height: req.height } as ImageData);
          const buf = await encodeMozjpegDirect(img, req.qualityUnit);
          self.postMessage({ id: req.id, ok: true, buffer: buf }, { transfer: [buf] });
          return;
        }
        case "oxipng": {
          const out = await optimizePngDirect(new Uint8Array(req.data), req.level);
          const buf = toExactArrayBuffer(out);
          self.postMessage({ id: req.id, ok: true, buffer: buf }, { transfer: [buf] });
          return;
        }
        case "imagequant": {
          const out = await encodeQuantizedPngDirect(
            new Uint8ClampedArray(req.data),
            req.width,
            req.height,
            req.qualityUnit,
          );
          const buf = toExactArrayBuffer(out);
          self.postMessage({ id: req.id, ok: true, buffer: buf }, { transfer: [buf] });
          return;
        }
        case "tiff-encode": {
          const out = await encodeTiffBytesDirect(
            new Uint8ClampedArray(req.data),
            req.width,
            req.height,
          );
          const buf = toExactArrayBuffer(out);
          self.postMessage({ id: req.id, ok: true, buffer: buf }, { transfer: [buf] });
          return;
        }
        case "tiff-decode": {
          const dec = await decodeTiffBytesDirect(new Uint8Array(req.data));
          const buf = toExactArrayBuffer(dec.data);
          self.postMessage(
            { id: req.id, ok: true, buffer: buf, width: dec.width, height: dec.height },
            { transfer: [buf] },
          );
          return;
        }
        case "qoi-encode": {
          const out = await encodeQoiAsyncDirect(
            new Uint8ClampedArray(req.data),
            req.width,
            req.height,
            req.channels,
          );
          const buf = toExactArrayBuffer(out);
          self.postMessage({ id: req.id, ok: true, buffer: buf }, { transfer: [buf] });
          return;
        }
        case "qoi-decode": {
          const dec = await decodeQoiAsyncDirect(new Uint8Array(req.data));
          const buf = toExactArrayBuffer(dec.data);
          self.postMessage(
            { id: req.id, ok: true, buffer: buf, width: dec.width, height: dec.height },
            { transfer: [buf] },
          );
          return;
        }
        case "resample": {
          const out = await resampleRgbaAsyncDirect(
            new Uint8ClampedArray(req.data),
            req.srcW,
            req.srcH,
            req.dstW,
            req.dstH,
            req.kernel,
            req.linearScaling,
          );
          const buf = toExactArrayBuffer(out);
          self.postMessage(
            { id: req.id, ok: true, buffer: buf, width: req.dstW, height: req.dstH },
            { transfer: [buf] },
          );
          return;
        }
        default: {
          self.postMessage({
            id: (req as { id?: number }).id,
            ok: false,
            error: `Unsupported codec worker op: ${String((req as { op?: unknown }).op)}`,
          });
          return;
        }
      }
    } catch (err) {
      self.postMessage({
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}
