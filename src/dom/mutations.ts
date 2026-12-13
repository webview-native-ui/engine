// Query only the changed subtree. A mutation batch can include both a new
// ancestor and every descendant subsequently inserted into it.
export const additionsRequireScan = (records: MutationRecord[], selector: string): boolean => {
  let searched: Element | undefined;
  for (const record of records) {
    if (record.type !== 'childList') continue;
    if (searched && (searched === record.target || Node.prototype.contains.call(searched, record.target))) continue;
    const parent = record.target as Element;
    const added = record.addedNodes;
    if (!added.length) continue;
    // When all children are new, one local query is cheaper than a match
    // per sibling. Never expand the search to the rest of the document.
    if ((added.length > 1 || records.length > 1) && !record.previousSibling && !record.nextSibling) {
      if (Element.prototype.querySelector.call(parent, selector)) return true;
      searched = parent;
      continue;
    }
    for (const node of added) {
      // Named form controls can shadow nodeType, matches and querySelector.
      const type = node.nodeType;
      if (typeof type === 'number' && type !== Node.ELEMENT_NODE) continue;
      if (Element.prototype.matches.call(node, selector)) return true;
      const element = node as Element;
      if (element.firstElementChild) {
        if (Element.prototype.querySelector.call(element, selector)) return true;
        searched = element;
      }
    }
  }
  return false;
};
