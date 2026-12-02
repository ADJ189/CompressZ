/**
 * securityPdf.ts — Cryptographic password protection and decryption for PDF files.
 *
 * Uses QPDF WebAssembly engine to enforce AES-256/128 encryption standards,
 * dual user/owner passwords, and granular permission enforcement.
 */

import { runQpdfCommand } from "../qpdfWasm";
import { engineFailure } from "../engineError";

export type PdfEncryptionStandard =
  | "aes-256-r6" // PDF 2.0 (V=5, R=6) — Modern Standard (Default & Max Security)
  | "aes-256-r5" // PDF 1.7 (V=5, R=5) — AES-256-CBC (Acrobat 9+)
  | "aes-128";    // PDF 1.6 (V=4, R=4) — AES-128 (Legacy Compatible, --use-aes=y enforced)

export interface ProtectPdfOptions {
  userPassword?: string;
  ownerPassword?: string;
  standard?: PdfEncryptionStandard;
  keyLength?: 128 | 256;
  allowPrinting?: boolean;
  allowCopying?: boolean;
  allowModifying?: boolean;
  allowAnnotations?: boolean;
  onProgress?: (pct: number) => void;
}

export interface UnlockPdfOptions {
  password?: string;
  onProgress?: (pct: number) => void;
}

function generateSecureOwnerPassword(): string {
  const gCrypto = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (typeof gCrypto?.getRandomValues === "function") {
    const bytes = new Uint8Array(24);
    gCrypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  if (typeof gCrypto?.randomUUID === "function") {
    return `cz_owner_${gCrypto.randomUUID().replace(/-/g, "")}`;
  }
  throw new Error("Cryptographically secure random number generator is unavailable.");
}

async function runQpdfFileTransform(
  inputName: string,
  outputName: string,
  pdfBytes: Uint8Array,
  args: string[],
  actionLabel: string,
  fallbackMsg: string,
  onProgress?: (pct: number) => void,
  startPct = 30,
): Promise<Uint8Array> {
  onProgress?.(startPct);
  const result = await runQpdfCommand(args, [{ name: inputName, data: pdfBytes }]);
  onProgress?.(90);
  const out = result.outputFiles.find((f) => f.name === outputName);
  const isSuccess = result.exitCode === 0 || result.exitCode === 3;
  if (!out || out.data.length === 0 || !isSuccess) {
    throw engineFailure("qpdf", actionLabel, {
      exitCode: result.exitCode,
      output: result.stdout,
      fallback: fallbackMsg,
    });
  }
  onProgress?.(100);
  return out.data;
}

/**
 * Pure calculation: compile QPDF command-line encryption arguments.
 * Enforces AES-256 as standard default; strictly adds --use-aes=y for 128-bit.
 * Generates distinct owner password when only user password is provided.
 */
export function buildQpdfEncryptionArgs(
  options: ProtectPdfOptions,
  inputFile: string = "in.pdf",
  outputFile: string = "out.pdf",
): string[] {
  const userPass = options.userPassword || "";
  let ownerPass = options.ownerPassword;
  if (!ownerPass) {
    if (!userPass) {
      throw new Error("Please specify at least a user password or owner password.");
    }
    ownerPass = generateSecureOwnerPassword();
  }
  
  // Default to 256-bit AES (PDF 2.0 V=5, R=6)
  const is128 = options.standard === "aes-128" || options.keyLength === 128;
  const keyLen = is128 ? "128" : "256";

  const args: string[] = [
    "--encrypt",
    userPass,
    ownerPass,
    keyLen,
  ];

  // Strictly enforce AES over insecure RC4 for 128-bit encryption
  if (is128) {
    args.push("--use-aes=y");
  }

  // Permissions flags
  if (options.allowPrinting === false) {
    args.push("--print=none");
  } else {
    args.push("--print=full");
  }

  if (options.allowCopying === false) {
    args.push("--extract=n");
  } else {
    args.push("--extract=y");
  }

  if (options.allowModifying === false) {
    args.push("--modify=none");
  }

  if (options.allowAnnotations === false) {
    args.push("--annotate=n");
  }

  // If AES-256 R5 compatibility standard requested, add --force-R5 before '--'
  if (options.standard === "aes-256-r5" && !is128) {
    args.push("--force-R5");
  }

  args.push("--", inputFile, outputFile);
  return args;
}

/**
 * Encrypt a PDF document with user and/or owner passwords.
 */
export async function protectPdf(
  pdfBytes: Uint8Array,
  options: ProtectPdfOptions,
): Promise<Uint8Array> {
  if (!options.userPassword && !options.ownerPassword) {
    throw new Error("Please specify at least a user password or owner password.");
  }

  options.onProgress?.(15);
  const args = buildQpdfEncryptionArgs(options, "source.pdf", "encrypted.pdf");
  return runQpdfFileTransform(
    "source.pdf",
    "encrypted.pdf",
    pdfBytes,
    args,
    "encrypt the PDF",
    "QPDF produced no output file",
    options.onProgress,
    40,
  );
}

/**
 * Decrypt a password-protected PDF document.
 */
export async function unlockPdf(
  pdfBytes: Uint8Array,
  options: UnlockPdfOptions = {},
): Promise<Uint8Array> {
  options.onProgress?.(20);

  const args: string[] = ["--decrypt"];
  if (options.password) {
    args.push(`--password=${options.password}`);
  }
  args.push("--", "locked.pdf", "unlocked.pdf");

  return runQpdfFileTransform(
    "locked.pdf",
    "unlocked.pdf",
    pdfBytes,
    args,
    "decrypt the PDF",
    "check that the password is correct",
    options.onProgress,
    50,
  );
}
