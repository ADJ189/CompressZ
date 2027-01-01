import { test } from "node:test";
import assert from "node:assert/strict";
import { installMemoryStorage } from "./assert.ts";
import {
  analyzeBatchForWorkflow,
  buildImageOptimalPlan,
  clearWorkflowMemory,
  getWorkflowInsights,
  recordWorkflowUse,
} from "../src/lib/aiOrganizer.ts";

test("aiOrganizer: records anonymized tool frequencies and transitions", () => {
  installMemoryStorage();
  clearWorkflowMemory();

  recordWorkflowUse("/pdf-suite");
  recordWorkflowUse("/compress/pdf");
  recordWorkflowUse("/pdf-suite");
  recordWorkflowUse("/compress/pdf");
  recordWorkflowUse("/compress/images");

  const insights = getWorkflowInsights("/pdf-suite");
  assert.deepStrictEqual(insights.totalActions, 5);
  assert.deepStrictEqual(insights.frequentTools[0].route, "/pdf-suite");
  assert.deepStrictEqual(insights.nextToolSuggestions[0].route, "/compress/pdf");

  clearWorkflowMemory();
  assert.deepStrictEqual(getWorkflowInsights().totalActions, 0);
});

test("aiOrganizer: classifies screenshots vs high-res photos accurately", () => {
  const uiPlan = buildImageOptimalPlan({
    flatUiScore: 0.82,
    alphaRatio: 0.15,
    width: 1280,
    height: 720,
    fileCount: 1,
  });
  assert.deepStrictEqual(uiPlan.suggestedFormat, "png");
  assert.ok(uiPlan.suggestedQuality! >= 85);

  const photoPlan = buildImageOptimalPlan({
    flatUiScore: 0.12,
    alphaRatio: 0,
    width: 4000,
    height: 3000,
    fileCount: 3,
  });
  assert.deepStrictEqual(photoPlan.suggestedFormat, "webp");
  assert.deepStrictEqual(photoPlan.suggestedQuality, 82);
  assert.deepStrictEqual(photoPlan.secondaryRoute, "/compress/images-to-pdf");
});

test("aiOrganizer: recommends appropriate pipeline for video/audio/svg files", async () => {
  const svgFile = new File(["<svg><circle cx='5' cy='5' r='3'/></svg>"], "icon.svg", {
    type: "image/svg+xml",
  });
  const svgPlan = await analyzeBatchForWorkflow([svgFile]);
  assert.deepStrictEqual(svgPlan?.tool, "images");

  const vidFile = new File([new Uint8Array([0, 0, 0, 24])], "clip.mp4", { type: "video/mp4" });
  const vidPlan = await analyzeBatchForWorkflow([vidFile]);
  assert.deepStrictEqual(vidPlan?.tool, "video");
});
