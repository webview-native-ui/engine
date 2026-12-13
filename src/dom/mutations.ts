const addedMatch = (record: MutationRecord, selector: string): boolean => {
  for (const node of record.addedNodes) {
    // Named form controls can shadow nodeType as well as matches and querySelector.
    const type = node.nodeType;
    if (typeof type === 'number' && type !== Node.ELEMENT_NODE) continue;
    // A detached list may arrive as one wrapper. Probe only up to the
    // budget, without walking the entire subtree or trusting named fields.
    if (node.childNodes?.[maxLocalSearches]) return true;
    if (Element.prototype.matches.call(node, selector) || Element.prototype.querySelector.call(node, selector)) return true;
  }
  return false;
};

// Count before searching: a batch can include both an ancestor and every
// descendant added beneath it. Bound repeated subtree walks per observer.
const maxLocalSearches = 32;
export const additionsRequireScan = (records: MutationRecord[], selector: string): boolean => {
  let additions = 0;
  for (const record of records) {
    if (record.type !== 'childList') continue;
    additions += record.addedNodes.length;
    if (additions > maxLocalSearches) return true;
  }
  return additions > 0 && records.some((record) => record.type === 'childList' && addedMatch(record, selector));
};
