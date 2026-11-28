import type { Frame } from '../types.js';

// A plugin and the injected runtime may load separate copies of the Engine.
const key = Symbol.for('webview-native-ui-engine.snapshot-visible-area');
interface ClipState {
  images: Map<HTMLImageElement, string>;
  read?: () => Frame | undefined;
  frame: number;
}
type Host = HTMLElement & { [key]?: ClipState };

function refresh(host: Host, state: ClipState) {
  const win = host.ownerDocument.defaultView!;
  win.cancelAnimationFrame(state.frame);
  if (!state.images.size) {
    if (!state.read) delete host[key];
    return;
  }
  if (state.read) state.frame = win.requestAnimationFrame(() => refresh(host, state));
  const area = state.read?.();
  const hasArea = area && [area.x, area.y, area.width, area.height].every(Number.isFinite);
  for (const [image, previous] of state.images) {
    let inset = '';
    if (hasArea) {
      const box = image.getBoundingClientRect();
      const percent = (outside: number, size: number) => Math.min(100, Math.max(0, (100 * outside) / size));
      if (!box.width || !box.height || area.width <= 0 || area.height <= 0) inset = 'inset(100%)';
      else {
        const edges = [
          percent(area.y - box.top, box.height),
          percent(box.right - area.x - area.width, box.width),
          percent(box.bottom - area.y - area.height, box.height),
          percent(area.x - box.left, box.width),
        ];
        if (edges.some(Boolean)) inset = `inset(${edges.map((edge) => edge + '%').join(' ')})`;
      }
    }
    if (inset === previous) continue;
    state.images.set(image, inset);
    if (inset) image.style.setProperty('clip-path', inset, 'important');
    else image.style.removeProperty('clip-path');
  }
}

/** Clip this host's snapshot images to a dynamic viewport area, including during scrolling. */
export function bindSnapshotVisibleArea(element: HTMLElement, read: () => Frame | undefined): () => void {
  const host = element as Host;
  const state: ClipState = (host[key] ??= { images: new Map(), frame: 0 });
  const provider = () => {
    try {
      return read();
    } catch {
      // A transient app layout failure must not reveal pixels outside its requested area.
      return { x: 0, y: 0, width: 0, height: 0 };
    }
  };
  state.read = provider;
  refresh(host, state);
  return () => {
    if (state.read !== provider) return;
    delete state.read;
    refresh(host, state);
  };
}

export function attachSnapshotClip(element: HTMLElement, image: HTMLImageElement): () => void {
  const host = element as Host;
  const state: ClipState = (host[key] ??= { images: new Map(), frame: 0 });
  state.images.set(image, '');
  refresh(host, state);
  return () => {
    state.images.delete(image);
    image.style.removeProperty('clip-path');
    refresh(host, state);
  };
}
