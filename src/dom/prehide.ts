export const prehiddenClass = 'native-ui-prehidden';
export const prehideRootClass = 'native-ui-prehide';
const prehideClasses = new Set([prehiddenClass, prehideRootClass]);
export const prehideOnlyMutation = (record: MutationRecord): boolean => {
  if (record.attributeName !== 'class' || record.oldValue === null) return false;
  const withoutPrehide = (value: string) =>
    value
      .split(/\s+/)
      .filter((name) => name && !prehideClasses.has(name))
      .join(' ');
  return withoutPrehide(record.oldValue) === withoutPrehide(Element.prototype.getAttribute.call(record.target, 'class') ?? '');
};
