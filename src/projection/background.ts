type Listener = (scrollOwner?: EventTarget) => void;
const backgrounds = new WeakMap<Document, ReturnType<typeof watch>>();

const projectionNode = (node: Node | null) =>
  node !== null &&
  (node.nodeType === Node.ELEMENT_NODE || node instanceof Element) &&
  !!Element.prototype.closest.call(
    node,
    '[data-native-ui-projection-node], style[data-native-ui-snapshot], style[data-native-ui-snapshot-base]',
  );

// All preinteraction surfaces in a document see the same background mutations.
function watch(doc: Document) {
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
        const nodes = [...record.addedNodes, ...record.removedNodes];
        return record.type !== 'childList' || !nodes.length || nodes.some((node) => !projectionNode(node));
      })
    )
      notify();
  });
  observer.observe(doc.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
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

export const observeBackground = (doc: Document, listener: Listener) => {
  const background = backgrounds.get(doc) ?? watch(doc);
  backgrounds.set(doc, background);
  background.listeners.add(listener);
  return () => {
    if (!background.listeners.delete(listener) || background.listeners.size) return;
    background.stop();
    backgrounds.delete(doc);
  };
};
