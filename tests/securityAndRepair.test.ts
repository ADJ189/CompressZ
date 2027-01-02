/**
 * securityAndRepair.test.ts — Unit tests for PDF encryption and recovery engines.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isQpdfLoaded,
  getQpdf,
  resetQpdfForTesting,
  setQpdfInstance,
  runQpdfCommand,
} from "../src/lib/qpdfWasm.ts";
import {
  buildQpdfEncryptionArgs,
  protectPdf,
  type ProtectPdfOptions,
} from "../src/lib/pdfTools/securityPdf.ts";
import { setPdfLibForTesting, resetPdfLibForTesting } from "../src/lib/pdfLibs.ts";
import { applyPdfCrop } from "../src/lib/pdfTools/cropPdf.ts";
import { inspectPdfForm, fillPdfForm } from "../src/lib/pdfTools/formPdf.ts";
import { readPdfMetadata, updatePdfMetadata } from "../src/lib/pdfTools/metadataPdf.ts";
import { createNupPdf } from "../src/lib/pdfTools/nupPdf.ts";
import { reorganizePdf } from "../src/lib/pdfTools/organizePdf.ts";
import { applyPdfPageNumbers } from "../src/lib/pdfTools/pageNumbersPdf.ts";
import { applyTrueRedaction } from "../src/lib/pdfTools/redactPdf.ts";
import { splitPdf } from "../src/lib/pdfTools/splitPdf.ts";
import { applyPdfWatermark } from "../src/lib/pdfTools/watermarkPdf.ts";
import {
  salvagePdfObjects,
  buildSyntheticXrefTrailer,
  repairCorruptPdf,
  inspectAndRepairMp4Moov,
} from "../src/lib/pdfTools/repairPdf.ts";
import {
  encryptFileAesGcm,
  decryptFileAesGcm,
  encryptStreamAesGcm,
  decryptStreamAesGcm,
  encryptVaultV2,
  decryptVault,
  isCz25StreamHeader,
  isCz26Header,
  MAX_AUTO_LEGACY_COLLISION_BYTES,
  DEFAULT_ARGON2_WORK_BUDGET,
  KdfBudgetExceededError,
  setArgon2idForTesting,
  type VaultDecryptMetadata,
} from "../src/lib/fileEncryption.ts";

test("securityPdf: buildQpdfEncryptionArgs compiles AES-256 arguments and permission flags", () => {
  const options: ProtectPdfOptions = {
    userPassword: "user123",
    ownerPassword: "adminSecret",
    standard: "aes-256-r6",
    allowPrinting: false,
    allowCopying: false,
    allowModifying: false,
  };

  const args = buildQpdfEncryptionArgs(options, "in.pdf", "out.pdf");

  assert.deepStrictEqual(args.includes("--encrypt"), true);
  assert.deepStrictEqual(args.includes("user123"), true);
  assert.deepStrictEqual(args.includes("adminSecret"), true);
  assert.deepStrictEqual(args.includes("256"), true);
  assert.deepStrictEqual(args.includes("--print=none"), true);
  assert.deepStrictEqual(args.includes("--extract=n"), true);
  assert.deepStrictEqual(args.includes("--modify=none"), true);
  assert.deepStrictEqual(args.slice(-2), ["in.pdf", "out.pdf"]);
});

test("securityPdf: buildQpdfEncryptionArgs unconditionally enforces PDF 2.0 AES-256 (R=6) without legacy flags", () => {
  const legacyAttempt = {
    userPassword: "user123",
    standard: "aes-128",
    keyLength: 128,
  } as unknown as ProtectPdfOptions;

  const argsFromLegacy = buildQpdfEncryptionArgs(legacyAttempt, "in.pdf", "out.pdf");
  assert.deepStrictEqual(argsFromLegacy.includes("--encrypt"), true);
  assert.deepStrictEqual(argsFromLegacy.includes("256"), true);
  assert.deepStrictEqual(argsFromLegacy.includes("128"), false);
  assert.deepStrictEqual(argsFromLegacy.includes("--use-aes=y"), false);
  assert.deepStrictEqual(argsFromLegacy.includes("--force-R5"), false);

  const r5Attempt = {
    userPassword: "secretUserPass",
    standard: "aes-256-r5",
  } as unknown as ProtectPdfOptions;

  const argsFromR5 = buildQpdfEncryptionArgs(r5Attempt, "in.pdf", "out.pdf");
  assert.deepStrictEqual(argsFromR5.includes("256"), true);
  assert.deepStrictEqual(argsFromR5.includes("--force-R5"), false);

  // Owner password must NOT match user password when user only supplies userPassword
  const userIdx = argsFromR5.indexOf("secretUserPass");
  const ownerPass = argsFromR5[userIdx + 1];
  assert.deepStrictEqual(ownerPass !== "secretUserPass", true);
  assert.deepStrictEqual(ownerPass.length > 8, true);
});

test("fileEncryption: encryptFileAesGcm and decryptFileAesGcm round-trip correctly", async () => {
  const enc = new TextEncoder();
  const plainText = "CompressZ confidential payload with UTF-8 characters: 🔐 12345";
  const bytes = enc.encode(plainText);
  const password = "MasterStrongPassword2026!";

  const encrypted = await encryptFileAesGcm(bytes, password);
  assert.deepStrictEqual(encrypted.length > bytes.length, true);
  assert.deepStrictEqual(new TextDecoder().decode(encrypted.subarray(0, 4)), "CZ25");

  const decrypted = await decryptFileAesGcm(encrypted, password);
  assert.deepStrictEqual(new TextDecoder().decode(decrypted), plainText);
});

test("fileEncryption: encryptStreamAesGcm and decryptStreamAesGcm round-trip multi-chunk CZ25S and reject tampering", async () => {
  const payloadText = "Chunked AES-256-GCM streaming vault payload! ".repeat(8);
  const inputBlob = new Blob([payloadText]);
  const password = "StreamVaultPassword#2026";

  const encryptedBlob = await encryptStreamAesGcm(inputBlob, password, { chunkSize: 32 });
  const encryptedBytes = new Uint8Array(await encryptedBlob.arrayBuffer());
  assert.deepStrictEqual(new TextDecoder().decode(encryptedBytes.subarray(0, 5)), "CZ25S");

  const decryptedBlob = await decryptStreamAesGcm(encryptedBlob, password);
  assert.deepStrictEqual(await decryptedBlob.text(), payloadText);

  // Truncated stream (missing final chunk) must reject cleanly
  const truncatedBlob = new Blob([encryptedBytes.subarray(0, encryptedBytes.length - 12)]);
  let truncErr = "";
  try {
    await decryptStreamAesGcm(truncatedBlob, password);
  } catch (err) {
    truncErr = String((err as Error).message);
  }
  assert.deepStrictEqual(/failed|truncated|corrupted/i.test(truncErr), true);

  // Flipping a ciphertext byte without changing frame lengths must fail authentication
  const tamperedBytes = new Uint8Array(encryptedBytes);
  tamperedBytes[36 + 9] ^= 0xff;
  let authErr = "";
  try {
    await decryptStreamAesGcm(new Blob([tamperedBytes]), password);
  } catch (err) {
    authErr = String((err as Error).message);
  }
  assert.deepStrictEqual(/failed|incorrect|corrupted/i.test(authErr), true);
});

test("fileEncryption: CZ26 Argon2id round-trips AES-256-GCM and XChaCha20-Poly1305 with encrypted filename metadata", async () => {
  const fastArgon = { t: 1, mKiB: 1024, p: 1 };
  const payload = "Future-proof CZ26 Argon2id + HKDF-SHA512 vault payload! 🔐 ".repeat(6);
  const input = new Blob([payload], { type: "text/plain" });
  const password = "Correct-Horse-Battery-Staple-2026!";

  for (const cipher of ["aes-256-gcm", "xchacha20-poly1305"] as const) {
    const encrypted = await encryptVaultV2(input, password, {
      cipher,
      chunkSize: 64,
      originalName: "top-secret-report.txt",
      originalMime: "text/plain",
      anonymizeFilename: true,
      argon2Params: fastArgon,
    });
    const encBytes = new Uint8Array(await encrypted.arrayBuffer());
    assert.deepStrictEqual(isCz26Header(encBytes), true);

    let meta: VaultDecryptMetadata | undefined;
    const decrypted = await decryptVault(encrypted, password, {
      onMetadataResolved: (m) => {
        meta = m;
      },
    });
    assert.deepStrictEqual(await decrypted.text(), payload);
    assert.deepStrictEqual(meta?.format, "cz26");
    assert.deepStrictEqual(meta?.cipher, cipher);
    assert.deepStrictEqual(meta?.restoredName, "top-secret-report.txt");
    assert.deepStrictEqual(meta?.anonymizedFilename, true);
  }
});

test("fileEncryption: CZ26 embedded Reed-Solomon FEC heals corrupted ciphertext and header bytes before AEAD verify", async () => {
  const fastArgon = { t: 1, mKiB: 1024, p: 1 };
  const payloadBytes = new Uint8Array(4096);
  for (let i = 0; i < payloadBytes.length; i++) {
    payloadBytes[i] = (i * 41 + 9) & 0xff;
  }
  const password = "Resilient-Vault-FEC-2026!";

  const encrypted = await encryptVaultV2(new Blob([payloadBytes]), password, {
    cipher: "xchacha20-poly1305",
    chunkSize: 1024,
    fecRedundancyPct: 10,
    originalName: "ledger.bin",
    argon2Params: fastArgon,
  });

  const origBytes = new Uint8Array(await encrypted.arrayBuffer());
  const metaShardLen = new DataView(origBytes.buffer).getUint32(268, false);
  const totalShards = 22; // 20 data shards + 2 parity shards (10% FEC)
  const chunk0Offset = 264 + 36 + totalShards * metaShardLen + totalShards * 32;
  const chunk0DataShard0 = chunk0Offset + 36;

  // 1. Header-only corruption: 1 byte in header copy 0
  const headerCorrupted = new Uint8Array(origBytes);
  headerCorrupted[10] ^= 0xff;
  let headerMeta: VaultDecryptMetadata | undefined;
  const headerDec = await decryptVault(new Blob([headerCorrupted]), password, {
    onMetadataResolved: (m) => {
      headerMeta = m;
    },
  });
  assert.deepStrictEqual(new Uint8Array(await headerDec.arrayBuffer()), payloadBytes);
  assert.deepStrictEqual(headerMeta?.fecRepairedBytes, 1);
  assert.deepStrictEqual(headerMeta?.fecRepairedStripes, 1);

  // 2. Data-shard-only corruption: flip 2 bytes directly inside chunk 0's data shard 0
  const dataCorrupted = new Uint8Array(origBytes);
  dataCorrupted[chunk0DataShard0] ^= 0x55;
  dataCorrupted[chunk0DataShard0 + 1] ^= 0xaa;
  let dataMeta: VaultDecryptMetadata | undefined;
  const dataDec = await decryptVault(new Blob([dataCorrupted]), password, {
    onMetadataResolved: (m) => {
      dataMeta = m;
    },
  });
  assert.deepStrictEqual(new Uint8Array(await dataDec.arrayBuffer()), payloadBytes);
  assert.deepStrictEqual(dataMeta?.fecRepairedBytes, 2);
  assert.deepStrictEqual(dataMeta?.fecRepairedStripes, 1);

  // 3. Combined header + data-shard corruption: repair counters reflect both independently
  const combinedCorrupted = new Uint8Array(origBytes);
  combinedCorrupted[10] ^= 0xff;
  combinedCorrupted[chunk0DataShard0] ^= 0x55;
  combinedCorrupted[chunk0DataShard0 + 1] ^= 0xaa;
  let combinedMeta: VaultDecryptMetadata | undefined;
  const combinedDec = await decryptVault(new Blob([combinedCorrupted]), password, {
    onMetadataResolved: (m) => {
      combinedMeta = m;
    },
  });
  assert.deepStrictEqual(new Uint8Array(await combinedDec.arrayBuffer()), payloadBytes);
  assert.deepStrictEqual(combinedMeta?.fecRepairedBytes, 3);
  assert.deepStrictEqual(combinedMeta?.fecRepairedStripes, 2);

  // 4. All 3 raw header copies have damaged magic at different byte offsets -> majority-vote recovery
  //    (copy 0 at 0, copy 1 at 88, trailing copy 2 at EOF - 88)
  const allMagicDamaged = new Uint8Array(origBytes);
  allMagicDamaged[0] ^= 0xff; // copy 0 byte 0
  allMagicDamaged[88 + 1] ^= 0xff; // copy 1 byte 1
  allMagicDamaged[allMagicDamaged.length - 88 + 2] ^= 0xff; // copy 2 (trailing) byte 2
  const recoveredAllMagic = await decryptVault(new Blob([allMagicDamaged]), password);
  assert.deepStrictEqual(new Uint8Array(await recoveredAllMagic.arrayBuffer()), payloadBytes);

  // 5. Zeroing the entire first 264 bytes recovers cleanly from trailing header copy 3 at EOF
  const wipedHead = new Uint8Array(origBytes);
  wipedHead.fill(0, 0, 264);
  const recoveredWipedHead = await decryptVault(new Blob([wipedHead]), password);
  assert.deepStrictEqual(new Uint8Array(await recoveredWipedHead.arrayBuffer()), payloadBytes);
});

test("fileEncryption: CZ26 rejects header tampering, OOM Argon2 parameters, oversized metadata, and decrypts legacy CZ25/CZ25S", async () => {
  const fastArgon = { t: 1, mKiB: 1024, p: 1 };
  const encrypted = await encryptVaultV2(new Blob(["integrity check"]), "StrongPass!2026", {
    cipher: "aes-256-gcm",
    argon2Params: fastArgon,
  });
  const tampered = new Uint8Array(await encrypted.arrayBuffer());
  // Flip cipher byte without FEC enabled -> AAD authentication must reject
  tampered[5] = 0x02;
  let aadFailed = false;
  try {
    await decryptVault(new Blob([tampered]), "StrongPass!2026");
  } catch {
    aadFailed = true;
  }
  assert.deepStrictEqual(aadFailed, true);

  // Malicious Argon2 memory cost > 256 MiB must reject immediately without invoking key derivation
  const oomHeader = new Uint8Array(await encrypted.arrayBuffer());
  new DataView(oomHeader.buffer).setUint32(12, 1024 * 1024, false); // 1 GiB
  let oomErrorMessage = "";
  const oomProgressStatuses: string[] = [];
  try {
    await decryptVault(new Blob([oomHeader]), "StrongPass!2026", {
      onProgress: (_ratio, status) => {
        if (status) oomProgressStatuses.push(status);
      },
    });
  } catch (err) {
    oomErrorMessage = String((err as Error).message);
  }
  assert.deepStrictEqual(
    /Unsupported or unsafe Argon2id parameters.*m=1048576 KiB/i.test(oomErrorMessage),
    true,
  );
  assert.deepStrictEqual(
    oomProgressStatuses.some((s) => /Deriving 256-bit key/i.test(s)),
    false,
  );

  // Oversized metadata (> MAX_META_CIPHER_BYTES = 65536) must reject before key derivation or sink writes
  let sinkCalled = false;
  let metaOversizedErr = "";
  const metaProgressStatuses: string[] = [];
  try {
    await encryptVaultV2(new Blob(["x"]), "StrongPass!2026", {
      argon2Params: fastArgon,
      originalName: "n".repeat(70_000),
      onProgress: (_ratio, status) => {
        if (status) metaProgressStatuses.push(status);
      },
      sink: async () => {
        sinkCalled = true;
      },
    });
  } catch (err) {
    metaOversizedErr = String((err as Error).message);
  }
  assert.deepStrictEqual(sinkCalled, false);
  assert.deepStrictEqual(/metadata envelope length/i.test(metaOversizedErr), true);
  assert.deepStrictEqual(
    metaProgressStatuses.some((s) => /Deriving 256-bit key/i.test(s)),
    false,
  );

  // Mutating caller argon2Params inside onProgress must not corrupt header/key agreement
  const mutableParams = { t: 1, mKiB: 1024, p: 1 };
  const snapEnc = await encryptVaultV2(new Blob(["snapshot check"]), "StrongPass!2026", {
    argon2Params: mutableParams,
    onProgress: () => {
      mutableParams.mKiB = 2048;
    },
  });
  let snapMeta: VaultDecryptMetadata | undefined;
  const snapPlain = await decryptVault(snapEnc, "StrongPass!2026", {
    onMetadataResolved: (m) => {
      snapMeta = m;
    },
  });
  assert.deepStrictEqual(await snapPlain.text(), "snapshot check");
  assert.deepStrictEqual(snapMeta?.argon2Params?.mKiB, 1024);

  // Legacy CZ25S decrypt through unified decryptVault
  const legacyBlob = await encryptStreamAesGcm(new Blob(["legacy cz25s data"]), "LegacyPass#2026");
  let legacyMeta: VaultDecryptMetadata | undefined;
  const legacyPlain = await decryptVault(legacyBlob, "LegacyPass#2026", {
    onMetadataResolved: (m) => {
      legacyMeta = m;
    },
  });
  assert.deepStrictEqual(await legacyPlain.text(), "legacy cz25s data");
  assert.deepStrictEqual(legacyMeta?.format, "cz25s");
});

test("repairPdf: salvagePdfObjects locates objects and buildSyntheticXrefTrailer creates valid table", () => {
  const enc = new TextEncoder();
  const corruptPayload = enc.encode(
    "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n" +
      "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n" +
      "3 0 obj\n<< /Type /Page >>\nendobj\n",
  );

  const { objectOffsets, hasHeader, hasEof, rootObject } = salvagePdfObjects(corruptPayload);

  assert.deepStrictEqual(hasHeader, true);
  assert.deepStrictEqual(hasEof, false); // Truncated / missing EOF
  assert.deepStrictEqual(objectOffsets.size, 3);
  assert.deepStrictEqual(objectOffsets.has(1), true);
  assert.deepStrictEqual(objectOffsets.has(2), true);
  assert.deepStrictEqual(objectOffsets.has(3), true);
  assert.deepStrictEqual(rootObject, 1);

  const syntheticXref = buildSyntheticXrefTrailer(objectOffsets);
  assert.deepStrictEqual(syntheticXref.includes("xref"), true);
  assert.deepStrictEqual(syntheticXref.includes("trailer"), true);
  assert.deepStrictEqual(syntheticXref.includes("/Size 4"), true);
  assert.deepStrictEqual(syntheticXref.includes("/Root 1 0 R"), true);
});

test("repairPdf: salvage prefers the newest object and shifts offsets for a prepended header", () => {
  const enc = new TextEncoder();
  const first = enc.encode("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  const second = enc.encode("1 0 obj\n<< /Type /Catalog /Pages 3 0 R >>\nendobj\n");
  const bytes = new Uint8Array(first.length + second.length);
  bytes.set(first, 0);
  bytes.set(second, first.length);

  const { objectOffsets, hasHeader, rootObject } = salvagePdfObjects(bytes);
  assert.deepStrictEqual(hasHeader, false); // no %PDF header at all
  assert.deepStrictEqual(rootObject, 1);
  // Incremental update: the later definition wins.
  assert.deepStrictEqual(objectOffsets.get(1), first.length);

  // A prepended header moves every object; the xref must reflect that.
  const headerLen = 9;
  const xref = buildSyntheticXrefTrailer(objectOffsets, rootObject!, headerLen);
  assert.deepStrictEqual(xref.includes("/Root 1 0 R"), true);
  const expected = String(first.length + headerLen).padStart(10, "0");
  assert.deepStrictEqual(xref.includes(`${expected} 00000 n`), true);
});

test("repairPdf: js salvage refuses to build a file with no catalog", async () => {
  resetQpdfForTesting();
  // Force the QPDF path to fail so the JS salvage branch runs, without a CDN import.
  setQpdfInstance({
    callMain: () => {
      throw new Error("qpdf unavailable in test");
    },
    FS: {
      writeFile: () => {},
      unlink: () => {},
      analyzePath: () => ({ exists: false }),
      readFile: () => new Uint8Array(0),
    },
    print: () => {},
    printErr: () => {},
  });
  const bytes = new TextEncoder().encode("1 0 obj\n<< /Type /Page >>\nendobj\n");

  let message = "";
  try {
    await repairCorruptPdf(bytes);
  } catch (err) {
    message = String((err as Error).message);
  } finally {
    resetQpdfForTesting();
  }
  assert.deepStrictEqual(/catalog/i.test(message), true);
});

function mp4Box(type: string, payload: Uint8Array = new Uint8Array(0)): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(8 + payload.length);
  new DataView(out.buffer).setUint32(0, out.length, false);
  out.set(new TextEncoder().encode(type), 4);
  out.set(payload, 8);
  return out;
}

function mp4Join(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

test("repairPdf: inspectAndRepairMp4Moov refuses to fake-repair a moov-less recording", () => {
  const mdatOnly = mp4Join(mp4Box("mdat", new Uint8Array(8)));
  const mdatResult = inspectAndRepairMp4Moov(mdatOnly);
  assert.deepStrictEqual(mdatResult.ok, false);
  assert.deepStrictEqual(mdatResult.ok === false && /MOOV/.test(mdatResult.reason), true);

  // Nothing usable at all.
  const garbage = inspectAndRepairMp4Moov(new Uint8Array(16));
  assert.deepStrictEqual(garbage.ok, false);
  assert.deepStrictEqual(garbage.ok === false && /mdat/.test(garbage.reason), true);

  // A finalized container that only lost its ftyp box is genuinely fixable.
  const noFtyp = mp4Join(mp4Box("moov", new Uint8Array(8)), mp4Box("mdat", new Uint8Array(8)));
  const fixed = inspectAndRepairMp4Moov(noFtyp);
  assert.deepStrictEqual(fixed.ok, true);
  if (fixed.ok) {
    assert.deepStrictEqual(fixed.repairedBytes.length, noFtyp.length + 24);
    assert.deepStrictEqual(
      String.fromCharCode(...fixed.repairedBytes.subarray(4, 8)),
      "ftyp",
    );
  }

  // An already-valid file is reported as such, never re-downloaded.
  const valid = mp4Join(mp4Box("ftyp"), mp4Box("moov"), mp4Box("mdat"));
  const already = inspectAndRepairMp4Moov(valid);
  assert.deepStrictEqual(already.ok, false);
  assert.deepStrictEqual(already.ok === false && already.alreadyValid, true);
});

function mp4ExtendedBox(type: string, payload = new Uint8Array(0)): Uint8Array {
  const total = 16 + payload.length;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 1, false); // largesize marker
  out.set(new TextEncoder().encode(type), 4);
  dv.setBigUint64(8, BigInt(total), false);
  out.set(payload, 16);
  return out;
}

function mp4Stco(offsets: number[]): Uint8Array {
  const payload = new Uint8Array(8 + offsets.length * 4);
  const dv = new DataView(payload.buffer);
  dv.setUint32(4, offsets.length, false);
  for (let i = 0; i < offsets.length; i++) {
    dv.setUint32(8 + i * 4, offsets[i], false);
  }
  return mp4Box("stco", payload);
}

function mp4Co64(offsets: bigint[]): Uint8Array {
  const payload = new Uint8Array(8 + offsets.length * 8);
  const dv = new DataView(payload.buffer);
  dv.setUint32(4, offsets.length, false);
  for (let i = 0; i < offsets.length; i++) {
    dv.setBigUint64(8 + i * 8, offsets[i], false);
  }
  return mp4Box("co64", payload);
}

test("repairPdf: inspectAndRepairMp4Moov patches stco/co64 offsets and handles extended-size boxes", () => {
  // Case 1: ftyp omitted (offsets point directly to mdat payload before prepend).
  const stcoPlaceholder = mp4Stco([0, 0]);
  const co64Placeholder = mp4Co64([0n, 0n]);
  const moovOmitted = mp4Box(
    "moov",
    mp4Box("trak", mp4Box("mdia", mp4Box("minf", mp4Box("stbl", mp4Join(stcoPlaceholder, co64Placeholder))))),
  );
  const mdatPayloadStartOmitted = moovOmitted.length + 8;
  const stcoOmitted = mp4Stco([mdatPayloadStartOmitted, mdatPayloadStartOmitted + 100]);
  const co64Omitted = mp4Co64([BigInt(mdatPayloadStartOmitted + 200), BigInt(mdatPayloadStartOmitted + 300)]);
  const moovOmittedReal = mp4Box(
    "moov",
    mp4Box("trak", mp4Box("mdia", mp4Box("minf", mp4Box("stbl", mp4Join(stcoOmitted, co64Omitted))))),
  );
  const noFtyp = mp4Join(moovOmittedReal, mp4Box("mdat", new Uint8Array(400)));

  const fixed = inspectAndRepairMp4Moov(noFtyp);
  assert.deepStrictEqual(fixed.ok, true);
  if (fixed.ok) {
    assert.deepStrictEqual(fixed.repairedBytes.length, noFtyp.length + 24);
    assert.deepStrictEqual(String.fromCharCode(...fixed.repairedBytes.subarray(4, 8)), "ftyp");
    const dv = new DataView(fixed.repairedBytes.buffer, fixed.repairedBytes.byteOffset, fixed.repairedBytes.byteLength);
    // ftyp(24) + moov(8)+trak(8)+mdia(8)+minf(8)+stbl(8) = 64 -> stco starts at 64
    const stcoStart = 24 + 5 * 8;
    assert.deepStrictEqual(String.fromCharCode(...fixed.repairedBytes.subarray(stcoStart + 4, stcoStart + 8)), "stco");
    assert.deepStrictEqual(dv.getUint32(stcoStart + 16, false), mdatPayloadStartOmitted + 24);
    assert.deepStrictEqual(dv.getUint32(stcoStart + 20, false), mdatPayloadStartOmitted + 124);
    // co64 follows stco(24 bytes)
    const co64Start = stcoStart + stcoOmitted.length;
    assert.deepStrictEqual(String.fromCharCode(...fixed.repairedBytes.subarray(co64Start + 4, co64Start + 8)), "co64");
    assert.ok(dv.getBigUint64(co64Start + 16, false) === BigInt(mdatPayloadStartOmitted + 224), "co64 entry 0 should shift by +24");
    assert.ok(dv.getBigUint64(co64Start + 24, false) === BigInt(mdatPayloadStartOmitted + 324), "co64 entry 1 should shift by +24");
  }

  // Case 2: 24-byte ftyp was stripped WITHOUT rewriting moov -> offsets already account for +24.
  // Prepending ftyp restores exact chunk positions; offsets MUST NOT be shifted again.
  const strippedPayloadStart = mdatPayloadStartOmitted;
  const stcoStripped = mp4Stco([strippedPayloadStart + 24, strippedPayloadStart + 124]);
  const co64Stripped = mp4Co64([BigInt(strippedPayloadStart + 224), BigInt(strippedPayloadStart + 410)]);
  const moovStripped = mp4Box(
    "moov",
    mp4Box("trak", mp4Box("mdia", mp4Box("minf", mp4Box("stbl", mp4Join(stcoStripped, co64Stripped))))),
  );
  const strippedFtyp = mp4Join(moovStripped, mp4Box("mdat", new Uint8Array(400)));
  const fixedStripped = inspectAndRepairMp4Moov(strippedFtyp);
  assert.deepStrictEqual(fixedStripped.ok, true);
  if (fixedStripped.ok) {
    assert.deepStrictEqual(fixedStripped.repairedBytes.length, strippedFtyp.length + 24);
    const dv = new DataView(
      fixedStripped.repairedBytes.buffer,
      fixedStripped.repairedBytes.byteOffset,
      fixedStripped.repairedBytes.byteLength,
    );
    const stcoStart = 24 + 5 * 8;
    assert.deepStrictEqual(dv.getUint32(stcoStart + 16, false), strippedPayloadStart + 24);
    assert.deepStrictEqual(dv.getUint32(stcoStart + 20, false), strippedPayloadStart + 124);
    const co64Start = stcoStart + stcoStripped.length;
    assert.ok(dv.getBigUint64(co64Start + 16, false) === BigInt(strippedPayloadStart + 224), "stripped co64 entry 0 must NOT shift");
    assert.ok(dv.getBigUint64(co64Start + 24, false) === BigInt(strippedPayloadStart + 410), "stripped co64 entry 1 must NOT shift");
  }

  // Case 3: Ambiguous offsets (fit both shifted and unshifted, matching neither start) must refuse.
  const stcoAmb = mp4Stco([mdatPayloadStartOmitted + 40]);
  const moovAmb = mp4Box("moov", mp4Box("stbl", stcoAmb));
  const ambMdatPayload = moovAmb.length + 8;
  const ambFile = mp4Join(
    mp4Box("moov", mp4Box("stbl", mp4Stco([ambMdatPayload + 40]))),
    mp4Box("mdat", new Uint8Array(400)),
  );
  const ambRes = inspectAndRepairMp4Moov(ambFile);
  assert.deepStrictEqual(ambRes.ok, false);
  assert.deepStrictEqual(ambRes.ok === false && /ambiguous/i.test(ambRes.reason), true);

  // Case 3b: Both-fit offsets where minOffset happens to equal mdat.payloadStart + 24
  // must still refuse as ambiguous (insufficient evidence to prove a stripped ftyp).
  const stcoAmbStrippedStart = mp4Stco([0, 0]);
  const ambStrippedMdatPayload = mp4Box("moov", mp4Box("stbl", stcoAmbStrippedStart)).length + 8;
  const ambStrippedStart = mp4Join(
    mp4Box("moov", mp4Box("stbl", mp4Stco([ambStrippedMdatPayload + 24, ambStrippedMdatPayload + 100]))),
    mp4Box("mdat", new Uint8Array(400)),
  );
  const ambStrippedStartRes = inspectAndRepairMp4Moov(ambStrippedStart);
  assert.deepStrictEqual(ambStrippedStartRes.ok, false);
  assert.deepStrictEqual(
    ambStrippedStartRes.ok === false && /ambiguous/i.test(ambStrippedStartRes.reason),
    true,
  );

  // Case 4: Out-of-bounds chunk offsets must refuse.
  const badOffsets = mp4Join(
    mp4Box("moov", mp4Box("stbl", mp4Stco([99999]))),
    mp4Box("mdat", new Uint8Array(16)),
  );
  const badRes = inspectAndRepairMp4Moov(badOffsets);
  assert.deepStrictEqual(badRes.ok, false);
  assert.deepStrictEqual(badRes.ok === false && badRes.alreadyValid === false, true);

  // Case 5: Deeply nested moov container boxes must refuse cleanly without stack overflow.
  let nested: Uint8Array = mp4Box("stco", new Uint8Array(8));
  for (let d = 0; d < 40; d++) {
    nested = mp4Box("trak", nested);
  }
  const deepMoov = mp4Join(mp4Box("moov", nested), mp4Box("mdat", new Uint8Array(16)));
  const deepRes = inspectAndRepairMp4Moov(deepMoov);
  assert.deepStrictEqual(deepRes.ok, false);
  assert.deepStrictEqual(deepRes.ok === false && /depth/i.test(deepRes.reason), true);

  // Extended-size (size === 1) ftyp must be walked properly and reported alreadyValid.
  const extValid = mp4Join(mp4ExtendedBox("ftyp", new Uint8Array(8)), mp4Box("moov"), mp4Box("mdat"));
  const extRes = inspectAndRepairMp4Moov(extValid);
  assert.deepStrictEqual(extRes.ok, false);
  assert.deepStrictEqual(extRes.ok === false && extRes.alreadyValid, true);

  // Fragmented MP4 (moof) without ftyp must refuse rather than corrupt fragment offsets.
  const fragNoFtyp = mp4Join(mp4Box("moov"), mp4Box("moof"), mp4Box("mdat"));
  const fragRes = inspectAndRepairMp4Moov(fragNoFtyp);
  assert.deepStrictEqual(fragRes.ok, false);
  assert.deepStrictEqual(fragRes.ok === false && fragRes.alreadyValid, false);
});

test("qpdfWasm: loads module via custom/mock loader and runs command in virtual FS", async () => {
  resetQpdfForTesting();
  assert.deepStrictEqual(isQpdfLoaded(), false);

  const virtualFs = new Map<string, Uint8Array>();
  const mockQpdfInstance = {
    callMain: (args: string[]) => {
      const outTarget = args[args.length - 1];
      virtualFs.set(outTarget, new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x35]));
      return 0;
    },
    FS: {
      writeFile: (name: string, data: Uint8Array) => virtualFs.set(name, data),
      readFile: (name: string) => virtualFs.get(name) || new Uint8Array(),
      analyzePath: (name: string) => ({ exists: virtualFs.has(name) }),
      unlink: (name: string) => virtualFs.delete(name),
    },
    print: () => {},
    printErr: () => {},
  };

  const loaded = await getQpdf(async () => mockQpdfInstance);
  assert.deepStrictEqual(loaded, mockQpdfInstance);
  assert.deepStrictEqual(isQpdfLoaded(), true);

  const result = await runQpdfCommand(["--check", "input.pdf", "output.pdf"], [
    { name: "input.pdf", data: new Uint8Array([1, 2, 3]) },
  ]);

  assert.deepStrictEqual(result.exitCode, 0);
  assert.deepStrictEqual(result.outputFiles.length, 1);
  assert.deepStrictEqual(result.outputFiles[0].name, "output.pdf");
  assert.deepStrictEqual(result.outputFiles[0].data[0], 0x25); // %PDF

  resetQpdfForTesting();
});

test("qpdfWasm: captures stdout/stderr and restores the instance handlers", async () => {
  resetQpdfForTesting();

  const originalCalls: string[] = [];
  const virtualFs = new Map<string, Uint8Array>();
  const consoleErrorBefore = console.error;
  type MockQpdf = {
    callMain: () => number;
    FS: {
      writeFile: (name: string, data: Uint8Array) => void;
      readFile: (name: string) => Uint8Array;
      analyzePath: (name: string) => { exists: boolean };
      unlink: (name: string) => void;
    };
    print: (text: string) => void;
    printErr: (text: string) => void;
  };
  const mock: MockQpdf = {
    callMain: () => {
      mock.print("hello from qpdf");
      mock.printErr("warning from qpdf");
      // qpdf-wasm 0.3.0 writes here regardless of the init options.
      console.error("this.program: can't find startxref");
      return 0;
    },
    FS: {
      writeFile: (name: string, data: Uint8Array) => virtualFs.set(name, data),
      readFile: (name: string) => virtualFs.get(name) || new Uint8Array(),
      analyzePath: (name: string) => ({ exists: virtualFs.has(name) }),
      unlink: (name: string) => virtualFs.delete(name),
    },
    print: (text: string) => originalCalls.push(text),
    printErr: (text: string) => originalCalls.push(text),
  };

  await getQpdf(async () => mock);
  const result = await runQpdfCommand(["input.pdf", "output.pdf"], [
    { name: "input.pdf", data: new Uint8Array([1]) },
  ]);

  // Commands written during the run must land in `stdout`, not the instance's
  // own handler — that is the regression this guards.
  assert.deepStrictEqual(result.stdout.includes("hello from qpdf"), true);
  assert.deepStrictEqual(result.stdout.includes("warning from qpdf"), true);
  assert.deepStrictEqual(result.stdout.includes("can't find startxref"), true);
  assert.deepStrictEqual(originalCalls.length, 0);
  assert.deepStrictEqual(console.error === consoleErrorBefore, true);

  // The instance handler is put back afterwards.
  mock.print("after");
  assert.deepStrictEqual(originalCalls.length, 1);

  resetQpdfForTesting();
});

test("repairPdf: rejects malformed large object number exceeding xref limit", () => {
  const enc = new TextEncoder();
  const bytes = enc.encode("%PDF-1.4\n999999999 0 obj\n<< /Type /Catalog >>\nendobj\n");
  let message = "";
  try {
    salvagePdfObjects(bytes);
  } catch (err) {
    message = String((err as Error).message);
  }
  assert.deepStrictEqual(/exceeds safety limit/.test(message), true);
});

test("repairPdf: salvagePdfObjects excludes stream contents when locating objects", () => {
  const enc = new TextEncoder();
  const text =
    "%PDF-1.4\n" +
    "1 0 obj\n" +
    "<< /Type /Catalog /Pages 2 0 R /Length 20 >>\n" +
    "stream\n" +
    "1 0 obj\n" +
    "garbage stream\n" +
    "endstream\n" +
    "endobj\n" +
    "2 0 obj\n" +
    "<< /Type /Pages /Kids [] /Count 0 >>\n" +
    "endobj\n";

  const bytes = enc.encode(text);
  const { objectOffsets } = salvagePdfObjects(bytes);

  const realObj1Idx = text.indexOf("1 0 obj\n<< /Type /Catalog");
  assert.deepStrictEqual(objectOffsets.get(1), realObj1Idx);
});

test("repairPdf: salvagePdfObjects does not treat /Type /Catalog inside stream payload as root object", () => {
  const enc = new TextEncoder();
  const text =
    "%PDF-1.4\n" +
    "1 0 obj\n" +
    "<< /Type /Catalog /Pages 2 0 R >>\n" +
    "endobj\n" +
    "2 0 obj\n" +
    "<< /Type /Pages /Kids [] /Count 0 >>\n" +
    "endobj\n" +
    "3 0 obj\n" +
    "<< /Type /XObject /Subtype /Form >>\n" +
    "stream\n" +
    "Random text inside stream containing /Type /Catalog in data\n" +
    "endstream\n" +
    "endobj\n";

  const bytes = enc.encode(text);
  const { rootObject, objectOffsets } = salvagePdfObjects(bytes);

  assert.deepStrictEqual(rootObject, 1);
  assert.deepStrictEqual(objectOffsets.size, 3);
});

test("securityPdf: protectPdf rejects nonempty QPDF output when exit status is nonzero", async () => {
  resetQpdfForTesting();

  const virtualFs = new Map<string, Uint8Array>();
  setQpdfInstance({
    callMain: (args: string[]) => {
      const outTarget = args[args.length - 1];
      virtualFs.set(outTarget, new TextEncoder().encode("partial broken output"));
      return 2; // Error
    },
    FS: {
      writeFile: (name: string, data: Uint8Array) => virtualFs.set(name, data),
      readFile: (name: string) => virtualFs.get(name) || new Uint8Array(),
      analyzePath: (name: string) => ({ exists: virtualFs.has(name) }),
      unlink: (name: string) => virtualFs.delete(name),
    },
    print: () => {},
    printErr: () => {},
  });

  let threw = false;
  try {
    await protectPdf(new Uint8Array([0x25, 0x50, 0x44, 0x46]), { userPassword: "test" });
  } catch {
    threw = true;
  } finally {
    resetQpdfForTesting();
  }

  assert.deepStrictEqual(threw, true);
});

test("pdfTools: all document manipulation engines reject encrypted PDFs cleanly", async () => {
  const sampleBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
  class DummyField {}
  setPdfLibForTesting({
    PDFDocument: {
      load: async () => ({
        isEncrypted: true,
        getPageCount: () => 1,
      }),
    },
    PDFTextField: DummyField,
    PDFCheckBox: DummyField,
    PDFDropdown: DummyField,
    PDFRadioGroup: DummyField,
    StandardFonts: { Helvetica: "Helvetica", TimesRoman: "TimesRoman", Courier: "Courier" },
    rgb: () => ({}),
    degrees: () => ({}),
  });

  const assertions: Array<[string, () => Promise<unknown>]> = [
    ["applyPdfCrop", () => applyPdfCrop(sampleBytes, { mode: "margins", margins: { top: 10, bottom: 10, left: 10, right: 10 } })],
    ["inspectPdfForm", () => inspectPdfForm(sampleBytes)],
    ["fillPdfForm", () => fillPdfForm(sampleBytes, [])],
    ["readPdfMetadata", () => readPdfMetadata(sampleBytes)],
    ["updatePdfMetadata", () => updatePdfMetadata(sampleBytes, {}, true)],
    ["createNupPdf", () => createNupPdf(sampleBytes, { pagesPerSheet: 2 })],
    ["reorganizePdf", () => reorganizePdf(sampleBytes, [{ id: "p0", originalIndex: 0, rotation: 0, deleted: false, isBlank: false, duplicateCount: 1 }])],
    ["applyPdfPageNumbers", () => applyPdfPageNumbers(sampleBytes, {})],
    ["applyTrueRedaction", () => applyTrueRedaction(sampleBytes, { regions: [{ pageIndex: 0, x: 0, y: 0, width: 10, height: 10 }] })],
    ["splitPdf", () => splitPdf(sampleBytes, { mode: "burst" })],
    ["applyPdfWatermark", () => applyPdfWatermark(sampleBytes, { type: "text", text: "CONFIDENTIAL" })],
  ];

  try {
    for (const [name, fn] of assertions) {
      let rejectedEncrypted = false;
      try {
        await fn();
      } catch (err: unknown) {
        rejectedEncrypted = err instanceof Error && /encrypted/i.test(err.message);
      }
      assert.deepStrictEqual(rejectedEncrypted, true, `${name} must reject encrypted PDFs`);
    }
  } finally {
    resetPdfLibForTesting();
  }
});

test("redactPdf: applyTrueRedaction fails closed when clipping eliminates all regions on one page", async () => {
  const pageBox = { x: 0, y: 0, width: 100, height: 100 };
  setPdfLibForTesting({
    PDFDocument: {
      load: async () => ({
        isEncrypted: false,
        getPageCount: () => 2,
        getPage: () => ({ getCropBox: () => pageBox, getMediaBox: () => pageBox }),
      }),
      create: async () => {
        throw new Error("should not reach PDF creation when a page loses all redaction regions");
      },
    },
    PDFName: { of: (s: string) => s },
    PDFString: { of: (s: string) => s },
    PDFHexString: { of: (s: string) => s },
    PDFArray: class {},
    PDFDict: class {},
    PDFNumber: class {},
    PDFTextField: class {},
    PDFCheckBox: class {},
    PDFDropdown: class {},
    PDFOptionList: class {},
    PDFRadioGroup: class {},
    StandardFonts: { Helvetica: "Helvetica", TimesRoman: "TimesRoman", Courier: "Courier" },
    rgb: () => ({}),
    degrees: () => ({}),
  });
  try {
    let errMsg = "";
    try {
      await applyTrueRedaction(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
        regions: [
          // Page 1: entirely outside visible box [0,0,100,100]
          { pageIndex: 0, x: 500, y: 500, width: 20, height: 20 },
          // Page 2: valid intersection
          { pageIndex: 1, x: 10, y: 10, width: 30, height: 30 },
        ],
      });
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    assert.ok(/page 1/i.test(errMsg) && /outside|partially unredacted/i.test(errMsg), `unexpected error: ${errMsg}`);
  } finally {
    resetPdfLibForTesting();
  }
});

test("fileEncryption: legacy CZ25 header never emits salt[0]='S' and stream detector ignores salt[0]=0x53 collision", async () => {
  const sample = new TextEncoder().encode("collision-regression-test");
  for (let i = 0; i < 8; i++) {
    const out = await encryptFileAesGcm(sample, "pass123");
    assert.deepStrictEqual(out[4] !== 0x53, true, "encryptFileAesGcm salt[0] must not equal 'S'");
  }
  // Construct a legacy CZ25 buffer whose random salt[0] happens to be 0x53 ('S') and salt[1]=202
  const salt = new Uint8Array(16).fill(7);
  salt[0] = 0x53;
  salt[1] = 202;
  const iv = new Uint8Array(12).fill(3);
  const keyMat = await crypto.subtle.importKey("raw", new TextEncoder().encode("pw"), { name: "PBKDF2" }, false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" }, keyMat, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, sample));
  const legacy = new Uint8Array(32 + cipher.length);
  legacy.set(new TextEncoder().encode("CZ25"), 0);
  legacy.set(salt, 4);
  legacy.set(iv, 20);
  legacy.set(cipher, 32);

  assert.deepStrictEqual(isCz25StreamHeader(legacy.subarray(0, 8), legacy.length), false);
  const decryptedBlob = await decryptStreamAesGcm(new Blob([legacy]), "pw");
  assert.deepStrictEqual(new TextDecoder().decode(await decryptedBlob.arrayBuffer()), "collision-regression-test");
});

test("fileEncryption: legacy CZ25 salt starting with 53 01 00 00 falls back cleanly and honors sink return convention", async () => {
  const sample = new TextEncoder().encode("full-four-byte-header-collision-fixture");
  const salt = new Uint8Array(16).fill(9);
  salt[0] = 0x53;
  salt[1] = 0x01;
  salt[2] = 0x00;
  salt[3] = 0x00;
  const iv = new Uint8Array(12).fill(5);
  const keyMat = await crypto.subtle.importKey("raw", new TextEncoder().encode("pw"), { name: "PBKDF2" }, false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" }, keyMat, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, sample));
  const legacy = new Uint8Array(32 + cipher.length);
  legacy.set(new TextEncoder().encode("CZ25"), 0);
  legacy.set(salt, 4);
  legacy.set(iv, 20);
  legacy.set(cipher, 32);

  assert.deepStrictEqual(isCz25StreamHeader(legacy.subarray(0, 8), legacy.length), true);

  // Without sink: returns populated Blob
  const blobOut = await decryptStreamAesGcm(new Blob([legacy]), "pw");
  assert.deepStrictEqual(await blobOut.text(), "full-four-byte-header-collision-fixture");

  // With sink: writes plaintext to sink and returns empty Blob
  const sinkChunks: Uint8Array[] = [];
  const sinkReturn = await decryptStreamAesGcm(new Blob([legacy]), "pw", {
    sink: async (c) => {
      sinkChunks.push(new Uint8Array(c));
    },
  });
  assert.deepStrictEqual(sinkReturn.size, 0);
  assert.deepStrictEqual(sinkChunks.length, 1);
  assert.deepStrictEqual(new TextDecoder().decode(sinkChunks[0]), "full-four-byte-header-collision-fixture");
});

test("fileEncryption: encryptStreamAesGcm validates chunkSize, frame count cap, and decryptStreamAesGcm validates isFinalFlag", async () => {
  for (const badChunk of [NaN, Infinity, -Infinity]) {
    let emitted = false;
    let errMsg = "";
    try {
      await encryptStreamAesGcm(new Blob(["abc"]), "pw", {
        chunkSize: badChunk,
        sink: async () => {
          emitted = true;
        },
      });
    } catch (err) {
      errMsg = String((err as Error).message);
    }
    assert.deepStrictEqual(emitted, false, "Must reject invalid chunkSize before emitting header");
    assert.deepStrictEqual(/finite/i.test(errMsg), true);
  }

  // Oversized frame count (>= 2^32) must reject before writing frames/header
  let oversizedEmitted = false;
  let frameErr = "";
  const fakeHugeBlob = {
    size: 16 * 0x1_0000_0000,
    slice: () => new Blob([]),
  } as unknown as Blob;
  try {
    await encryptStreamAesGcm(fakeHugeBlob, "pw", {
      chunkSize: 16,
      sink: async () => {
        oversizedEmitted = true;
      },
    });
  } catch (err) {
    frameErr = String((err as Error).message);
  }
  assert.deepStrictEqual(oversizedEmitted, false);
  assert.deepStrictEqual(/frame count/i.test(frameErr), true);

  // Invalid isFinalFlag (anything other than 0 or 1) must be rejected
  const encBlob = await encryptStreamAesGcm(new Blob(["hello stream"]), "pw", { chunkSize: 32 });
  const badFlagBytes = new Uint8Array(await encBlob.arrayBuffer());
  badFlagBytes[36 + 4] = 2;
  let flagErr = "";
  try {
    await decryptStreamAesGcm(new Blob([badFlagBytes]), "pw");
  } catch (err) {
    flagErr = String((err as Error).message);
  }
  assert.deepStrictEqual(/flag/i.test(flagErr), true);

  // Larger ambiguous files (> MAX_AUTO_LEGACY_COLLISION_BYTES) must NOT auto-fallback to legacy RAM buffer,
  // while forceLegacy provides an explicit recovery path and onFormatResolved reports format accurately.
  const largeCollision = new Uint8Array(MAX_AUTO_LEGACY_COLLISION_BYTES + 64);
  largeCollision.set(new TextEncoder().encode("CZ25S"), 0);
  largeCollision[5] = 1;
  largeCollision[6] = 0;
  largeCollision[7] = 0;
  const largeCollisionBlob = {
    size: largeCollision.length,
    slice: (start = 0, end = largeCollision.length) =>
      new Blob([largeCollision.subarray(start, end) as unknown as BlobPart]),
    arrayBuffer: async () => {
      throw new Error("arrayBuffer should not run for auto-fallback on oversized ambiguous input");
    },
  } as unknown as Blob;
  let largeErr = "";
  try {
    await decryptStreamAesGcm(largeCollisionBlob, "pw");
  } catch (err) {
    largeErr = String((err as Error).message);
  }
  assert.deepStrictEqual(/corrupted|incorrect/i.test(largeErr), true);

  // forceLegacy explicitly recovers legacy CZ25 when caller opts in and reports "cz25" format
  const legacyCipher = await encryptFileAesGcm(new TextEncoder().encode("explicit legacy recovery"), "pw-leg");
  let reportedFmt = "";
  const recovered = await decryptStreamAesGcm(
    new Blob([legacyCipher as unknown as BlobPart]),
    "pw-leg",
    {
      forceLegacy: true,
      onFormatResolved: (fmt) => {
        reportedFmt = fmt;
      },
    },
  );
  assert.deepStrictEqual(reportedFmt, "cz25");
  assert.deepStrictEqual(await recovered.text(), "explicit legacy recovery");
});

test("fileEncryption: H-2 enforces Argon2id work budget before deriving unless allowHighKdfCost is set", { timeout: 15000 }, async () => {
  // Craft a CZ26 header requesting max-cap Argon2id (t=32, mKiB=262144 => 8,388,608 KiB-passes > DEFAULT_ARGON2_WORK_BUDGET)
  const crafted = new Uint8Array(84 + 32 + 9 + 16);
  crafted.set(new TextEncoder().encode("CZ26"), 0);
  crafted[4] = 1; // version
  crafted[5] = 1; // AES-256-GCM
  crafted[6] = 1; // Argon2id
  crafted[7] = 0; // flags
  const dv = new DataView(crafted.buffer);
  dv.setUint32(8, 32, false);
  dv.setUint32(12, 262_144, false);
  dv.setUint32(16, 8, false);
  dv.setUint32(20, 4 * 1024 * 1024, false);
  dv.setUint32(80, 32, false);

  let kdfCalls = 0;
  setArgon2idForTesting(async () => {
    kdfCalls += 1;
    return new Uint8Array(32);
  });
  let caught: unknown = null;
  try {
    await decryptVault(new Blob([crafted]), "wrong-pw");
  } catch (err) {
    caught = err;
  } finally {
    setArgon2idForTesting(null);
  }
  assert.deepStrictEqual(caught instanceof KdfBudgetExceededError, true);
  assert.deepStrictEqual(kdfCalls, 0, "Budget rejection must happen before Argon2id runs");
  assert.deepStrictEqual(DEFAULT_ARGON2_WORK_BUDGET, 3 * 65536 * 4);

  // Legitimate high-cost vault slightly above budget (32 * 25600 = 819200 > 786432) unlocks when allowHighKdfCost=true
  const highParams = { t: 32, mKiB: 25_600, p: 1 };
  const encHigh = await encryptVaultV2(new Blob(["high-kdf-ok"]), "pw-high-8", {
    argon2Params: highParams,
    allowHighKdfCost: true,
  });
  let blockedErr: unknown = null;
  try {
    await decryptVault(encHigh, "pw-high-8");
  } catch (err) {
    blockedErr = err;
  }
  assert.deepStrictEqual(blockedErr instanceof KdfBudgetExceededError, true);

  const unlocked = await decryptVault(encHigh, "pw-high-8", { allowHighKdfCost: true });
  assert.deepStrictEqual(await unlocked.text(), "high-kdf-ok");
});

test("fileEncryption: L-2 distinguishes corrupted FEC header recovery from non-vault files", async () => {
  const enc = await encryptVaultV2(new Blob(["fec-header-test"]), "pw-fec-8", {
    fecRedundancyPct: 10,
    argon2Params: { t: 1, mKiB: 1024, p: 1 },
  });
  const bytes = new Uint8Array(await enc.arrayBuffer());
  // Corrupt different positions in all 3 88-byte header slots (0, 88, and trailing EOF-88)
  // so triple-slot majority + CRC32 both fail, while leaving CZ26 magic + FEC flag intact in slot 0.
  bytes[24] ^= 0xff;
  bytes[25] ^= 0xff;
  bytes[88 + 24] ^= 0xaa;
  bytes[88 + 26] ^= 0xaa;
  bytes[bytes.length - 88 + 24] ^= 0x55;
  bytes[bytes.length - 88 + 27] ^= 0x55;

  let msg = "";
  try {
    await decryptVault(new Blob([bytes]), "pw-fec-8");
  } catch (err) {
    msg = (err as Error).message;
  }
  assert.deepStrictEqual(/triple-slot recovery failed/i.test(msg), true, `Expected triple-slot recovery diagnostic, got: ${msg}`);
  assert.deepStrictEqual(/corrupted FEC stripe descriptor/i.test(msg), false);
  assert.deepStrictEqual(/not a CompressZ CZ26 vault/i.test(msg), false);
});

test("fileEncryption: encryptVaultV2 enforces 8-character minimum passphrase", async () => {
  await assert.rejects(
    () => encryptVaultV2(new Blob(["short"]), "1234567", { argon2Params: { t: 1, mKiB: 1024, p: 1 } }),
    /at least 8 characters/i,
  );
});

test("fileEncryption: trailing-layout CZ26 FEC vault recovers when tail slot is corrupted", async () => {
  const enc = await encryptVaultV2(new Blob(["tail-damaged-ok"]), "pw-tail-ok", {
    fecRedundancyPct: 10,
    argon2Params: { t: 1, mKiB: 1024, p: 1 },
  });
  const bytes = new Uint8Array(await enc.arrayBuffer());
  bytes.fill(0xaa, bytes.length - 88);
  const dec = await decryptVault(new Blob([bytes]), "pw-tail-ok");
  assert.deepStrictEqual(await dec.text(), "tail-damaged-ok");
});

test("fileEncryption: cleared FEC bit in slot 0 does not bypass triple-slot FEC recovery check", async () => {
  const enc = await encryptVaultV2(new Blob(["slot0-cleared-fec"]), "pw-fec-slot0", {
    fecRedundancyPct: 10,
    argon2Params: { t: 1, mKiB: 1024, p: 1 },
  });
  const bytes = new Uint8Array(await enc.arrayBuffer());
  // Clear FEC flag bit (0x02) in slot 0 while breaking all 3 CRC32/RS blocks (0, 88, EOF-88)
  bytes[7] &= ~0x02;
  bytes[24] ^= 0xff;
  bytes[25] ^= 0xff;
  bytes[88 + 24] ^= 0xaa;
  bytes[88 + 26] ^= 0xaa;
  bytes[bytes.length - 88 + 24] ^= 0x55;
  bytes[bytes.length - 88 + 27] ^= 0x55;

  let msg = "";
  try {
    await decryptVault(new Blob([bytes]), "pw-fec-slot0");
  } catch (err) {
    msg = (err as Error).message;
  }
  assert.deepStrictEqual(
    /triple-slot recovery failed/i.test(msg),
    true,
    `Expected FEC triple-slot recovery failure when slot 0 FEC bit cleared, got: ${msg}`,
  );
});

test("fileEncryption: aborts triggered during final onProgress reject instead of returning success", async () => {
  const acEnc = new AbortController();
  let encCompletionReached = false;
  let encErrName = "";
  try {
    await encryptVaultV2(new Blob(["abort-final-progress"]), "pw-abort", {
      argon2Params: { t: 1, mKiB: 1024, p: 1 },
      signal: acEnc.signal,
      onProgress: (_ratio, status) => {
        if (status === "Vault encrypted.") {
          encCompletionReached = true;
          acEnc.abort();
        }
      },
    });
  } catch (err) {
    encErrName = (err as { name?: string }).name ?? "";
  }
  assert.deepStrictEqual(encCompletionReached, true);
  assert.deepStrictEqual(encErrName, "AbortError");

  const validEnc = await encryptVaultV2(new Blob(["abort-dec-progress"]), "pw-abort", {
    argon2Params: { t: 1, mKiB: 1024, p: 1 },
  });
  const acDec = new AbortController();
  let decCompletionReached = false;
  let metadataPublished = false;
  let decErrName = "";
  try {
    await decryptVault(validEnc, "pw-abort", {
      signal: acDec.signal,
      onProgress: (_ratio, status) => {
        if (status === "Decryption verified.") {
          decCompletionReached = true;
          acDec.abort();
        }
      },
      onMetadataResolved: () => {
        metadataPublished = true;
      },
    });
  } catch (err) {
    decErrName = (err as { name?: string }).name ?? "";
  }
  assert.deepStrictEqual(decCompletionReached, true);
  assert.deepStrictEqual(decErrName, "AbortError");
  assert.deepStrictEqual(metadataPublished, false);
});
