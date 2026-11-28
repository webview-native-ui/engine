import type { Frame } from '../types.js';
import { projectionAncestors } from './geometry.js';
import { getUnprojectedVisibility } from './visibility.js';

const intersectFrames = (a: Frame, b: Frame): Frame => {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x),
    height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y),
  };
};

export interface ProjectionFrameOptions {
  /** Reuse the viewport bounds already read by the renderer during this layout pass. */
  bounds?: Frame;
  /** Optional additional clip, in viewport CSS pixels. */
  visibleArea?: Frame;
  /** Native scrolling owns this ancestor and its outer clips. The result still uses viewport coordinates. */
  scrollOwner?: HTMLElement;
}

/** Measure an axis-aligned host and its visible client area, following slots and shadow hosts. */
export function measureProjectionFrame(
  element: HTMLElement,
  options: ProjectionFrameOptions = {},
): {
  frame: Frame;
  clip: Frame;
  visible: boolean;
} {
  const { x, y, width, height } = options.bounds ?? element.getBoundingClientRect();
  const frame = { x, y, width, height };
  const win = element.ownerDocument.defaultView;
  if (!win) return { frame, clip: { ...frame, width: 0, height: 0 }, visible: false };
  const viewport = win.visualViewport;
  let clip = options.scrollOwner
    ? frame
    : intersectFrames(frame, {
        x: viewport?.offsetLeft ?? 0,
        y: viewport?.offsetTop ?? 0,
        width: viewport?.width ?? win.innerWidth,
        height: viewport?.height ?? win.innerHeight,
      });
  const area = options.visibleArea;
  if (area && [area.x, area.y, area.width, area.height].every(Number.isFinite)) clip = intersectFrames(clip, area);
  let reachedScrollOwner = false;
  let transparent = false;
  for (const parent of projectionAncestors(element)) {
    const style = win.getComputedStyle(parent);
    if (style.opacity === '0') transparent = true;
    if (parent === options.scrollOwner) reachedScrollOwner = true;
    if (reachedScrollOwner) continue;
    const clipsX = /^(hidden|scroll|auto|clip)$/.test(style.overflowX || style.overflow);
    const clipsY = /^(hidden|scroll|auto|clip)$/.test(style.overflowY || style.overflow);
    if ((!clipsX && !clipsY) || style.display === 'contents') continue;
    const rect = parent.getBoundingClientRect();
    const scaleX = parent.offsetWidth ? rect.width / parent.offsetWidth : 1;
    const scaleY = parent.offsetHeight ? rect.height / parent.offsetHeight : 1;
    clip = intersectFrames(clip, {
      x: clipsX ? rect.left + parent.clientLeft * scaleX : clip.x,
      y: clipsY ? rect.top + parent.clientTop * scaleY : clip.y,
      width: clipsX ? parent.clientWidth * scaleX : clip.width,
      height: clipsY ? parent.clientHeight * scaleY : clip.height,
    });
  }
  const style = win.getComputedStyle(element);
  const visible =
    (!options.scrollOwner || reachedScrollOwner) &&
    !transparent &&
    element.isConnected &&
    clip.width > 0 &&
    clip.height > 0 &&
    style.display !== 'none' &&
    parseFloat(style.opacity) !== 0 &&
    (style.visibility === 'visible' || getUnprojectedVisibility(element) === 'visible');
  return { frame, clip, visible };
}

/** Observe author attributes that can change visibility or clipping without moving the host. */
export function observeProjectionStyles(elements: Iterable<HTMLElement>, changed: () => void): MutationObserver {
  const observer = new MutationObserver((records) => {
    if (records.some((record) => !record.attributeName?.startsWith('data-native-ui-'))) changed();
  });
  const observed = new Set<HTMLElement>();
  for (const element of elements) {
    for (const ancestor of [element, ...projectionAncestors(element)]) {
      if (!observed.has(ancestor)) {
        observed.add(ancestor);
        observer.observe(ancestor, { attributes: true });
      }
    }
  }
  return observer;
}

/** Invalidate viewport-relative clips when the layout or visual viewport moves or resizes. */
export function observeProjectionViewport(win: Window, changed: () => void): () => void {
  const viewport = win.visualViewport;
  // A visual viewport pan changes the clip even when native scrolling owns the content position.
  const invalidate = () => changed();
  win.addEventListener('resize', invalidate);
  viewport?.addEventListener('resize', invalidate);
  viewport?.addEventListener('scroll', invalidate);
  return () => {
    win.removeEventListener('resize', invalidate);
    viewport?.removeEventListener('resize', invalidate);
    viewport?.removeEventListener('scroll', invalidate);
  };
}
