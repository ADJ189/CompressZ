/**
 * argon2Worker.ts — Dedicated same-origin Web Worker for CZ26 Argon2id key derivation.
 *
 * Keeps memory-hard Argon2id derivation off the main UI thread so the tab stays
 * responsive and cancellation (`AbortSignal`) immediately terminates the worker.
 */
import { argon2idAsync } from "@noble/hashes/argon2.js";
import { EngineError } from "./engineError";
import { argon2idWasm } from "./wasm/cryptoWasm";
import type { VaultArgon2Params } from "./fileEncryption";

interface Argon2WorkerRequest {
  id: number;
  pwdBytes: ArrayBuffer;
  salt: ArrayBuffer;
  params: VaultArgon2Params;
}

interface Argon2WorkerResponse {
  id: number;
  type?: "started" | "result";
  ok?: boolean;
  key?: ArrayBuffer;
  error?: string;
}

if (
  typeof self !== "undefined" &&
  typeof (self as unknown as { document?: unknown }).document === "undefined"
) {
  self.onmessage = async (ev: MessageEvent<Argon2WorkerRequest>) => {
    if (ev.origin === "null") return;
    if (ev.origin !== "") {
      if (ev.origin !== self.location?.origin) return;
    }
    const { id, pwdBytes, salt, params } = ev.data;
    const pwdView = new Uint8Array(pwdBytes);
    const saltView = new Uint8Array(salt);
    self.postMessage({ id, type: "started" } satisfies Argon2WorkerResponse);
    try {
      let key = await argon2idWasm(pwdView, saltView, params.t, params.mKiB, params.p, 32);
      if (!key) {
        key = await argon2idAsync(pwdView, saltView, {
          t: params.t,
          m: params.mKiB,
          p: params.p,
          dkLen: 32,
          asyncTick: 10,
        });
      }
      const copy = new Uint8Array(key.byteLength);
      copy.set(key);
      key.fill(0);
      const res: Argon2WorkerResponse = { id, type: "result", ok: true, key: copy.buffer };
      self.postMessage(res, { transfer: [copy.buffer] });
    } catch (err) {
      const res: Argon2WorkerResponse = {
        id,
        type: "result",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      self.postMessage(res);
    } finally {
      pwdView.fill(0);
    }
  };
}

let _jobId = 0;

/**
 * Derive a 32-byte Argon2id master key in a dedicated Worker when `Worker` is
 * available, terminating the worker immediately if `signal` aborts.
 */
export async function deriveArgon2idOffThread(
  pwdBytes: Uint8Array,
  salt: Uint8Array,
  params: VaultArgon2Params,
  signal?: AbortSignal,
): Promise<Uint8Array | null> {
  if (typeof Worker === "undefined") {
    return null;
  }
  if (signal?.aborted) {
    throw new DOMException("Vault operation aborted", "AbortError");
  }

  const isBrowserUi = typeof document !== "undefined";
  const unavailableError = () =>
    isBrowserUi
      ? new EngineError(
          "Could not start the Argon2id encryption worker; please reload and try again.",
          "vault",
        )
      : new Error("ARGON2_WORKER_UNAVAILABLE");

  return await new Promise<Uint8Array>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL("./argon2Worker.ts", import.meta.url), {
        type: "module",
      });
    } catch {
      reject(unavailableError());
      return;
    }

    const id = ++_jobId;
    let settled = false;
    let derivationStarted = false;

    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
      try {
        worker.terminate();
      } catch {
        // ignore
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new DOMException("Vault operation aborted", "AbortError"));
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    worker.onmessage = (ev: MessageEvent<Argon2WorkerResponse>) => {
      if (settled || ev.data?.id !== id) return;
      if (ev.data.type === "started") {
        derivationStarted = true;
        return;
      }
      settled = true;
      cleanup();
      if (ev.data.ok && ev.data.key) {
        resolve(new Uint8Array(ev.data.key));
      } else {
        reject(new Error(ev.data.error || "Argon2id worker failed"));
      }
    };

    worker.onerror = (ev) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!derivationStarted) {
        reject(unavailableError());
      } else {
        reject(new Error(ev?.message || "Argon2id worker crashed"));
      }
    };

    const pwdCopy = new Uint8Array(pwdBytes);
    const saltCopy = new Uint8Array(salt);
    const req: Argon2WorkerRequest = {
      id,
      pwdBytes: pwdCopy.buffer,
      salt: saltCopy.buffer,
      params,
    };
    try {
      worker.postMessage(req, [pwdCopy.buffer, saltCopy.buffer]);
    } catch {
      if (!settled) {
        settled = true;
        cleanup();
        reject(unavailableError());
      }
    }
  });
}
