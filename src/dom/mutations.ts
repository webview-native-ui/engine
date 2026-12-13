// A parent query amortizes large sibling batches, but don't walk a large
// pre-existing tree to find a few new rows. Count only the nodes outside
// the insertion, stopping as soon as the search would exceed its budget.
const limitedRemainder = (record: MutationRecord, budget: number) => {
  const walker = document.createTreeWalker(record.target);
  if (record.previousSibling) {
    const first = record.addedNodes[0];
    for (let node = walker.nextNode(); node && node !== first; node = walker.nextNode()) {
      if (--budget < 0) return false;
    }
  }
  if (record.nextSibling) {
    // Mutation records retain siblings even after they move to another tree.
    if (record.nextSibling.parentNode !== record.target) return false;
    walker.currentNode = record.nextSibling;
    do {
      if (--budget < 0) return false;
    } while (walker.nextNode());
  }
  return true;
};

// A row can have a label and a text node. Allow a comparable amount
// of existing content, keeping the extra work linear in the batch.
const nodesPerRow = 3;
const batchSize = 64;

// Query only the changed subtree. A mutation batch can include both a new
// ancestor and every descendant subsequently inserted into it.
export const additionsRequireScan = (records: MutationRecord[], selector: string): boolean => {
  let searched: Element | undefined;
  let runEnd = 0;
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record.type !== 'childList') continue;
    if (searched && (searched === record.target || Node.prototype.contains.call(searched, record.target))) continue;
    const parent = record.target as Element;
    const added = record.addedNodes;
    if (!added.length) continue;
    const allNew = !record.previousSibling && !record.nextSibling;
    if (allNew && (added.length > 1 || records.length > 1)) {
      if (Element.prototype.querySelector.call(parent, selector)) return true;
      searched = parent;
      continue;
    }
    // Individual append calls produce separate records. Probe once at
    // the start of a run. A hit might be an existing target, so only a
    // negative parent query lets us skip checking the actual additions.
    if (i >= runEnd && (added.length >= batchSize || records.length - i >= batchSize)) {
      runEnd = i + 1;
      while (runEnd < records.length && records[runEnd].target === parent && records[runEnd].type === 'childList') runEnd++;
      const size = Math.max(added.length, runEnd - i);
      if (size >= batchSize && limitedRemainder(record, size * nodesPerRow) && !Element.prototype.querySelector.call(parent, selector)) {
        searched = parent;
        i = runEnd - 1;
        continue;
      }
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
