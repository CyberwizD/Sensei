import test from "node:test";
import assert from "node:assert/strict";

import {
  contextSourceLabel,
  summarizeReadingContext,
} from "../extension/sidepanel/js/context-review.js";

test("context review summarizes transmitted text and image", () => {
  const summary = summarizeReadingContext({
    context: {
      source: "selection",
      title: "Lecture notes",
      url: "https://example.test/notes",
      selection: "selected",
      visibleText: "visible text",
      pageText: "whole page",
    },
    image: "data:image/jpeg;base64,abc",
    imageLabel: "Page snapshot",
  });

  assert.equal(summary.totalTextChars, 8 + 12 + 10);
  assert.equal(summary.previewText, "selected");
  assert.equal(summary.hasImage, true);
  assert.equal(summary.imageLabel, "Page snapshot");
});

test("context review limits text shown in the preview", () => {
  const summary = summarizeReadingContext({
    context: { source: "tab", pageText: "x".repeat(1500) },
  });

  assert.equal(summary.previewText.length, 1200);
  assert.equal(summary.previewTruncated, true);
  assert.equal(contextSourceLabel("window"), "Shared window frame");
});
