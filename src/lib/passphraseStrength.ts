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

const MAX_EXACT_PREFIX_LEN = 1024;
const MAX_PATTERN_SCAN_LEN = 256;
const MAX_BLOCK_UNIT_LEN = 64;

function shortestExactPeriod(s: string): number {
  const n = s.length;
  if (n < 2) return n;
  const lps = new Uint16Array(n);
  let j = 0;
  for (let i = 1; i < n; i++) {
    while (j > 0 && s[i] !== s[j]) j = lps[j - 1];
    if (s[i] === s[j]) j++;
    lps[i] = j;
  }
  const period = n - lps[n - 1];
  return period <= Math.floor(n / 2) ? period : n;
}

function detectRepeatedTokenPattern(
  pw: string,
): { base: string; repeats: number } | null {
  if (pw.length < 2) return null;

  // 1a. Fast O(n) exact period-1 check (e.g. very long repeated single character)
  const firstCh = pw[0];
  let allSame = true;
  for (let i = 1; i < pw.length; i++) {
    if (pw[i] !== firstCh) {
      allSame = false;
      break;
    }
  }
  if (allSame) {
    return { base: firstCh, repeats: pw.length };
  }

  // 1b. Linear-time exact periodic repetition via KMP prefix table on bounded prefix
  const exactPrefix = pw.length > MAX_EXACT_PREFIX_LEN ? pw.slice(0, MAX_EXACT_PREFIX_LEN) : pw;
  const period = shortestExactPeriod(exactPrefix);
  if (period < exactPrefix.length) {
    let exactMatch = true;
    for (let i = exactPrefix.length; i < pw.length; i++) {
      if (pw[i] !== pw[i % period]) {
        exactMatch = false;
        break;
      }
    }
    if (exactMatch) {
      return { base: pw.slice(0, period), repeats: pw.length / period };
    }
  }

  const sample = pw.length > MAX_PATTERN_SCAN_LEN ? pw.slice(0, MAX_PATTERN_SCAN_LEN) : pw;

  // 2. Separator-joined identical tokens (e.g. "dog-dog-dog-dog")
  const tokens = sample.split(/[\s\-_]+/).filter(Boolean);
  if (tokens.length >= 2 && new Set(tokens.map((t) => t.toLowerCase())).size === 1) {
    return { base: tokens[0], repeats: tokens.length };
  }

  // 3. Dominant consecutive repeated substring (shortest unit period first, zero regex backtracking)
  const minCovered = Math.ceil(sample.length * 0.7);
  const maxUnit = Math.min(Math.floor(sample.length / 2), MAX_BLOCK_UNIT_LEN);
  for (let unitLen = 1; unitLen <= maxUnit; unitLen++) {
    for (let start = 0; start <= sample.length - unitLen * 2; start++) {
      let repeats = 1;
      let pos = start + unitLen;
      while (pos + unitLen <= sample.length) {
        let matches = true;
        for (let k = 0; k < unitLen; k++) {
          if (sample[pos + k] !== sample[start + k]) {
            matches = false;
            break;
          }
        }
        if (!matches) break;
        repeats++;
        pos += unitLen;
      }
      if (repeats >= 2 && repeats * unitLen >= minCovered) {
        const rawUnit = sample.slice(start, start + unitLen);
        const unitPeriod = shortestExactPeriod(rawUnit);
        const unit = unitPeriod < rawUnit.length ? rawUnit.slice(0, unitPeriod) : rawUnit;
        const normalizedRepeats = Math.floor((repeats * unitLen) / unit.length);
        const extra = sample.slice(0, start) + sample.slice(start + repeats * unitLen);
        return { base: extra ? `${unit}${extra}` : unit, repeats: normalizedRepeats };
      }
    }
  }

  return null;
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

  // Penalize repeated-token patterns from their base pattern + repetition count,
  // keeping nonrepeated inputs on the standard effective-length path.
  const uniqueChars = new Set(passphrase).size;
  const repeatedPattern = detectRepeatedTokenPattern(passphrase);
  let entropyBits: number;
  if (repeatedPattern) {
    const base = repeatedPattern.base;
    const baseUnique = new Set(base).size;
    const baseEffectiveLen = Math.min(
      base.length,
      baseUnique * 1.6 + Math.min(base.length, 6) * 0.4,
    );
    entropyBits = Math.round(
      baseEffectiveLen * Math.log2(poolSize) + Math.log2(Math.max(1, repeatedPattern.repeats)),
    );
  } else {
    const effectiveLen = Math.min(
      passphrase.length,
      uniqueChars * 1.6 + Math.min(passphrase.length, 6) * 0.4,
    );
    entropyBits = Math.round(effectiveLen * Math.log2(poolSize));
  }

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
  if (repeatedPattern) {
    hints.push("Avoid repeating the same word or pattern multiple times.");
  }
  if (!repeatedPattern && uniqueChars <= Math.max(3, Math.floor(passphrase.length / 3))) {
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
