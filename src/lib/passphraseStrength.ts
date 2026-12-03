/**
 * passphraseStrength.ts — 100% client-side passphrase strength & entropy estimator.
 *
 * Pure TypeScript helper shared by Vault, PDF Protect, and 7-Zip Archive password inputs.
 * Never transmits passphrases or blocks decryption of existing files.
 */

export type PassphraseScore = 0 | 1 | 2 | 3 | 4;
export type PassphraseLabel = "Empty" | "Weak" | "Fair" | "Strong" | "Very Strong";

export interface PassphraseStrengthResult {
  score: PassphraseScore;
  label: PassphraseLabel;
  entropyBits: number;
  hints: string[];
}

const COMMON_SUBSTRINGS = [
  "password",
  "passphrase",
  "123456",
  "qwerty",
  "admin",
  "letmein",
  "welcome",
  "iloveyou",
  "000000",
  "111111",
  "abcdef",
];

function hasSequentialRun(pw: string): boolean {
  let run = 1;
  for (let i = 1; i < pw.length; i++) {
    const diff = pw.charCodeAt(i) - pw.charCodeAt(i - 1);
    if (diff === 1 || diff === -1) {
      run++;
      if (run >= 4) return true;
    } else {
      run = 1;
    }
  }
  return false;
}

export function evaluatePassphraseStrength(passphrase: string): PassphraseStrengthResult {
  if (!passphrase) {
    return {
      score: 0,
      label: "Empty",
      entropyBits: 0,
      hints: ["Enter a passphrase of at least 12 characters."],
    };
  }

  const hasLower = /[a-z]/.test(passphrase);
  const hasUpper = /[A-Z]/.test(passphrase);
  const hasDigit = /[0-9]/.test(passphrase);
  const hasSymbol = /[^a-zA-Z0-9\s]/.test(passphrase);
  const hasSpaceOrDash = /[\s\-_]/.test(passphrase);

  let poolSize = 0;
  if (hasLower) poolSize += 26;
  if (hasUpper) poolSize += 26;
  if (hasDigit) poolSize += 10;
  if (hasSymbol) poolSize += 32;
  if (hasSpaceOrDash) poolSize += 3;
  if (poolSize === 0) poolSize = 26;

  // Penalize repeated characters by counting unique characters for effective length
  const uniqueChars = new Set(passphrase).size;
  const effectiveLen = Math.min(
    passphrase.length,
    uniqueChars * 1.6 + Math.min(passphrase.length, 6) * 0.4,
  );
  let entropyBits = Math.round(effectiveLen * Math.log2(poolSize));

  const lower = passphrase.toLowerCase();
  const hints: string[] = [];

  if (passphrase.length < 12) {
    hints.push("Use at least 12–16 characters (or 4+ random words).");
  }
  if (COMMON_SUBSTRINGS.some((s) => lower.includes(s))) {
    entropyBits = Math.max(8, entropyBits - 28);
    hints.push("Avoid common dictionary words or predictable patterns like 'password' or '123456'.");
  }
  if (hasSequentialRun(passphrase)) {
    entropyBits = Math.max(8, entropyBits - 14);
    hints.push("Avoid sequential runs like 'abcd' or '1234'.");
  }
  if (uniqueChars <= Math.max(3, Math.floor(passphrase.length / 3))) {
    entropyBits = Math.max(8, Math.round(entropyBits * 0.65));
    hints.push("Reduce repeated characters for stronger key resistance.");
  }

  const classCount = [hasLower, hasUpper, hasDigit, hasSymbol].filter(Boolean).length;
  if (classCount < 3 && passphrase.length < 18) {
    hints.push("Mix upper/lowercase, digits, symbols, or use a 4+ word diceware phrase.");
  }

  let score: PassphraseScore;
  let label: PassphraseLabel;
  if (entropyBits < 40 || passphrase.length < 8) {
    score = 1;
    label = "Weak";
  } else if (entropyBits < 64) {
    score = 2;
    label = "Fair";
  } else if (entropyBits < 96) {
    score = 3;
    label = "Strong";
  } else {
    score = 4;
    label = "Very Strong";
  }

  return { score, label, entropyBits, hints };
}
