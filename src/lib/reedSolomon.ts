/**
 * reedSolomon.ts — Cleanroom systematic Reed-Solomon erasure coding over GF(2^8) and GF(2^16).
 *
 * - GF(2^8) (polynomial 0x11D): Cauchy encoding matrix for CZ26 Vault embedded FEC.
 *   Every square submatrix of a Cauchy matrix is invertible, guaranteeing recovery of
 *   any `parityCount` missing shards for `dataCount + parityCount <= 255`.
 * - GF(2^16) (polynomial 0x1100B): PAR2-compatible Galois field arithmetic, valid base
 *   generator, and Vandermonde erasure solver.
 */

import { gf16MulAddWasmSync, gf8MulAddWasmSync } from "./wasm/coreWasm";

// ── GF(2^8) with primitive polynomial 0x11D (x^8 + x^4 + x^3 + x^2 + 1) ────

const GF8_EXP = new Uint8Array(512);
const GF8_LOG = new Uint8Array(256);

(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF8_EXP[i] = x;
    GF8_EXP[i + 255] = x;
    GF8_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
})();

export function gf8Mul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF8_EXP[GF8_LOG[a] + GF8_LOG[b]];
}

export function gf8Inv(a: number): number {
  if (a === 0) throw new Error("Division by zero in GF(2^8).");
  return GF8_EXP[255 - GF8_LOG[a]];
}

function gf8MulAddSlice(dst: Uint8Array, src: Uint8Array, factor: number): void {
  if (factor === 0) return;
  if (gf8MulAddWasmSync(dst, src, factor)) return;
  if (factor === 1) {
    for (let i = 0; i < dst.length; i++) dst[i] ^= src[i];
    return;
  }
  const logF = GF8_LOG[factor];
  for (let i = 0; i < dst.length; i++) {
    const v = src[i];
    if (v !== 0) {
      dst[i] ^= GF8_EXP[GF8_LOG[v] + logF];
    }
  }
}

function cauchyCoeff(parityRow: number, dataCol: number, parityCount: number): number {
  // x_i = parityRow (0..parityCount-1), y_j = parityCount + dataCol (distinct in 0..254)
  return gf8Inv(parityRow ^ (parityCount + dataCol));
}

function invertMatrixGf8(matrix: Uint8Array[], size: number): Uint8Array[] {
  const aug: Uint8Array[] = [];
  for (let r = 0; r < size; r++) {
    const row = new Uint8Array(size * 2);
    row.set(matrix[r], 0);
    row[size + r] = 1;
    aug.push(row);
  }

  for (let col = 0; col < size; col++) {
    let pivot = -1;
    for (let r = col; r < size; r++) {
      if (aug[r][col] !== 0) {
        pivot = r;
        break;
      }
    }
    if (pivot === -1) {
      throw new Error("Singular Reed-Solomon recovery matrix in GF(2^8).");
    }
    if (pivot !== col) {
      const tmp = aug[col];
      aug[col] = aug[pivot];
      aug[pivot] = tmp;
    }

    const invPivot = gf8Inv(aug[col][col]);
    if (invPivot !== 1) {
      for (let c = col; c < size * 2; c++) {
        aug[col][c] = gf8Mul(aug[col][c], invPivot);
      }
    }

    for (let r = 0; r < size; r++) {
      if (r === col) continue;
      const factor = aug[r][col];
      if (factor === 0) continue;
      for (let c = col; c < size * 2; c++) {
        aug[r][c] ^= gf8Mul(aug[col][c], factor);
      }
    }
  }

  return aug.map((row) => row.slice(size));
}

/**
 * Encode `dataShards` into `parityCount` systematic GF(2^8) Reed-Solomon parity shards.
 */
export function rsEncodeGf8(
  dataShards: readonly Uint8Array[],
  parityCount: number,
): Uint8Array[] {
  const dataCount = dataShards.length;
  if (dataCount < 1 || parityCount < 1 || dataCount + parityCount > 255) {
    throw new Error(
      `Invalid GF(2^8) shard configuration: data=${dataCount}, parity=${parityCount}.`,
    );
  }
  const shardLen = dataShards[0].length;
  for (let i = 1; i < dataCount; i++) {
    if (dataShards[i].length !== shardLen) {
      throw new Error("All GF(2^8) data shards must have equal length.");
    }
  }

  const parityShards: Uint8Array[] = [];
  for (let p = 0; p < parityCount; p++) {
    const out = new Uint8Array(shardLen);
    for (let d = 0; d < dataCount; d++) {
      gf8MulAddSlice(out, dataShards[d], cauchyCoeff(p, d, parityCount));
    }
    parityShards.push(out);
  }
  return parityShards;
}

/**
 * Reconstruct the `dataCount` original data shards from `allShards` (data + parity)
 * using `presentFlags` indicating which shards are intact.
 */
export function rsDecodeGf8(
  allShards: readonly Uint8Array[],
  presentFlags: readonly boolean[],
  dataCount: number,
): Uint8Array[] {
  const totalCount = allShards.length;
  const parityCount = totalCount - dataCount;
  if (
    dataCount < 1 ||
    parityCount < 0 ||
    totalCount > 255 ||
    presentFlags.length !== totalCount
  ) {
    throw new Error("Invalid GF(2^8) decode shard layout.");
  }

  const shardLen = allShards[0].length;
  const missingDataCols: number[] = [];
  const presentDataCols: number[] = [];
  for (let d = 0; d < dataCount; d++) {
    if (allShards[d].length !== shardLen) {
      throw new Error("All shards must share the same byte length.");
    }
    if (presentFlags[d]) presentDataCols.push(d);
    else missingDataCols.push(d);
  }

  const out: Uint8Array[] = new Array(dataCount);
  for (const d of presentDataCols) {
    out[d] = new Uint8Array(allShards[d]);
  }
  if (missingDataCols.length === 0) {
    return out;
  }

  const availableParityRows: number[] = [];
  for (let p = 0; p < parityCount; p++) {
    if (allShards[dataCount + p].length !== shardLen) {
      throw new Error("All parity shards must share the same byte length.");
    }
    if (presentFlags[dataCount + p]) {
      availableParityRows.push(p);
    }
  }

  const missingCount = missingDataCols.length;
  if (availableParityRows.length < missingCount) {
    throw new Error(
      `Insufficient shards to reconstruct data: need ${missingCount} parity shards, only ${availableParityRows.length} intact.`,
    );
  }

  const selectedParityRows = availableParityRows.slice(0, missingCount);
  const syndromes: Uint8Array[] = [];
  const subMatrix: Uint8Array[] = [];

  for (let r = 0; r < missingCount; r++) {
    const pRow = selectedParityRows[r];
    const syn = new Uint8Array(allShards[dataCount + pRow]);
    for (const dCol of presentDataCols) {
      gf8MulAddSlice(syn, allShards[dCol], cauchyCoeff(pRow, dCol, parityCount));
    }
    syndromes.push(syn);

    const mRow = new Uint8Array(missingCount);
    for (let c = 0; c < missingCount; c++) {
      mRow[c] = cauchyCoeff(pRow, missingDataCols[c], parityCount);
    }
    subMatrix.push(mRow);
  }

  const inv = invertMatrixGf8(subMatrix, missingCount);
  for (let c = 0; c < missingCount; c++) {
    const recovered = new Uint8Array(shardLen);
    for (let r = 0; r < missingCount; r++) {
      gf8MulAddSlice(recovered, syndromes[r], inv[c][r]);
    }
    out[missingDataCols[c]] = recovered;
  }

  return out;
}

// ── GF(2^16) with PAR2 primitive polynomial 0x1100B ─────────────────────────

const GF16_ORDER = 65535;
const GF16_EXP = new Uint16Array(65536);
const GF16_LOG = new Uint16Array(65536);

(() => {
  let x = 1;
  for (let i = 0; i < GF16_ORDER; i++) {
    GF16_EXP[i] = x;
    GF16_LOG[x] = i;
    x <<= 1;
    if (x & 0x10000) {
      x ^= 0x1100b;
    }
  }
  GF16_EXP[GF16_ORDER] = 1;
})();

export function gf16Mul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  const idx = GF16_LOG[a] + GF16_LOG[b];
  return GF16_EXP[idx >= GF16_ORDER ? idx - GF16_ORDER : idx];
}

export function gf16Inv(a: number): number {
  if (a === 0) throw new Error("Division by zero in GF(2^16).");
  const idx = GF16_ORDER - GF16_LOG[a];
  return GF16_EXP[idx === GF16_ORDER ? 0 : idx];
}

export function gf16Pow(base: number, exponent: number): number {
  if (exponent === 0) return 1;
  if (base === 0) return 0;
  const expMod = ((exponent % GF16_ORDER) + GF16_ORDER) % GF16_ORDER;
  const logResult = (GF16_LOG[base] * expMod) % GF16_ORDER;
  return GF16_EXP[logResult];
}

/**
 * Generate `count` PAR2-compliant GF(2^16) slice base constants (2^n where gcd(n, 65535) == 1).
 */
export function generatePar2Bases(count: number): Uint16Array {
  if (count < 0 || count > 32768) {
    throw new Error(`PAR2 supports at most 32,768 input slices (requested ${count}).`);
  }
  const bases = new Uint16Array(count);
  let idx = 0;
  let n = 1;
  while (idx < count) {
    if (n >= GF16_ORDER) {
      throw new Error("Exhausted valid PAR2 GF(2^16) base exponents.");
    }
    if (n % 3 !== 0 && n % 5 !== 0 && n % 17 !== 0 && n % 257 !== 0) {
      bases[idx++] = GF16_EXP[n];
    }
    n++;
  }
  return bases;
}

/**
 * Accumulate `dst ^= src * factor` over 16-bit little-endian words in GF(2^16).
 */
export function gf16MulAddSlice(
  dst: Uint8Array,
  src: Uint8Array,
  factor: number,
): void {
  if (factor === 0) return;
  if (gf16MulAddWasmSync(dst, src, factor)) return;
  const len = dst.length;
  if (factor === 1) {
    for (let i = 0; i < len; i++) dst[i] ^= src[i];
    return;
  }
  const logF = GF16_LOG[factor];
  for (let i = 0; i < len; i += 2) {
    const w = src[i] | (src[i + 1] << 8);
    if (w !== 0) {
      const idx = GF16_LOG[w] + logF;
      const prod = GF16_EXP[idx >= GF16_ORDER ? idx - GF16_ORDER : idx];
      dst[i] ^= prod & 0xff;
      dst[i + 1] ^= (prod >>> 8) & 0xff;
    }
  }
}

function invertMatrixGf16(matrix: Uint16Array[], size: number): Uint16Array[] | null {
  const aug: Uint16Array[] = [];
  for (let r = 0; r < size; r++) {
    const row = new Uint16Array(size * 2);
    row.set(matrix[r], 0);
    row[size + r] = 1;
    aug.push(row);
  }

  for (let col = 0; col < size; col++) {
    let pivot = -1;
    for (let r = col; r < size; r++) {
      if (aug[r][col] !== 0) {
        pivot = r;
        break;
      }
    }
    if (pivot === -1) return null;
    if (pivot !== col) {
      const tmp = aug[col];
      aug[col] = aug[pivot];
      aug[pivot] = tmp;
    }

    const invPivot = gf16Inv(aug[col][col]);
    if (invPivot !== 1) {
      for (let c = col; c < size * 2; c++) {
        aug[col][c] = gf16Mul(aug[col][c], invPivot);
      }
    }

    for (let r = 0; r < size; r++) {
      if (r === col) continue;
      const factor = aug[r][col];
      if (factor === 0) continue;
      for (let c = col; c < size * 2; c++) {
        aug[r][c] ^= gf16Mul(aug[col][c], factor);
      }
    }
  }

  return aug.map((row) => row.slice(size));
}

/**
 * Incrementally selects `missingCols.length` linearly independent recovery row
 * indices from `recoveryExponents` over GF(2^16), or returns `null` if the
 * available rows do not span full rank.
 */
export function selectIndependentPar2Rows(
  bases: ArrayLike<number>,
  missingCols: readonly number[],
  recoveryExponents: readonly number[],
): number[] | null {
  const missingCount = missingCols.length;
  if (missingCount === 0) return [];
  if (recoveryExponents.length < missingCount) return null;

  const pivotRows: (Uint16Array | null)[] = new Array(missingCount).fill(null);
  const chosenIndices: number[] = [];

  for (let recIdx = 0; recIdx < recoveryExponents.length; recIdx++) {
    const exp = recoveryExponents[recIdx];
    const row = new Uint16Array(missingCount);
    for (let c = 0; c < missingCount; c++) {
      row[c] = gf16Pow(bases[missingCols[c]], exp);
    }

    let pivotCol = -1;
    for (let c = 0; c < missingCount; c++) {
      const val = row[c];
      if (val === 0) continue;
      const existing = pivotRows[c];
      if (existing !== null) {
        for (let k = c; k < missingCount; k++) {
          row[k] ^= gf16Mul(existing[k], val);
        }
      } else {
        pivotCol = c;
        break;
      }
    }

    if (pivotCol !== -1) {
      const inv = gf16Inv(row[pivotCol]);
      if (inv !== 1) {
        for (let k = pivotCol; k < missingCount; k++) {
          row[k] = gf16Mul(row[k], inv);
        }
      }
      pivotRows[pivotCol] = row;
      chosenIndices.push(recIdx);
      if (chosenIndices.length === missingCount) {
        return chosenIndices;
      }
    }
  }

  return null;
}

/**
 * Reconstruct missing PAR2 data slices in GF(2^16) using available recovery slices.
 */
export function rsRecoverGf16(
  dataSlices: readonly Uint8Array[],
  present: readonly boolean[],
  bases: ArrayLike<number>,
  recoverySlices: readonly Uint8Array[],
  recoveryExponents: readonly number[],
): Uint8Array[] {
  const dataCount = dataSlices.length;
  if (present.length !== dataCount || bases.length < dataCount) {
    throw new Error("Invalid PAR2 data slice layout.");
  }
  if (recoverySlices.length !== recoveryExponents.length) {
    throw new Error("Mismatched recovery slice and exponent arrays.");
  }

  const sliceLen = dataSlices[0]?.length ?? 0;
  if (sliceLen % 2 !== 0) {
    throw new Error("PAR2 slices must have an even byte length.");
  }

  const missingCols: number[] = [];
  const presentCols: number[] = [];
  for (let i = 0; i < dataCount; i++) {
    if (present[i]) presentCols.push(i);
    else missingCols.push(i);
  }

  const out: Uint8Array[] = dataSlices.map((s) => new Uint8Array(s));
  const missingCount = missingCols.length;
  if (missingCount === 0) return out;
  if (recoverySlices.length < missingCount) {
    throw new Error(
      `Insufficient recovery slices: need ${missingCount}, have ${recoverySlices.length}.`,
    );
  }

  const chosenIndices = selectIndependentPar2Rows(bases, missingCols, recoveryExponents);
  if (!chosenIndices) {
    throw new Error("PAR2 recovery matrix is singular for the available recovery slices.");
  }

  const mat: Uint16Array[] = [];
  for (let r = 0; r < missingCount; r++) {
    const exp = recoveryExponents[chosenIndices[r]];
    const row = new Uint16Array(missingCount);
    for (let c = 0; c < missingCount; c++) {
      row[c] = gf16Pow(bases[missingCols[c]], exp);
    }
    mat.push(row);
  }
  const invMatrix = invertMatrixGf16(mat, missingCount);
  if (!invMatrix) {
    throw new Error("PAR2 recovery matrix is singular for the available recovery slices.");
  }

  const syndromes: Uint8Array[] = [];
  for (let r = 0; r < missingCount; r++) {
    const recIdx = chosenIndices[r];
    const exp = recoveryExponents[recIdx];
    const syn = new Uint8Array(recoverySlices[recIdx]);
    for (const col of presentCols) {
      gf16MulAddSlice(syn, dataSlices[col], gf16Pow(bases[col], exp));
    }
    syndromes.push(syn);
  }

  for (let c = 0; c < missingCount; c++) {
    const recovered = new Uint8Array(sliceLen);
    for (let r = 0; r < missingCount; r++) {
      gf16MulAddSlice(recovered, syndromes[r], invMatrix[c][r]);
    }
    out[missingCols[c]] = recovered;
  }

  return out;
}
