/**
 * tiffApngCodec.ts — Lazy-loaded TIFF (UTIF.js) and Quantized/Animated PNG (UPNG.js) codecs.
 */

export const UTIF_CDN_URL = "https://esm.sh/utif@3.1.0";
export const UPNG_CDN_URL = "https://esm.sh/upng-js@2.1.0";

interface UtifModule {
  decode: (buffer: ArrayBuffer) => Array<{ width: number; height: number; data?: Uint8Array }>;
  decodeImage: (buffer: ArrayBuffer, ifd: Record<string, unknown>) => void;
  toRGBA8: (ifd: Record<string, unknown>) => Uint8Array;
  encodeImage: (rgba: Uint8Array, w: number, h: number) => ArrayBuffer;
}

interface UpngModule {
  decode: (buffer: ArrayBuffer) => { width: number; height: number };
  toRGBA8: (img: unknown) => ArrayBuffer[];
  encode: (
    imgs: ArrayBuffer[],
    w: number,
    h: number,
    cnum: number,
    delays?: number[],
  ) => ArrayBuffer;
}

let _utifPromise: Promise<UtifModule> | null = null;
let _utifRetry = 0;

let _upngPromise: Promise<UpngModule> | null = null;
let _upngRetry = 0;

async function getUtif(): Promise<UtifModule> {
  if (!_utifPromise) {
    const url = _utifRetry === 0 ? UTIF_CDN_URL : `${UTIF_CDN_URL}?retry=${_utifRetry}`;
    _utifPromise = import(/* @vite-ignore */ url)
      .then((m: Record<string, unknown>) => (m.default ?? m) as UtifModule)
      .catch((err) => {
        _utifPromise = null;
        _utifRetry += 1;
        throw err;
      });
  }
  return _utifPromise;
}

async function getUpng(): Promise<UpngModule> {
  if (!_upngPromise) {
    const url = _upngRetry === 0 ? UPNG_CDN_URL : `${UPNG_CDN_URL}?retry=${_upngRetry}`;
    _upngPromise = import(/* @vite-ignore */ url)
      .then((m: Record<string, unknown>) => (m.default ?? m) as UpngModule)
      .catch((err) => {
        _upngPromise = null;
        _upngRetry += 1;
        throw err;
      });
  }
  return _upngPromise;
}

export async function encodeTiffBytes(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): Promise<Uint8Array> {
  const utif = await getUtif();
  const buf = utif.encodeImage(
    rgba instanceof Uint8Array ? rgba : new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength),
    width,
    height,
  );
  return new Uint8Array(buf);
}

export async function decodeTiffBytes(
  bytes: Uint8Array,
): Promise<{ data: Uint8ClampedArray; width: number; height: number }> {
  const utif = await getUtif();
  const buf = bytes.slice().buffer;
  const ifds = utif.decode(buf);
  if (!ifds.length) throw new Error("No IFD frames found in TIFF file");
  utif.decodeImage(buf, ifds[0] as unknown as Record<string, unknown>);
  const rgba = utif.toRGBA8(ifds[0] as unknown as Record<string, unknown>);
  return {
    data: new Uint8ClampedArray(rgba),
    width: ifds[0].width,
    height: ifds[0].height,
  };
}

/** Lossy palette-quantized PNG encoding (ImageQuant-style) via UPNG.js. */
export async function encodeQuantizedPng(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  qualityUnit: number,
): Promise<Uint8Array> {
  const upng = await getUpng();
  const cnum = qualityUnit >= 0.98 ? 0 : Math.max(16, Math.min(256, Math.round(qualityUnit * 256)));
  const frameBuf = rgba.slice().buffer;
  const out = upng.encode([frameBuf], width, height, cnum);
  return new Uint8Array(out);
}

/** Split a PNG/APNG buffer into RGBA frames. */
export async function splitApngFrames(
  bytes: Uint8Array,
): Promise<{ width: number; height: number; frames: Uint8ClampedArray[] }> {
  const upng = await getUpng();
  const decoded = upng.decode(bytes.slice().buffer);
  const rgbaFrames = upng.toRGBA8(decoded);
  return {
    width: decoded.width,
    height: decoded.height,
    frames: rgbaFrames.map((buf) => new Uint8ClampedArray(buf)),
  };
}

/** Encode multiple RGBA frames into an APNG binary. */
export async function encodeApngFrames(
  frames: Array<Uint8ClampedArray | Uint8Array>,
  width: number,
  height: number,
  delaysMs: number[],
  colors = 256,
): Promise<Uint8Array> {
  const upng = await getUpng();
  const bufs = frames.map((f) => f.slice().buffer);
  const out = upng.encode(bufs, width, height, colors, delaysMs);
  return new Uint8Array(out);
}
