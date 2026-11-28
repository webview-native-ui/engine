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
    // Root overflow clips at the viewport, which was intersected above.
    const doc = element.ownerDocument;
    if (parent === doc.documentElement) continue;
    if (parent === doc.body && parent.parentElement === doc.documentElement) {
      const rootStyle = win.getComputedStyle(doc.documentElement);
      if (
        rootStyle.overflowX === 'visible' &&
        rootStyle.overflowY === 'visible' &&
        [rootStyle, style].every(
          (value) =>
            value.contain === 'none' &&
            (!value.containerType || value.containerType === 'normal') &&
            (!value.contentVisibility || value.contentVisibility === 'visible'),
        )
      )
        continue;
    }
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

/** Watch a set of hosts. Only DOM scroll forwards its event, so native scrollers can keep ownership of motion. */
export function observeProjectionLayout(win: Window, elements: Iterable<HTMLElement>, changed: (scroll?: Event) => void): () => void {
  const viewport = win.visualViewport;
  const invalidate = () => changed();
  const observer = new MutationObserver((records) => {
    if (records.some((record) => !record.attributeName?.startsWith('data-native-ui-'))) invalidate();
  });
  const observed = new Set<HTMLElement>();
  const roots = new Set<Window | ShadowRoot>([win]);
  for (const element of elements) {
    for (const node of [element, ...projectionAncestors(element)]) {
      if (observed.has(node)) continue;
      observed.add(node);
      observer.observe(node, { attributes: true });
      // Scroll events inside a shadow tree do not reach the window.
      const root = node.getRootNode();
      if (root instanceof ShadowRoot) roots.add(root);
    }
  }
  const onScroll = (event: Event) => changed(event);
  for (const root of roots) root.addEventListener('scroll', onScroll, true);
  win.addEventListener('resize', invalidate);
  viewport?.addEventListener('resize', invalidate);
  viewport?.addEventListener('scroll', invalidate);
  return () => {
    observer.disconnect();
    for (const root of roots) root.removeEventListener('scroll', onScroll, true);
    win.removeEventListener('resize', invalidate);
    viewport?.removeEventListener('resize', invalidate);
    viewport?.removeEventListener('scroll', invalidate);
  };
}
