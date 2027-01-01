/**
 * passphraseStrength.test.ts — Unit tests for the client-side passphrase strength evaluator.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluatePassphraseStrength } from "../src/lib/passphraseStrength.ts";

test("passphraseStrength: scores empty, weak, fair, strong, and very strong passphrases accurately", () => {
  const empty = evaluatePassphraseStrength("");
  assert.deepStrictEqual(empty.score, 0);
  assert.deepStrictEqual(empty.label, "Empty");
  assert.deepStrictEqual(empty.entropyBits, 0);

  const weakShort = evaluatePassphraseStrength("abc");
  assert.deepStrictEqual(weakShort.score, 1);
  assert.deepStrictEqual(weakShort.label, "Weak");

  const weakCommon = evaluatePassphraseStrength("password1234");
  assert.deepStrictEqual(weakCommon.score <= 2, true);
  assert.deepStrictEqual(weakCommon.hints.length > 0, true);

  const fair = evaluatePassphraseStrength("BlueRiver99");
  assert.deepStrictEqual(fair.score >= 2 && fair.score <= 3, true);

  const strong = evaluatePassphraseStrength("correct-horse-battery-staple");
  assert.deepStrictEqual(strong.score >= 3, true);
  assert.deepStrictEqual(strong.entropyBits >= 60, true);

  const veryStrong = evaluatePassphraseStrength("V7!kP9#mQ2@xL5$wZ8^nR4*tB1");
  assert.deepStrictEqual(veryStrong.score, 4);
  assert.deepStrictEqual(veryStrong.label, "Very Strong");
  assert.deepStrictEqual(veryStrong.entropyBits >= 100, true);

  // Repeated-token pattern must score from base pattern + repetition count, not full length
  const repeatedToken = evaluatePassphraseStrength("Abc123!@Abc123!@Abc123!@");
  assert.deepStrictEqual(repeatedToken.score <= 2, true);
  assert.deepStrictEqual(repeatedToken.entropyBits < 64, true);
  assert.deepStrictEqual(repeatedToken.hints.some((h) => /repeat/i.test(h)), true);

  // Repeated common patterns must still emit the common-pattern hint
  const repeatedCommon = evaluatePassphraseStrength("qwerty!qwerty!qwerty!");
  assert.deepStrictEqual(repeatedCommon.score <= 2, true);
  assert.deepStrictEqual(
    repeatedCommon.hints.some((h) => /common dictionary words or predictable patterns/i.test(h)),
    true,
  );

  // Repeated block with trailing unmatched suffix normalizes to shortest repeating period
  const normalizedRepeat = evaluatePassphraseStrength("ababababXY");
  assert.deepStrictEqual(normalizedRepeat.score, 1);
  assert.deepStrictEqual(normalizedRepeat.hints.some((h) => /repeat/i.test(h)), true);

  // Very long single-char repetition runs in bounded time and remains Weak
  const started = performance.now();
  const longPeriod1 = evaluatePassphraseStrength("a".repeat(20_000));
  assert.deepStrictEqual(performance.now() - started < 200, true);
  assert.deepStrictEqual(longPeriod1.score, 1);
  assert.deepStrictEqual(longPeriod1.label, "Weak");
});
