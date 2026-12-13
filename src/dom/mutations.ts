export const addedMatch = (record: MutationRecord, selector: string): boolean => {
  for (const node of record.addedNodes) {
    if (node.nodeType !== 1) continue;
    // Named form controls can shadow methods on the element itself.
    if (Element.prototype.matches.call(node, selector) || Element.prototype.querySelector.call(node, selector)) return true;
  }
  return false;
};
