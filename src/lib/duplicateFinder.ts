import { dhash64Wasm } from "./wasm/imagingWasm.ts";

export interface DuplicateCandidate {
  id: string;
  name: string;
  bytes: number;
  width: number;
  height: number;
  sha256?: string;
  dhash64: bigint;
}

export interface DuplicateCluster {
  id: string;
  kind: "exact" | "near";
  keepId: string;
  maxDistance: number;
  items: DuplicateCandidate[];
}

/**
 * Computes a 64-bit difference hash (dHash) over a 9x8 downsampled grayscale grid.
 * Adjacent horizontal pixel gradients yield 64 brightness comparison bits invariant
 * to uniform scaling and moderate exposure/compression shifts.
 */
export function computeDHash64(
  src: Uint8ClampedArray,
  width: number,
  height: number,
): bigint {
  const gw = 9;
  const gh = 8;
  const grid = new Float64Array(gw * gh);

  for (let y = 0; y < gh; y++) {
    const sy = Math.min(height - 1, Math.floor(((y + 0.5) / gh) * height));
    for (let x = 0; x < gw; x++) {
      const sx = Math.min(width - 1, Math.floor(((x + 0.5) / gw) * width));
      const idx = (sy * width + sx) * 4;
      grid[y * gw + x] = 0.299 * src[idx] + 0.587 * src[idx + 1] + 0.114 * src[idx + 2];
    }
  }

  let hash = 0n;
  let bit = 0n;
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < 8; x++) {
      const left = grid[y * gw + x];
      const right = grid[y * gw + x + 1];
      if (left > right) {
        hash |= 1n << bit;
      }
      bit += 1n;
    }
  }
  return hash;
}

/** Async entry point computing perceptual 64-bit dHash via Rust WASM with TS fallback. */
export async function computeDHash64Async(
  src: Uint8ClampedArray,
  width: number,
  height: number,
): Promise<bigint> {
  const wasmHash = await dhash64Wasm(src, width, height);
  return wasmHash ?? computeDHash64(src, width, height);
}

export function hammingDistance64(a: bigint, b: bigint): number {
  let x = a ^ b;
  let count = 0;
  while (x !== 0n) {
    count += Number(x & 1n);
    x >>= 1n;
  }
  return count;
}

/**
 * Groups exact SHA-256 matches and perceptual near-duplicates within `maxHamming` (default 10 bits).
 * Selects the highest-resolution (tie-broken by largest byte size) image as `keepId`.
 */
export function clusterDuplicates(
  items: readonly DuplicateCandidate[],
  maxHamming = 10,
): DuplicateCluster[] {
  const visited = new Uint8Array(items.length);
  const clusters: DuplicateCluster[] = [];

  const pickBest = (group: DuplicateCandidate[]): string => {
    const sorted = [...group].sort((a, b) => {
      const pa = a.width * a.height;
      const pb = b.width * b.height;
      if (pb !== pa) return pb - pa;
      return b.bytes - a.bytes;
    });
    return sorted[0].id;
  };

  for (let i = 0; i < items.length; i++) {
    if (visited[i]) continue;
    const group: DuplicateCandidate[] = [items[i]];
    visited[i] = 1;
    let exactOnly = true;
    let maxDist = 0;

    for (let j = i + 1; j < items.length; j++) {
      if (visited[j]) continue;
      const sameSha = Boolean(items[i].sha256 && items[j].sha256 && items[i].sha256 === items[j].sha256);
      const dist = hammingDistance64(items[i].dhash64, items[j].dhash64);
      if (sameSha || dist <= maxHamming) {
        visited[j] = 1;
        group.push(items[j]);
        if (!sameSha) exactOnly = false;
        if (dist > maxDist) maxDist = dist;
      }
    }

    if (group.length > 1) {
      clusters.push({
        id: `cluster-${clusters.length + 1}`,
        kind: exactOnly ? "exact" : "near",
        keepId: pickBest(group),
        maxDistance: maxDist,
        items: group,
      });
    }
  }
  return clusters;
}
