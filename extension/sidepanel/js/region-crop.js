export function imagePointFromClient(clientX, clientY, displayRect, imageWidth, imageHeight) {
  const width = Math.max(1, Number(displayRect?.width) || 1);
  const height = Math.max(1, Number(displayRect?.height) || 1);
  return {
    x: clamp(((clientX - displayRect.left) / width) * imageWidth, 0, imageWidth),
    y: clamp(((clientY - displayRect.top) / height) * imageHeight, 0, imageHeight),
  };
}

export function normalizeCropRect(start, end, bounds, minSize = 16) {
  if (!start || !end) return null;
  const maxWidth = Math.max(0, Number(bounds?.width) || 0);
  const maxHeight = Math.max(0, Number(bounds?.height) || 0);
  const left = clamp(Math.min(start.x, end.x), 0, maxWidth);
  const top = clamp(Math.min(start.y, end.y), 0, maxHeight);
  const right = clamp(Math.max(start.x, end.x), 0, maxWidth);
  const bottom = clamp(Math.max(start.y, end.y), 0, maxHeight);
  const width = right - left;
  const height = bottom - top;
  if (width < minSize || height < minSize) return null;
  return { x: left, y: top, width, height };
}

export function fitCropSize(width, height, maxWidth = 1440, maxHeight = 1200) {
  const sourceWidth = Math.max(1, Number(width) || 1);
  const sourceHeight = Math.max(1, Number(height) || 1);
  const scale = Math.min(1, maxWidth / sourceWidth, maxHeight / sourceHeight);
  return {
    width: Math.max(1, Math.round(sourceWidth * scale)),
    height: Math.max(1, Math.round(sourceHeight * scale)),
  };
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, Number(value) || 0));
}
