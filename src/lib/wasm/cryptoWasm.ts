/**
 * cryptoWasm.ts — Self-hosted Rust/WASM (`public/wasm/compressz_crypto[_simd].wasm`)
 * RFC 9106 Argon2id accelerator for CompressZ Vault (`CZ26`).
 */
import { supportsWasmSimd } from "../browserProfile";

export interface CompresszCryptoExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  cz_alloc: (len: number) => number;
  cz_free: (ptr: number, len: number) => void;
  cz_argon2id_derive: (
    pwdPtr: number,
    pwdLen: number,
    saltPtr: number,
    saltLen: number,
    tCost: number,
    mKiB: number,
    pCost: number,
    outPtr: number,
    outLen: number,
  ) => number;
}

const CRYPTO_WASM_URL = "/wasm/compressz_crypto.wasm";
const CRYPTO_WASM_SIMD_URL = "/wasm/compressz_crypto_simd.wasm";

let _exportsPromise: Promise<CompresszCryptoExports | null> | null = null;
let _exportsSync: CompresszCryptoExports | null = null;

export async function initCryptoWasmFromBytes(
  bytes: BufferSource,
): Promise<CompresszCryptoExports | null> {
  if (typeof WebAssembly === "undefined") return null;
  try {
    const mod = await WebAssembly.instantiate(bytes, {});
    const exp = mod.instance.exports as CompresszCryptoExports;
    if (typeof exp.cz_alloc === "function" && exp.memory instanceof WebAssembly.Memory) {
      _exportsSync = exp;
      _exportsPromise = Promise.resolve(exp);
      return exp;
    }
  } catch {
    /* ignore */
  }
  return null;
}

export async function getCryptoWasm(): Promise<CompresszCryptoExports | null> {
  if (_exportsSync) return _exportsSync;
  if (_exportsPromise) return _exportsPromise;
  if (typeof WebAssembly === "undefined" || typeof fetch !== "function") {
    return null;
  }

  _exportsPromise = (async () => {
    const url = supportsWasmSimd() ? CRYPTO_WASM_SIMD_URL : CRYPTO_WASM_URL;
    try {
      const resp = await fetch(url);
      if (resp.ok) {
        return await initCryptoWasmFromBytes(await resp.arrayBuffer());
      }
    } catch {
      /* fallback */
    }
    if (url !== CRYPTO_WASM_URL) {
      try {
        const resp = await fetch(CRYPTO_WASM_URL);
        if (resp.ok) {
          return await initCryptoWasmFromBytes(await resp.arrayBuffer());
        }
      } catch {
        /* ignore */
      }
    }
    return null;
  })();
  return _exportsPromise;
}

export async function argon2idWasm(
  password: Uint8Array,
  salt: Uint8Array,
  t: number,
  mKiB: number,
  p: number,
  dkLen = 32,
): Promise<Uint8Array | null> {
  const exp = await getCryptoWasm();
  if (!exp || salt.length === 0 || dkLen <= 0) return null;

  let pwdPtr = 0;
  let saltPtr = 0;
  let outPtr = 0;
  try {
    if (password.length > 0) {
      pwdPtr = exp.cz_alloc(password.length);
      if (!pwdPtr) return null;
      new Uint8Array(exp.memory.buffer, pwdPtr, password.length).set(password);
    }
    saltPtr = exp.cz_alloc(salt.length);
    outPtr = exp.cz_alloc(dkLen);
    if (!saltPtr || !outPtr) return null;
    new Uint8Array(exp.memory.buffer, saltPtr, salt.length).set(salt);

    const rc = exp.cz_argon2id_derive(
      pwdPtr,
      password.length,
      saltPtr,
      salt.length,
      t,
      mKiB,
      p,
      outPtr,
      dkLen,
    );
    if (rc !== 0) return null;
    const out = new Uint8Array(dkLen);
    out.set(new Uint8Array(exp.memory.buffer, outPtr, dkLen));
    return out;
  } catch {
    return null;
  } finally {
    if (pwdPtr) {
      new Uint8Array(exp.memory.buffer, pwdPtr, password.length).fill(0);
      exp.cz_free(pwdPtr, password.length);
    }
    if (saltPtr) exp.cz_free(saltPtr, salt.length);
    if (outPtr) {
      new Uint8Array(exp.memory.buffer, outPtr, dkLen).fill(0);
      exp.cz_free(outPtr, dkLen);
    }
  }
}
