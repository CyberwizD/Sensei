export function summarizeReadingContext(collected = {}) {
  const context = collected.context || {};
  const selection = String(context.selection || "");
  const focusedText = String(context.focusedText || "");
  const visibleText = String(context.visibleText || "");
  const pageText = String(context.pageText || "");
  const previewText = selection || focusedText || visibleText || pageText;

  return {
    source: context.source || "none",
    title: context.title || "Untitled",
    url: context.url || "",
    selectionChars: selection.length,
    focusedChars: focusedText.length,
    visibleChars: visibleText.length,
    pageChars: pageText.length,
    totalTextChars: selection.length + focusedText.length + visibleText.length + pageText.length,
    hasImage: Boolean(collected.image),
    imageLabel: collected.imageLabel || "Attached frame",
    previewText: previewText.slice(0, 1200),
    previewTruncated: previewText.length > 1200,
  };
}

export function contextSourceLabel(source) {
  switch (source) {
    case "selection":
      return "Selected passage and page text";
    case "tab":
      return "Active page";
    case "window":
      return "Shared window frame";
    default:
      return "No readable context";
  }
}
