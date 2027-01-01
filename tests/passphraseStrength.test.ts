/**
 * passphraseStrength.test.ts — Unit tests for the client-side passphrase strength evaluator.
 */

import { test } from "node:test";
import { assertEquals } from "./assert.ts";
import { evaluatePassphraseStrength } from "../src/lib/passphraseStrength.ts";

test("passphraseStrength: scores empty, weak, fair, strong, and very strong passphrases accurately", () => {
  const empty = evaluatePassphraseStrength("");
  assertEquals(empty.score, 0);
  assertEquals(empty.label, "Empty");
  assertEquals(empty.entropyBits, 0);

  const weakShort = evaluatePassphraseStrength("abc");
  assertEquals(weakShort.score, 1);
  assertEquals(weakShort.label, "Weak");

  const weakCommon = evaluatePassphraseStrength("password1234");
  assertEquals(weakCommon.score <= 2, true);
  assertEquals(weakCommon.hints.length > 0, true);

  const fair = evaluatePassphraseStrength("BlueRiver99");
  assertEquals(fair.score >= 2 && fair.score <= 3, true);

  const strong = evaluatePassphraseStrength("correct-horse-battery-staple");
  assertEquals(strong.score >= 3, true);
  assertEquals(strong.entropyBits >= 60, true);

  const veryStrong = evaluatePassphraseStrength("V7!kP9#mQ2@xL5$wZ8^nR4*tB1");
  assertEquals(veryStrong.score, 4);
  assertEquals(veryStrong.label, "Very Strong");
  assertEquals(veryStrong.entropyBits >= 100, true);

  // Repeated-token pattern must score from base pattern + repetition count, not full length
  const repeatedToken = evaluatePassphraseStrength("Abc123!@Abc123!@Abc123!@");
  assertEquals(repeatedToken.score <= 2, true);
  assertEquals(repeatedToken.entropyBits < 64, true);
  assertEquals(repeatedToken.hints.some((h) => /repeat/i.test(h)), true);

  // Repeated common patterns must still emit the common-pattern hint
  const repeatedCommon = evaluatePassphraseStrength("qwerty!qwerty!qwerty!");
  assertEquals(repeatedCommon.score <= 2, true);
  assertEquals(
    repeatedCommon.hints.some((h) => /common dictionary words or predictable patterns/i.test(h)),
    true,
  );

  // Repeated block with trailing unmatched suffix normalizes to shortest repeating period
  const normalizedRepeat = evaluatePassphraseStrength("ababababXY");
  assertEquals(normalizedRepeat.score, 1);
  assertEquals(normalizedRepeat.hints.some((h) => /repeat/i.test(h)), true);

  // Very long single-char repetition runs in bounded time and remains Weak
  const started = performance.now();
  const longPeriod1 = evaluatePassphraseStrength("a".repeat(20_000));
  assertEquals(performance.now() - started < 200, true);
  assertEquals(longPeriod1.score, 1);
  assertEquals(longPeriod1.label, "Weak");
});
