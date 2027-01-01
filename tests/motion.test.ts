import { test } from "node:test";
import assert from "node:assert/strict";
import { revealStagger, popIn, pulse, progressTo } from "../src/lib/motion.ts";

test("motion: handles empty array and headless calls safely", () => {
  revealStagger([]);
  assert.deepStrictEqual(true, true);
});

test("motion: progressTo updates element width", () => {
  const el = { style: { width: "0%" } } as unknown as HTMLElement;
  progressTo(el, 55);
  assert.deepStrictEqual(el.style.width, "55%");

  // Clamping
  progressTo(el, 150);
  assert.deepStrictEqual(el.style.width, "100%");
  progressTo(el, -20);
  assert.deepStrictEqual(el.style.width, "0%");
});

test("motion: WAAPI animations trigger safely when mock animate provided", () => {
  let popAnimated = false;
  let pulseAnimated = false;

  const mockEl = {
    style: {},
    animate: (_keyframes: unknown, options: unknown) => {
      assert.ok(typeof options === "object");
      return {} as Animation;
    },
  } as unknown as HTMLElement;

  popIn({
    ...mockEl,
    animate: () => {
      popAnimated = true;
      return {} as Animation;
    },
  } as unknown as HTMLElement);

  pulse({
    ...mockEl,
    animate: () => {
      pulseAnimated = true;
      return {} as Animation;
    },
  } as unknown as HTMLElement);

  assert.ok(popAnimated, "popIn should call animate");
  assert.ok(pulseAnimated, "pulse should call animate");
});
