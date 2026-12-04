/**
 * securityPdf.ts — Cryptographic password protection and decryption for PDF files.
 *
 * Uses QPDF WebAssembly engine to enforce ISO 32000-2 PDF 2.0 AES-256 (V=5, R=6)
 * encryption, dual user/owner passwords, and granular permission enforcement.
 * Decryption (`unlockPdf`) remains compatible with all legacy PDF encryption modes.
 */

import { runQpdfCommand } from "../qpdfWasm";
import { engineFailure } from "../engineError";

export type PdfEncryptionStandard = "aes-256-r6"; // PDF 2.0 (V=5, R=6) — Enforced 256-bit AES

export interface ProtectPdfOptions {
  userPassword?: string;
  ownerPassword?: string;
  standard?: PdfEncryptionStandard;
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
 * Unconditionally enforces ISO 32000-2 PDF 2.0 AES-256 (V=5, R=6); no 128-bit or R5 flags.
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

  const args: string[] = [
    "--encrypt",
    userPass,
    ownerPass,
    "256",
  ];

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
