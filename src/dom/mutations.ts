export const addedMatch = (record: MutationRecord, selector: string): boolean => {
  for (const node of record.addedNodes) {
    // Named form controls can shadow nodeType as well as matches and querySelector.
    const type = node.nodeType;
    if (typeof type === 'number' && type !== Node.ELEMENT_NODE) continue;
    if (Element.prototype.matches.call(node, selector) || Element.prototype.querySelector.call(node, selector)) return true;
  }
  return false;
};
