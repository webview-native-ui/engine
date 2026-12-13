// An open root can be attached without any mutation visible to the document.
// Share one low-frequency check for unresolved custom elements. Ordinary
// attribute and child-list changes still refresh the chain immediately.
const pending = new Map<Element, Set<() => void>>();
let timer: number | undefined;

function checkRoots() {
  for (const [host, listeners] of pending) {
    if (host.shadowRoot) {
      pending.delete(host);
      for (const notify of listeners) notify();
    }
  }
  stopIfIdle();
}

function stopIfIdle() {
  if (!pending.size && timer !== undefined) {
    window.clearInterval(timer);
    timer = undefined;
  }
}

export function watchShadowRoots(refresh: () => void) {
  const observer = new MutationObserver(refresh);
  const roots = new Set<ShadowRoot>();
  const waiting = new Set<HTMLElement>();
  return (ancestors: Set<HTMLElement>) => {
    for (const host of waiting) {
      if (ancestors.has(host) && !host.shadowRoot) continue;
      const listeners = pending.get(host);
      listeners?.delete(refresh);
      if (!listeners?.size) pending.delete(host);
      waiting.delete(host);
    }
    const next = new Set<ShadowRoot>();
    for (const host of ancestors) {
      const root = host.shadowRoot;
      if (root instanceof ShadowRoot) next.add(root);
      else if (!root && typeof host.localName === 'string' && host.localName.includes('-') && !waiting.has(host)) {
        const listeners = pending.get(host) ?? new Set<() => void>();
        listeners.add(refresh);
        pending.set(host, listeners);
        waiting.add(host);
      }
    }
    if (pending.size && timer === undefined) timer = window.setInterval(checkRoots, 100);
    stopIfIdle();
    if (roots.size === next.size && [...next].every((root) => roots.has(root))) return;
    observer.disconnect();
    roots.clear();
    for (const root of next) {
      roots.add(root);
      observer.observe(root, { childList: true, subtree: true, attributeFilter: ['name', 'slot'] });
    }
  };
}
