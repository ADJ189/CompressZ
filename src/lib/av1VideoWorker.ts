/**
 * av1VideoWorker.ts — Isolated module worker running pure-Rust `rav1e` AV1 video encoding.
 *
 * Keeps CPU-intensive single-threaded WASM AV1 frame encoding off the main thread
 * and streams low-overhead OBU packets back to the caller for Mediabunny MP4/WebM muxing.
 */
import { createRav1eEncoderSession, type Av1EncoderHandle } from "./wasm/av1Wasm";

interface InitReq {
  id: number;
  op: "init";
  width: number;
  height: number;
  fpsNum: number;
  fpsDen?: number;
  quantizer?: number;
  speed?: number;
  keyint?: number;
}

interface PushReq {
  id: number;
  op: "push";
  rgba: ArrayBuffer;
}

interface FlushReq {
  id: number;
  op: "flush";
}

interface DisposeReq {
  id: number;
  op: "dispose";
}

type WorkerReq = InitReq | PushReq | FlushReq | DisposeReq;

let _session: Av1EncoderHandle | null = null;

function drainPackets(): Array<{ isKey: boolean; frameNo: number; data: ArrayBuffer }> {
  const packets: Array<{ isKey: boolean; frameNo: number; data: ArrayBuffer }> = [];
  if (!_session) return packets;
  while (true) {
    const pkt = _session.receivePacket();
    if (pkt === null) {
      throw new Error("rav1e receive_packet failed");
    }
    if (pkt === "need-more" || pkt === "eof") break;
    const copy = new Uint8Array(pkt.data.byteLength);
    copy.set(pkt.data);
    packets.push({ isKey: pkt.isKey, frameNo: pkt.frameNo, data: copy.buffer });
  }
  return packets;
}

if (
  typeof self !== "undefined" &&
  typeof (self as unknown as { document?: unknown }).document === "undefined"
) {
  self.onmessage = async (event: MessageEvent<WorkerReq>) => {
    if (event.origin === "null") return;
    if (event.origin !== "" && event.origin !== self.location?.origin) return;
    const msg = event.data;
    try {
      if (msg.op === "init") {
        _session?.dispose();
        _session = await createRav1eEncoderSession({
          width: msg.width,
          height: msg.height,
          fpsNum: msg.fpsNum,
          fpsDen: msg.fpsDen,
          quantizer: msg.quantizer,
          speed: msg.speed,
          keyint: msg.keyint,
        });
        if (!_session) {
          self.postMessage({ id: msg.id, ok: false, error: "compressz_av1.wasm unavailable" });
          return;
        }
        const seqCopy = new Uint8Array(_session.seqHeader.byteLength);
        seqCopy.set(_session.seqHeader);
        self.postMessage(
          { id: msg.id, ok: true, seqHeader: seqCopy.buffer },
          { transfer: [seqCopy.buffer] } as StructuredSerializeOptions,
        );
      } else if (msg.op === "push") {
        if (!_session) {
          self.postMessage({ id: msg.id, ok: false, error: "AV1 session not initialized" });
          return;
        }
        const pixels = new Uint8ClampedArray(msg.rgba);
        const rc = _session.pushRgba(pixels);
        const packets = drainPackets();
        if (rc === 1) {
          const retryRc = _session.pushRgba(pixels);
          if (retryRc !== 0) {
            self.postMessage({ id: msg.id, ok: false, error: `rav1e push retry failed (${retryRc})` });
            return;
          }
          packets.push(...drainPackets());
        } else if (rc < 0) {
          self.postMessage({ id: msg.id, ok: false, error: `rav1e push failed (${rc})` });
          return;
        }
        const transfer = packets.map((p) => p.data);
        self.postMessage(
          { id: msg.id, ok: true, packets },
          { transfer } as StructuredSerializeOptions,
        );
      } else if (msg.op === "flush") {
        if (!_session) {
          self.postMessage({ id: msg.id, ok: true, packets: [] });
          return;
        }
        _session.flush();
        const packets = drainPackets();
        const transfer = packets.map((p) => p.data);
        self.postMessage(
          { id: msg.id, ok: true, packets },
          { transfer } as StructuredSerializeOptions,
        );
      } else if (msg.op === "dispose") {
        _session?.dispose();
        _session = null;
        self.postMessage({ id: msg.id, ok: true });
      }
    } catch (err) {
      self.postMessage({
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}
