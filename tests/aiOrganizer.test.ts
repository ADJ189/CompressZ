import { assert, assertEquals } from "./assert.ts";
import {
  analyzeBatchForWorkflow,
  buildImageOptimalPlan,
  clearWorkflowMemory,
  getWorkflowInsights,
  recordWorkflowUse,
} from "../src/lib/aiOrganizer.ts";

function installMemoryStorage(): void {
  const map = new Map<string, string>();
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(k: string) {
      return map.get(k) ?? null;
    },
    key(i: number) {
      return Array.from(map.keys())[i] ?? null;
    },
    removeItem(k: string) {
      map.delete(k);
    },
    setItem(k: string, v: string) {
      map.set(k, v);
    },
  };
}

Deno.test("aiOrganizer: records anonymized tool frequencies and transitions", () => {
  installMemoryStorage();
  clearWorkflowMemory();

  recordWorkflowUse("/pdf-suite");
  recordWorkflowUse("/compress/pdf");
  recordWorkflowUse("/pdf-suite");
  recordWorkflowUse("/compress/pdf");
  recordWorkflowUse("/compress/images");

  const insights = getWorkflowInsights("/pdf-suite");
  assertEquals(insights.totalActions, 5);
  assertEquals(insights.frequentTools[0].route, "/pdf-suite");
  assertEquals(insights.nextToolSuggestions[0].route, "/compress/pdf");

  clearWorkflowMemory();
  assertEquals(getWorkflowInsights().totalActions, 0);
});

Deno.test("aiOrganizer: classifies screenshots vs high-res photos accurately", () => {
  const uiPlan = buildImageOptimalPlan({
    flatUiScore: 0.82,
    alphaRatio: 0.15,
    width: 1280,
    height: 720,
    fileCount: 1,
  });
  assertEquals(uiPlan.suggestedFormat, "png");
  assert(uiPlan.suggestedQuality! >= 85);

  const photoPlan = buildImageOptimalPlan({
    flatUiScore: 0.12,
    alphaRatio: 0,
    width: 4000,
    height: 3000,
    fileCount: 3,
  });
  assertEquals(photoPlan.suggestedFormat, "webp");
  assertEquals(photoPlan.suggestedQuality, 82);
  assertEquals(photoPlan.secondaryRoute, "/compress/images-to-pdf");
});

Deno.test("aiOrganizer: recommends appropriate pipeline for video/audio/svg files", async () => {
  const svgFile = new File(["<svg><circle cx='5' cy='5' r='3'/></svg>"], "icon.svg", {
    type: "image/svg+xml",
  });
  const svgPlan = await analyzeBatchForWorkflow([svgFile]);
  assertEquals(svgPlan?.tool, "images");

  const vidFile = new File([new Uint8Array([0, 0, 0, 24])], "clip.mp4", { type: "video/mp4" });
  const vidPlan = await analyzeBatchForWorkflow([vidFile]);
  assertEquals(vidPlan?.tool, "video");
});
