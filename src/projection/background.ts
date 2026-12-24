import { prehideOnlyMutation } from '../dom/prehide.js';

type Listener = (scrollOwner?: EventTarget) => void;

const projectionSelector = '[data-native-ui-projection-node], style[data-native-ui-snapshot], style[data-native-ui-snapshot-base]';

function watch(doc: Document, selector: string, ignoreMutation?: (record: MutationRecord) => boolean) {
  const projectionNode = (node: Node | null) => {
    const element = node?.nodeType === Node.ELEMENT_NODE || node instanceof Element ? node : node?.parentElement;
    return !!element && !!Element.prototype.closest.call(element, selector);
  };
  const listeners = new Set<Listener>();
  const notify = (owner?: EventTarget) => {
    for (const listener of listeners) {
      try {
        listener(owner);
      } catch (error) {
        console.error('Native UI background listener failed', error);
      }
    }
  };
  const observer = new MutationObserver((records) => {
    if (
      records.some((record) => {
        if (projectionNode(record.target)) return false;
        if (record.type === 'attributes' && record.attributeName?.startsWith('data-native-ui-')) return false;
        if (ignoreMutation?.(record)) return false;
        const nodes = [...record.addedNodes, ...record.removedNodes];
        return record.type !== 'childList' || !nodes.length || nodes.some((node) => !projectionNode(node));
      })
    )
      notify();
  });
  observer.observe(doc.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeOldValue: !!ignoreMutation,
    characterData: true,
  });
  const changed = (event: Event) => {
    if (!projectionNode(event.target as Node | null)) notify(event.type === 'scroll' ? (event.target ?? undefined) : undefined);
  };
  doc.addEventListener('scroll', changed, true);
  doc.addEventListener('load', changed, true);
  return {
    listeners,
    stop() {
      observer.disconnect();
      doc.removeEventListener('scroll', changed, true);
      doc.removeEventListener('load', changed, true);
    },
  };
}

// Share one watcher per document across surfaces with the same renderer policy.
const createBackgroundObserver = (proxySelector?: string, ignoreMutation?: (record: MutationRecord) => boolean) => {
  const backgrounds = new WeakMap<Document, ReturnType<typeof watch>>();
  const selector = proxySelector ? `${projectionSelector}, ${proxySelector}` : projectionSelector;
  return (doc: Document, listener: Listener) => {
    const background = backgrounds.get(doc) ?? watch(doc, selector, ignoreMutation);
    backgrounds.set(doc, background);
    background.listeners.add(listener);
    return () => {
      if (!background.listeners.delete(listener) || background.listeners.size) return;
      background.stop();
      backgrounds.delete(doc);
    };
  };
};
export const observeBackground = createBackgroundObserver();
// Capacitor 9.0.1 owns its controls adapter and calls the surface API directly.
export const observeNativeUIBackground = createBackgroundObserver('.ion-cloned-element, [data-native-ui-proxy]', prehideOnlyMutation);
