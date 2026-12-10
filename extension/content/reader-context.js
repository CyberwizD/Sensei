/**
 * Sensei — reader context content script.
 *
 * Extracts a bounded snapshot of the page the user is reading:
 *   - current selection (highest-signal context)
 *   - the paragraph/block under the selection or nearest the viewport center
 *   - text visible in the viewport
 *   - the main readable text of the document
 *   - lightweight metadata
 *
 * It is intentionally dependency-free and defensive: it must never throw
 * inside the host page, and it must never return an unbounded payload.
 */

(() => {
  const INSTALL_KEY = "__senseiReaderContextInstalled";
  if (globalThis[INSTALL_KEY]) return;
  globalThis[INSTALL_KEY] = true;

  const MAX_PAGE_TEXT = 10000;
  const MAX_VISIBLE_TEXT = 4500;
  const MAX_SELECTION = 4000;
  const MAX_FOCUSED_TEXT = 3000;
  const MAX_HEADINGS = 12;

  const SKIP_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "CANVAS", "IFRAME",
    "OBJECT", "EMBED", "VIDEO", "AUDIO", "NAV", "ASIDE", "FOOTER", "HEADER",
    "FORM", "BUTTON", "SELECT", "TEXTAREA", "INPUT", "OPTION", "DIALOG",
  ]);

  const SKIP_ROLES = new Set([
    "navigation", "banner", "contentinfo", "complementary", "search",
    "menu", "menubar", "dialog", "alertdialog", "toolbar",
  ]);

  const CONTENT_SELECTORS = [
    "article",
    "main",
    "[role='main']",
    ".markdown-body",
    ".markdown",
    ".md-content",
    ".docs-content",
    ".doc-content",
    ".article-content",
    ".article-body",
    ".post-content",
    ".entry-content",
    ".notion-page-content",
    "#content",
    "#main",
    ".content",
  ];

  const BLOCK_SELECTOR = [
    "p", "li", "h1", "h2", "h3", "h4", "h5", "h6", "pre", "blockquote",
    "td", "th", "dd", "dt", "figcaption", "div", "section", "article",
  ].join(",");

  const FOCUS_SELECTOR = [
    "p", "li", "blockquote", "pre", "figcaption", "td", "th", "dd", "dt",
    "h1", "h2", "h3", "h4", "h5", "h6",
  ].join(",");

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type !== "SENSEI_READ_CONTEXT") return;
    try {
      sendResponse(readContext());
    } catch (error) {
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  function readContext() {
    const url = location.href;
    const docKind = guessDocKind(url, document.contentType);
    const rawSelection = getSelectionText();
    const selection = normalizeText(rawSelection).slice(0, MAX_SELECTION);
    // Keep a source-preserving copy for explicit read-aloud requests. The
    // normalized selection remains the better input for explanations.
    const selectionVerbatim = rawSelection.slice(0, MAX_SELECTION);
    const focused = collectFocusedPassage();
    const visibleText = normalizeText(collectVisibleText()).slice(0, MAX_VISIBLE_TEXT);
    const main = pickMainElement();
    const pageText = truncateMiddle(normalizeText(safeInnerText(main)), MAX_PAGE_TEXT);

    return {
      ok: true,
      title: document.title || "",
      url,
      selection,
      selectionVerbatim,
      focusedText: focused.text,
      focusedVerbatim: focused.verbatim,
      focusKind: focused.kind,
      visibleText,
      pageText,
      docKind,
      headings: collectHeadings(),
      wordCount: pageText ? pageText.split(/\s+/).length : 0,
      truncated: pageText.length >= MAX_PAGE_TEXT,
      language: document.documentElement.lang || "",
    };
  }

  function getSelectionText() {
    try {
      const selection = window.getSelection();
      return selection ? selection.toString() : "";
    } catch {
      return "";
    }
  }

  function collectFocusedPassage() {
    const selectedBlock = selectedReadingBlock();
    if (selectedBlock) return passageFromElement(selectedBlock, "selection-block");
    if (!document.body) return emptyPassage();

    const viewportHeight = window.innerHeight || 800;
    const viewportCenter = viewportHeight / 2;
    let best = null;
    let bestScore = Number.POSITIVE_INFINITY;
    let candidates;

    try {
      candidates = document.querySelectorAll(FOCUS_SELECTOR);
    } catch {
      return emptyPassage();
    }

    for (const element of candidates) {
      if (!isReadableFocusElement(element)) continue;
      const rect = element.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > viewportHeight) continue;

      const textLength = normalizeText(safeInnerText(element)).length;
      if (textLength < 20) continue;

      const visibleTop = Math.max(0, rect.top);
      const visibleBottom = Math.min(viewportHeight, rect.bottom);
      const visibleCenter = (visibleTop + visibleBottom) / 2;
      const distance = Math.abs(visibleCenter - viewportCenter) / viewportHeight;
      const shortPenalty = textLength < 60 ? 0.3 : 0;
      const hugePenalty = rect.height > viewportHeight * 1.5 ? 0.35 : 0;
      const headingPenalty = /^H[1-6]$/.test(element.tagName) ? 0.2 : 0;
      const score = distance + shortPenalty + hugePenalty + headingPenalty;

      if (score < bestScore) {
        best = element;
        bestScore = score;
      }
    }

    return best ? passageFromElement(best, "viewport-center") : emptyPassage();
  }

  function selectedReadingBlock() {
    try {
      const selection = window.getSelection();
      const node = selection?.anchorNode;
      const element = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
      const block = element?.closest?.(FOCUS_SELECTOR);
      return block && isReadableFocusElement(block) ? block : null;
    } catch {
      return null;
    }
  }

  function isReadableFocusElement(element) {
    if (!isElementVisible(element)) return false;
    if (shouldSkip(element, new WeakMap())) return false;
    const style = getComputedStyle(element);
    return Number(style.opacity) !== 0;
  }

  function passageFromElement(element, kind) {
    const verbatim = safeInnerText(element).slice(0, MAX_FOCUSED_TEXT);
    return {
      text: normalizeText(verbatim).slice(0, MAX_FOCUSED_TEXT),
      verbatim,
      kind,
    };
  }

  function emptyPassage() {
    return { text: "", verbatim: "", kind: "none" };
  }

  function pickMainElement() {
    let best = null;
    let bestLength = 0;

    for (const selector of CONTENT_SELECTORS) {
      let elements;
      try {
        elements = document.querySelectorAll(selector);
      } catch {
        continue;
      }
      for (const element of elements) {
        if (!isElementVisible(element)) continue;
        const length = safeInnerText(element).trim().length;
        if (length > bestLength) {
          best = element;
          bestLength = length;
        }
      }
    }

    // A semantic content container usually beats the whole body, which drags
    // in navigation and cookie banners. Only fall back to body if needed.
    if (best && bestLength >= 200) return best;

    const bodyText = document.body ? safeInnerText(document.body).trim() : "";
    if (bodyText.length >= 200) return document.body;
    return best || document.body || document.documentElement;
  }

  function collectVisibleText() {
    if (!document.body) return "";
    const viewportHeight = window.innerHeight || 800;
    const topBound = viewportHeight * -0.35;
    const bottomBound = viewportHeight * 1.35;

    const groups = new Map();
    const skipCache = new WeakMap();
    const rectCache = new WeakMap();
    const blockCache = new WeakMap();

    let node;
    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT,
      null,
    );

    while ((node = walker.nextNode())) {
      const raw = node.nodeValue;
      if (!raw || !raw.trim()) continue;

      const parent = node.parentElement;
      if (!parent) continue;
      if (shouldSkip(parent, skipCache)) continue;

      let rect = rectCache.get(parent);
      if (!rect) {
        rect = parent.getBoundingClientRect();
        rectCache.set(parent, rect);
      }
      if (rect.width <= 1 || rect.height <= 1) continue;
      if (rect.bottom < topBound || rect.top > bottomBound) continue;

      const style = getComputedStyle(parent);
      if (style.display === "none" || style.visibility === "hidden") continue;
      if (Number(style.opacity) === 0) continue;

      let block = blockCache.get(parent);
      if (block === undefined) {
        block = parent.closest(BLOCK_SELECTOR) || parent;
        blockCache.set(parent, block);
      }

      const existing = groups.get(block);
      if (existing) {
        existing.push(raw);
      } else {
        groups.set(block, [raw]);
      }

      if (groups.size > 900) break; // safety valve for pathological pages
    }

    const parts = [];
    for (const texts of groups.values()) {
      const text = normalizeText(texts.join(" "));
      if (text) parts.push(text);
    }
    return parts.join("\n");
  }

  function shouldSkip(element, cache) {
    const cached = cache.get(element);
    if (cached !== undefined) return cached;

    let skip = false;
    let current = element;
    let depth = 0;

    while (current && current !== document.body && depth < 8) {
      const tag = current.tagName;
      if (SKIP_TAGS.has(tag)) {
        skip = true;
        break;
      }
      const role = current.getAttribute && current.getAttribute("role");
      if (role && SKIP_ROLES.has(role)) {
        skip = true;
        break;
      }
      if (current.getAttribute && current.getAttribute("aria-hidden") === "true") {
        skip = true;
        break;
      }
      if (current.isContentEditable) break; // docs editors are content
      current = current.parentElement;
      depth += 1;
    }

    cache.set(element, skip);
    return skip;
  }

  function isElementVisible(element) {
    if (!element || !element.getBoundingClientRect) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) return false;
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden";
  }

  function collectHeadings() {
    const headings = [];
    let elements;
    try {
      elements = document.querySelectorAll("h1, h2, h3");
    } catch {
      return headings;
    }
    for (const element of elements) {
      if (headings.length >= MAX_HEADINGS) break;
      if (!isElementVisible(element)) continue;
      const text = normalizeText(element.innerText || element.textContent || "");
      if (text && text.length <= 160) headings.push(text);
    }
    return headings;
  }

  function safeInnerText(element) {
    if (!element) return "";
    try {
      if (typeof element.innerText === "string" && element.innerText) {
        return element.innerText;
      }
      return element.textContent || "";
    } catch {
      return "";
    }
  }

  function normalizeText(input) {
    if (!input) return "";
    return String(input)
      .replace(/\u00a0/g, " ")
      .replace(/[\u200b-\u200d\ufeff]/g, "")
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => line.replace(/[ \t]+/g, " ").trim())
      .filter(Boolean)
      .join("\n")
      .trim();
  }

  function truncateMiddle(text, maxLength) {
    if (!text || text.length <= maxLength) return text || "";
    const headLength = Math.floor(maxLength * 0.65);
    const tailLength = Math.max(0, maxLength - headLength - 8);
    return `${text.slice(0, headLength)}\n[…]\n${text.slice(-tailLength)}`;
  }

  function guessDocKind(url, contentType) {
    const lower = String(url || "").toLowerCase();
    if (String(contentType || "").toLowerCase() === "application/pdf") return "pdf";
    if (/\.pdf(?:[?#]|$)/.test(lower)) return "pdf";
    if (/docs\.google\.com\/document\//.test(lower)) return "gdoc";
    if (/docs\.google\.com\/presentation\//.test(lower)) return "slides";
    if (/docs\.google\.com\/spreadsheets\//.test(lower)) return "sheet";
    if (/\.(pptx?|key)(?:[?#]|$)/.test(lower)) return "slides";
    if (/\.(docx?|rtf|odt)(?:[?#]|$)/.test(lower)) return "document";
    return "web";
  }
})();
