import { getUnprojectedVisibility } from '../dom/visibility.js';

import { enableSupportIonicOverlays } from '../ionic.js';
import { getProjectionState } from './shared/covered-source.js';
import { controlSelected } from './shared/control-options.js';
import { createCrossfade, fadeMarker } from './shared/crossfade.js';
import { tabWidthMeasuring } from './shared/tab-bar-width.js';
import {
  alignVerticalBarClone,
  verticalBarFrame,
  placeModalRailTarget,
  removeEmptyModalRailSlot,
} from './shared/vertical-bars-geometry.js';
import { createVerticalBarsWebSearch, searchProjectionClass } from './vertical-bars-web-search.js';
import { inVerticalBarsSurface, topModal, modalPreparing, modalPresentation } from './shared/modal.js';
import type { NativeUIRuntimeHandle, NativeUIOptions, NativeUIStatus } from './definitions.js';
import { VERTICAL_BARS_TRANSITION_CANCELED } from '../integration/index.js';
import {
  activateProjectedElement,
  createPageProjectionState,
  verticalBarsActionCandidate,
  verticalBarsBackCandidate,
  verticalBarsEnteringPage,
  verticalBarsToolbarActions,
  isExcluded,
  isNativeUIDisabled,
  isVerticalBarsToolbarGroup,
  preferredVerticalBarsBack,
  verticalBarsOwned,
  marker,
  syncToolbarText,
  toolbarTextMarker,
  prehideOnlyMutation,
  prehiddenClass,
  unprojected,
  withoutPrehide,
} from './shared/dom.js';

const backProjectionClass = 'ios-theme-vertical-bars-back-button-projection';
const toolbarProjectionClass = 'ios-theme-vertical-bars-toolbar-projection';
const readyClass = 'ios-theme-vertical-bars-toolbar-ready';
const toolbarControlSize = 48;
const toolbarItemGap = 4;
const toolbarControlGap = 12;
const toolbarGroupHeight = (count: number) => count * toolbarControlSize + Math.max(0, count - 1) * toolbarItemGap;

interface ToolbarProjection {
  source: HTMLElement;
  root: HTMLElement;
  projection: HTMLElement;
  actions: { source: HTMLElement; projection: HTMLElement; previousAriaHidden: string | null | undefined }[];
}

interface BackProjection {
  source: HTMLIonBackButtonElement;
  projection: HTMLIonBackButtonElement;
  root: HTMLElement;
  previousAriaHidden: string | null | undefined;
}

interface ToolbarSource {
  group: HTMLElement;
  actions: HTMLElement[];
}

export const createVerticalBarsWebProjection = (
  doc: Document,
  options: NativeUIOptions,
  enabled: () => boolean = () => true,
  suppressed: () => boolean = () => false,
): NativeUIRuntimeHandle => {
  const projectionState = getProjectionState(doc);
  const { isProjectionMutation, sourcesChangedEvent, targetsChangedEvent } = projectionState;
  const win = doc.defaultView!;
  const crossfade = createCrossfade(win);
  let incomingInstant: boolean | undefined;
  const toolbarEnabled = options.ionic?.auto !== false;
  let root: HTMLElement | undefined;
  let backProjections: BackProjection[] = [];
  let toolbarProjections: ToolbarProjection[] = [];
  let suspended = 0;
  let stopped = false;
  let frame = 0;
  let updates = 0;
  let observingVerticalBars = false;
  const pageProjection = createPageProjectionState();
  let sourceObserver: MutationObserver | undefined;
  let waiters: (() => void)[] = [];
  const listeners = new AbortController();
  const verticalBarsRoot = () => doc.querySelector<HTMLElement>('ion-app.ios-theme-vertical-bars');
  const surfaceOf = (element: Element) => element.closest<HTMLElement>('ion-modal') ?? verticalBarsRoot()!;
  const hasNativeSources = () =>
    projectionState.snapshotsEnabled && !!doc.querySelector('[data-native-ui-vertical-bars], [data-native-ui-vertical-bars-member]');
  const needsImageTarget = (element: Element) => {
    const modal = element.closest('ion-modal');
    // Preparing hidden proxy DOM inside an animating Ionic sheet can rewind its
    // compositor animation. Native owns entry; prepare the image target at DidPresent.
    if (modal && (modalPreparing(modal) || modalPresentation(modal))) return false;
    return (
      (projectionState.snapshotsEnabled &&
        (element.matches('[data-native-ui-vertical-bars], [data-native-ui-vertical-bars-member]') ||
          !!element.querySelector('[data-native-ui-vertical-bars], [data-native-ui-vertical-bars-member]'))) ||
      [...projectionState.preparedOwners].some((owner) => owner === element || owner.contains(element) || element.contains(owner))
    );
  };
  // Native images and covered backgrounds use inert visual targets, not interactive Web fallback.
  const needsInertTarget = (element: Element) =>
    projectionState.hasImageHandoff(element as HTMLElement) ||
    needsImageTarget(element) ||
    (!!topModal(doc) && surfaceOf(element) !== topModal(doc));
  const projectedSources = () =>
    [
      ...Array.from(doc.querySelectorAll<HTMLElement>('[data-native-ui-vertical-bars], [data-native-ui-vertical-bars-member]')),
      ...projectionState.owners,
      ...projectionState.preparedOwners,
      ...backProjections.map(({ source }) => source),
      search.source,
      ...toolbarProjections.flatMap(({ actions }) => actions.map(({ source }) => source)),
    ].filter((source): source is HTMLElement => !!source);
  const isRendered = (element: HTMLElement) =>
    withoutPrehide(element, () => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return (
        element.isConnected &&
        style.display !== 'none' &&
        (style.visibility === 'visible' || getUnprojectedVisibility(element) === 'visible') &&
        rect.width > 0 &&
        rect.height > 0
      );
    });
  const search = createVerticalBarsWebSearch(
    doc,
    (element) =>
      options.ionic?.auto !== false &&
      controlSelected(element, options, 'tabs', true) &&
      !!verticalBarsRoot()?.contains(element) &&
      (!options.root || options.root.contains(element)) &&
      !element.closest('[data-native-ui-placement="element"]') &&
      inVerticalBarsSurface(element) &&
      !isExcluded(element, verticalBarsEnteringPage(element)) &&
      !isNativeUIDisabled(element) &&
      !pageProjection.isDeparted(element) &&
      isRendered(element),
    () => {
      void schedule();
    },
  );
  const inEligibleToolbar = (element: HTMLElement) =>
    !!verticalBarsRoot()?.contains(element) &&
    (!options.root || options.root.contains(element)) &&
    !element.closest('[data-native-ui-placement="element"]') &&
    (inVerticalBarsSurface(element) || needsInertTarget(element)) &&
    verticalBarsActionCandidate(element) &&
    !isExcluded(element, verticalBarsEnteringPage(element)) &&
    (!pageProjection.isDeparted(element) || projectionState.hasImageHandoff(element));
  const isEligibleBack = (element: HTMLIonBackButtonElement) =>
    !!verticalBarsRoot()?.contains(element) &&
    (!options.root || options.root.contains(element)) &&
    !element.closest('[data-native-ui-placement="element"]') &&
    verticalBarsOwned(element) &&
    verticalBarsBackCandidate(element) &&
    !isExcluded(element, verticalBarsEnteringPage(element)) &&
    (!pageProjection.isDeparted(element) || projectionState.hasImageHandoff(element)) &&
    unprojected(projectedSources(), () => isRendered(element));
  const findBack = (surface = topModal(doc) ?? verticalBarsRoot()) => {
    const candidates = Array.from(doc.querySelectorAll<HTMLIonBackButtonElement>(`ion-back-button:not(.${backProjectionClass})`)).filter(
      (element) => surfaceOf(element) === surface && isEligibleBack(element),
    );
    return preferredVerticalBarsBack(candidates, doc);
  };
  const findToolbarGroups = () => {
    const candidates = Array.from(doc.querySelectorAll<HTMLIonButtonsElement>(`ion-buttons:not(.${toolbarProjectionClass})`)).flatMap(
      (group): ToolbarSource[] => {
        const actions = verticalBarsToolbarActions(group).filter((action) => unprojected(projectedSources(), () => isRendered(action)));
        if (!actions.length) return [];
        if (!isVerticalBarsToolbarGroup(group)) return actions.filter(inEligibleToolbar).map((action) => ({ group, actions: [action] }));
        return inEligibleToolbar(group) && unprojected(projectedSources(), () => isRendered(group)) ? [{ group, actions }] : [];
      },
    );
    for (const action of Array.from(doc.querySelectorAll<HTMLElement>('ion-button, ion-menu-button'))) {
      if (action.closest('ion-buttons') || !verticalBarsOwned(action) || !inEligibleToolbar(action)) continue;
      if (unprojected(projectedSources(), () => isRendered(action))) candidates.push({ group: action, actions: [action] });
    }
    if (!candidates.length) return [];
    const pages = new Map(Array.from(doc.querySelectorAll('.ion-page'), (page, index) => [page, index]));
    const pageOrder = (element: Element) => pages.get(element.closest('.ion-page')!) ?? -1;
    const highestPages = new Map<HTMLElement, number>();
    for (const { group } of candidates) {
      const surface = surfaceOf(group);
      highestPages.set(surface, Math.max(highestPages.get(surface) ?? -1, pageOrder(group)));
    }
    return candidates.filter(
      ({ group }) => (enabled() || needsInertTarget(group)) && pageOrder(group) === highestPages.get(surfaceOf(group)),
    );
  };
  const isCurrentToolbarAction = (source: HTMLElement) =>
    inVerticalBarsSurface(source) && findToolbarGroups().some(({ actions }) => actions.includes(source));
  const nativeOwned = projectionState.nativeOwns;
  const forgetStoppedTarget = (source: HTMLElement, target: HTMLElement) => {
    if (stopped && projectionState.getTarget(source) === target) projectionState.deleteTarget(source);
  };
  const restore = (retire?: (surface: HTMLElement) => void, retained = new Set<BackProjection | ToolbarProjection>()) => {
    search.restore(retire);
    const surfaces = new Set([...backProjections, ...toolbarProjections].map(({ root }) => root));
    for (const current of backProjections) {
      if (retained.has(current)) continue;
      const { source, projection, root: surface, previousAriaHidden } = current;
      forgetStoppedTarget(source, projection);
      surface.classList.remove(readyClass);
      if (retire) retire(projection);
      else projection.remove();
      if (!nativeOwned(source)) {
        source.removeAttribute(marker);
        if (previousAriaHidden === null) source.removeAttribute('aria-hidden');
        else if (previousAriaHidden !== undefined) source.setAttribute('aria-hidden', previousAriaHidden);
      }
      source.dispatchEvent(new CustomEvent('nativeUIChange'));
    }
    backProjections = backProjections.filter((current) => retained.has(current));
    for (const current of toolbarProjections) {
      if (retained.has(current)) continue;
      const { source: group, projection, actions, root: surface } = current;
      forgetStoppedTarget(group, projection);
      surface.classList.remove(readyClass);
      if (retire) retire(projection);
      else projection.remove();
      for (const { source, projection: target, previousAriaHidden } of actions) {
        forgetStoppedTarget(source, target);
        if (!nativeOwned(source)) {
          source.removeAttribute(marker);
          if (previousAriaHidden === null) source.removeAttribute('aria-hidden');
          else if (previousAriaHidden !== undefined) source.setAttribute('aria-hidden', previousAriaHidden);
        }
        source.dispatchEvent(new CustomEvent('nativeUIChange'));
      }
    }
    toolbarProjections = toolbarProjections.filter((current) => retained.has(current));
    surfaces.forEach(removeEmptyModalRailSlot);
    sourceObserver?.disconnect();
    sourceObserver = undefined;
    root?.classList.remove(readyClass);
    root = undefined;
  };
  const copyAttributes = (target: HTMLElement, original: HTMLElement) => {
    for (const name of ['id', 'slot', marker, 'aria-hidden']) target.removeAttribute(name);
    for (const attribute of Array.from(target.attributes))
      if (
        !['class', marker, fadeMarker, 'data-native-ui-proxy-prepared'].includes(attribute.name) &&
        !attribute.name.startsWith('data-native-ui-snapshot') &&
        !original.hasAttribute(attribute.name)
      )
        target.removeAttribute(attribute.name);
    for (const attribute of Array.from(original.attributes))
      if (!['id', 'slot', marker, 'aria-hidden'].includes(attribute.name) && !attribute.name.startsWith('data-native-ui-snapshot'))
        target.setAttribute(attribute.name, attribute.value);
    target.classList.remove(prehiddenClass);
    // Establish ownership before insertion/layout: glass can sample even a single Web paint.
    const group = original.closest<HTMLElement>('ion-buttons');
    target.toggleAttribute(
      'data-native-ui-proxy-prepared',
      needsImageTarget(original) || nativeOwned(original) || !!(group && nativeOwned(group)) || projectionState.hasImageHandoff(original),
    );
  };
  const syncBack = (target: HTMLIonBackButtonElement, original: HTMLIonBackButtonElement, surface: HTMLElement) => {
    copyAttributes(target, original);
    target.classList.add(backProjectionClass, 'ion-cloned-element');
    target.disabled = original.disabled;
    target.defaultHref = original.defaultHref;
    target.icon = original.icon;
    target.color = original.color;
    target.mode = original.mode;
    target.text = '';
    alignVerticalBarClone(target, original, surface);
  };
  const actionContents = new WeakMap<HTMLElement, string>();
  const actionBadges = new WeakMap<HTMLElement, string>();
  const syncAction = (target: HTMLElement, original: HTMLElement) => {
    copyAttributes(target, original);
    target.classList.add('ios-theme-vertical-bars-toolbar-action', 'ion-cloned-element');
    const label =
      original.getAttribute('aria-label') ??
      original.shadowRoot?.querySelector('[part~=native]')?.getAttribute('aria-label') ??
      original.textContent?.trim();
    if (label) target.setAttribute('aria-label', label);
    if ('disabled' in original) (target as HTMLIonButtonElement).disabled = (original as HTMLIonButtonElement).disabled;
    if (original.matches('ion-button')) {
      const icon = original.querySelector<HTMLElement>('ion-icon, svg');
      const badge = original.querySelector<HTMLElement>(':scope > ion-badge');
      const text =
        Array.from(original.childNodes)
          .filter((node) => node !== badge)
          .map((node) => node.textContent ?? '')
          .join('')
          .trim() ||
        label ||
        '';
      // Source hiding belongs to projection ownership, not the badge's own visibility.
      const badgeStyle = badge
        ? unprojected(projectedSources(), () =>
            withoutPrehide(badge, () => {
              const style = win.getComputedStyle(badge);
              return {
                backgroundColor: style.backgroundColor,
                color: style.color,
                display: style.display,
                visibility: style.visibility,
                opacity: style.opacity,
                overlay: style.position === 'absolute',
              };
            }),
          )
        : undefined;
      const content = icon ? `icon:${icon.outerHTML}` : `text:${text}`;
      const badgeContent = JSON.stringify([badge?.outerHTML, badgeStyle]);
      const changedContent = actionContents.get(target) !== content;
      if (changedContent) {
        const clonedIcon = icon?.cloneNode(true) as HTMLElement | undefined;
        clonedIcon?.setAttribute('slot', 'icon-only');
        target.replaceChildren(...(clonedIcon ? [clonedIcon] : [document.createTextNode(text)]));
      }
      if (changedContent || actionBadges.get(target) !== badgeContent) {
        target.querySelector(':scope > ion-badge')?.remove();
        const clonedBadge = badge?.cloneNode(true) as HTMLElement | undefined;
        if (clonedBadge && badgeStyle) {
          clonedBadge.removeAttribute('id');
          const { overlay, ...style } = badgeStyle;
          clonedBadge.toggleAttribute('data-native-ui-badge-overlay', overlay);
          Object.assign(clonedBadge.style, style);
          target.append(clonedBadge);
        }
        actionBadges.set(target, badgeContent);
      }
      actionContents.set(target, content);
    }
  };
  const sameToolbar = (current: ToolbarProjection, { group, actions }: ToolbarSource) =>
    group === current.source &&
    surfaceOf(group) === current.root &&
    actions.length === current.actions.length &&
    actions.every((action, index) => action === current.actions[index].source);
  const sameSources = (backs: HTMLIonBackButtonElement[], groups: ToolbarSource[]) =>
    backs.length === backProjections.length &&
    backs.every((source, index) => source === backProjections[index].source && surfaceOf(source) === backProjections[index].root) &&
    groups.length === toolbarProjections.length &&
    groups.every((group, index) => sameToolbar(toolbarProjections[index], group));
  // Ionic can retain aria-hidden inherited during hydration; inert alone tracks coverage without that sticky state.
  const syncExisting = () => {
    for (const { source, projection, root: surface } of backProjections) {
      if (!surface.classList.contains(readyClass)) surface.classList.add(readyClass);
      if (projectionState.imageVisible(source)) {
        projection.inert = true;
        continue;
      }
      syncBack(projection, source, surface);
      projection.inert = needsInertTarget(source);
      placeModalRailTarget(projection, surface);
    }
    const offsets = new Map<HTMLElement, number>();
    for (const { projection, source, actions, root: surface } of toolbarProjections) {
      if (!surface.classList.contains(readyClass)) surface.classList.add(readyClass);
      const topOffset = offsets.get(surface) ?? (findBack(surface) ? toolbarControlSize + toolbarControlGap : 0);
      if (projectionState.imageVisible(source) || actions.some((action) => projectionState.imageVisible(action.source))) {
        projection.inert = true;
        offsets.set(surface, topOffset + toolbarGroupHeight(actions.length) + toolbarControlGap);
        continue;
      }
      if (actions.length === 1 && !projection.matches('ion-buttons')) syncAction(projection, actions[0].source);
      else copyAttributes(projection, source);
      projection.classList.add(toolbarProjectionClass, 'ion-cloned-element');
      projection.style.setProperty('--ios-theme-vertical-bars-toolbar-offset', `${topOffset}px`);
      // Preserve appearance without bypassing the modal's input/focus boundary.
      projection.inert = needsInertTarget(source);
      if (projection.matches('ion-buttons')) actions.forEach(({ source: action, projection: clone }) => syncAction(clone, action));
      const frames = actions.map(({ source }) => verticalBarFrame(source));
      if (frames.every((frame) => !!frame)) {
        if (actions.length === 1) alignVerticalBarClone(projection, actions[0].source, surface);
        else {
          const left = Math.min(...frames.map((frame) => frame!.x));
          const top = Math.min(...frames.map((frame) => frame!.y));
          const right = Math.max(...frames.map((frame) => frame!.x + frame!.width));
          const bottom = Math.max(...frames.map((frame) => frame!.y + frame!.height));
          const origin = surface.getBoundingClientRect();
          Object.assign(projection.style, {
            left: `${left - origin.left}px`,
            top: `${top - origin.top}px`,
            right: 'auto',
            bottom: 'auto',
            width: `${right - left}px`,
            height: `${bottom - top}px`,
            padding: '0',
            boxSizing: 'border-box',
          });
          actions.forEach(({ source, projection: clone }) => alignVerticalBarClone(clone, source, projection));
        }
      }
      placeModalRailTarget(projection, surface);
      offsets.set(surface, topOffset + toolbarGroupHeight(actions.length) + toolbarControlGap);
    }
  };
  const project = (nextBacks: HTMLIonBackButtonElement[], groups: ToolbarSource[]) => {
    root = topModal(doc) ?? verticalBarsRoot()!;
    let topOffset = 0;
    for (const source of nextBacks) {
      const surface = surfaceOf(source);
      if (surface === root) topOffset = toolbarControlSize + toolbarControlGap;
      if (backProjections.some((current) => current.source === source)) continue;
      const previousAriaHidden = nativeOwned(source) && source.hasAttribute(marker) ? undefined : source.getAttribute('aria-hidden');
      const projection = source.cloneNode(false) as HTMLIonBackButtonElement;
      syncBack(projection, source, surface);
      projection.addEventListener(
        'click',
        (event) => {
          event.preventDefault();
          event.stopImmediatePropagation();
          if (inVerticalBarsSurface(source) && source === findBack()) activateProjectedElement(source);
        },
        { capture: true },
      );
      projectionState.setTarget(source, projection);
      surface.append(projection);
      backProjections.push({ source, projection, root: surface, previousAriaHidden });
      source.setAttribute(marker, '');
      source.setAttribute('aria-hidden', 'true');
      source.dispatchEvent(new CustomEvent('nativeUIChange'));
      if (surface === root) topOffset = toolbarControlSize + toolbarControlGap;
    }
    for (const { group, actions: sources } of groups) {
      if (toolbarProjections.some((current) => sameToolbar(current, { group, actions: sources }))) {
        topOffset += toolbarGroupHeight(sources.length) + toolbarControlGap;
        continue;
      }
      const projection = (sources.length === 1 ? sources[0] : group).cloneNode(false) as HTMLElement;
      if (sources.length === 1) syncAction(projection, sources[0]);
      else copyAttributes(projection, group);
      projection.classList.add(toolbarProjectionClass, 'ion-cloned-element');
      projection.style.setProperty('--ios-theme-vertical-bars-toolbar-offset', `${topOffset}px`);
      const actions = sources.map((source) => {
        const clone = sources.length === 1 ? projection : (source.cloneNode(false) as HTMLElement);
        if (sources.length > 1) syncAction(clone, source);
        clone.addEventListener(
          'click',
          (event) => {
            event.preventDefault();
            event.stopImmediatePropagation();
            if (isCurrentToolbarAction(source)) activateProjectedElement(source);
          },
          { capture: true },
        );
        if (sources.length > 1) projection.append(clone);
        projectionState.setTarget(source, clone);
        const previousAriaHidden = nativeOwned(source) && source.hasAttribute(marker) ? undefined : source.getAttribute('aria-hidden');
        source.setAttribute(marker, '');
        source.setAttribute('aria-hidden', 'true');
        source.dispatchEvent(new CustomEvent('nativeUIChange'));
        return { source, projection: clone, previousAriaHidden };
      });
      const surface = surfaceOf(group);
      projectionState.setTarget(group, projection);
      surface.append(projection);
      toolbarProjections.push({ source: group, root: surface, projection, actions });
      topOffset += toolbarGroupHeight(actions.length) + toolbarControlGap;
    }
    backProjections.sort((a, b) => nextBacks.indexOf(a.source) - nextBacks.indexOf(b.source));
    toolbarProjections.sort(
      (a, b) => groups.findIndex((group) => sameToolbar(a, group)) - groups.findIndex((group) => sameToolbar(b, group)),
    );
    syncExisting();
    if (nextBacks.length || toolbarProjections.length) root.classList.add(readyClass);
    sourceObserver = new MutationObserver((records) => {
      if (
        records.some(
          (record) =>
            record.type !== 'attributes' || (![marker, 'aria-hidden'].includes(record.attributeName ?? '') && !prehideOnlyMutation(record)),
        )
      )
        void schedule();
    });
    for (const back of nextBacks)
      if (back.shadowRoot)
        sourceObserver.observe(back.shadowRoot, { subtree: true, childList: true, attributes: true, attributeOldValue: true });
    for (const { group } of groups)
      sourceObserver.observe(group, { subtree: true, childList: true, attributes: true, attributeOldValue: true });
  };
  const reveal = () => {
    if (incomingInstant === undefined) return;
    for (const surface of [
      ...backProjections.map(({ projection }) => projection),
      ...toolbarProjections.map(({ projection }) => projection),
      search.surface,
    ])
      if (surface) crossfade.play(surface, false, incomingInstant);
    incomingInstant = undefined;
  };
  const performUpdate = () => {
    frame = 0;
    syncToolbarText(doc);
    const currentRoot = verticalBarsRoot();
    if (observingVerticalBars !== !!currentRoot) {
      observingVerticalBars = !!currentRoot;
      observer.disconnect();
      observer.observe(doc.documentElement, {
        subtree: true,
        childList: true,
        characterData: observingVerticalBars,
        attributes: true,
        attributeOldValue: true,
        attributeFilter: observingVerticalBars ? undefined : ['class'],
      });
    }
    // Forced cleanup (suspend/stop/disable) still applies mid-epoch; normal
    // ownership release below is what the suppression must hold.
    if (stopped || suspended || options.verticalBars?.enabled === false || !currentRoot) return restore();
    if (suppressed()) {
      // The navigation epoch owns the rail; the Web fallback neither acquires
      // nor releases ownership mid-epoch, it only keeps existing clones in sync.
      syncExisting();
      reveal();
      return;
    }
    if (!enabled() && !topModal(doc) && !projectionState.owners.length && !projectionState.preparedOwners.length && !hasNativeSources())
      return restore();
    const surfaces = new Set(
      Array.from(doc.querySelectorAll<HTMLIonBackButtonElement>(`ion-back-button:not(.${backProjectionClass})`)).map(surfaceOf),
    );
    const nextBacks = toolbarEnabled
      ? [...surfaces]
          .map((surface) => findBack(surface))
          .filter((back): back is HTMLIonBackButtonElement => !!back && (enabled() || needsInertTarget(back)))
      : [];
    const groups = toolbarEnabled ? findToolbarGroups() : [];
    const projectionRoot = topModal(doc) ?? currentRoot;
    if (enabled()) search.update(projectionRoot);
    else search.restore();
    if (!nextBacks.length && !groups.length && !search.source) return restore();
    if (root && sameSources(nextBacks, groups)) {
      syncExisting();
      reveal();
      return;
    }
    // Image scopes retain their DOM identity while another surface adds/removes controls.
    const retained = new Set<BackProjection | ToolbarProjection>([
      ...backProjections.filter((current) => nextBacks.includes(current.source) && current.root === surfaceOf(current.source)),
      ...toolbarProjections.filter((current) => groups.some((group) => sameToolbar(current, group))),
    ]);
    restore(undefined, retained);
    project(nextBacks, groups);
    if (enabled()) search.update(projectionRoot);
    else search.restore();
    reveal();
    updates++;
  };
  const update = () => {
    try {
      performUpdate();
    } catch {
      restore();
    } finally {
      win.dispatchEvent(new Event(targetsChangedEvent));
      const pending = waiters;
      waiters = [];
      pending.forEach((resolve) => resolve());
    }
  };
  const schedule = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    // Release Web ownership before the native runtime can acknowledge its next frame.
    if (
      !suppressed() &&
      !enabled() &&
      !topModal(doc) &&
      !projectionState.owners.length &&
      !projectionState.preparedOwners.length &&
      !hasNativeSources()
    )
      restore();
    const done = new Promise<void>((resolve) => waiters.push(resolve));
    if (!frame) frame = win.requestAnimationFrame(update);
    return done;
  };
  const observer = new MutationObserver((records) => {
    const insideProjection = (target: Node) => {
      const element = target instanceof Element ? target : target.parentNode instanceof Element ? target.parentNode : undefined;
      const rootNode = target.getRootNode();
      const shadowHost = rootNode instanceof ShadowRoot ? rootNode.host : undefined;
      return !![element, shadowHost].some((candidate) =>
        candidate?.closest(`.${backProjectionClass}, .${toolbarProjectionClass}, .${searchProjectionClass}`),
      );
    };
    const verticalBarsChanged = records.some(
      (record) =>
        (record.type === 'attributes' && (record.target as Element).matches('ion-app')) ||
        (record.type === 'childList' &&
          Array.from(record.addedNodes).some(
            (node) =>
              node instanceof Element &&
              (node.matches('ion-app.ios-theme-vertical-bars') || !!node.querySelector('ion-app.ios-theme-vertical-bars')),
          )),
    );
    if (
      (observingVerticalBars &&
        records.some(
          (record) =>
            !isProjectionMutation(record) &&
            record.attributeName !== marker &&
            record.attributeName !== toolbarTextMarker &&
            record.attributeName !== tabWidthMeasuring &&
            !prehideOnlyMutation(record) &&
            !insideProjection(record.target),
        )) ||
      (!observingVerticalBars && verticalBarsChanged && records.some((record) => !prehideOnlyMutation(record)))
    )
      void schedule();
  });
  observer.observe(doc.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeOldValue: true,
    attributeFilter: ['class'],
  });
  const pageLifecycle = (event: Event) => {
    const page = event.target;
    if (!(page instanceof HTMLElement) || !page.matches('.ion-page')) return;
    if (event.type === VERTICAL_BARS_TRANSITION_CANCELED) {
      const entering = (event as CustomEvent<{ entering?: HTMLElement }>).detail?.entering;
      pageProjection.cancel(entering, page);
    } else pageProjection.lifecycle(event);
    if (verticalBarsRoot()) void schedule();
  };
  for (const name of ['ionViewWillEnter', 'ionViewWillLeave', 'ionViewDidEnter', 'ionViewDidLeave'])
    doc.addEventListener(name, pageLifecycle, { capture: true, signal: listeners.signal });
  doc.addEventListener(VERTICAL_BARS_TRANSITION_CANCELED, pageLifecycle, { capture: true, signal: listeners.signal });
  const stopOverlays = enableSupportIonicOverlays(undefined, doc)!.subscribe(({ element, phase }) => {
    if (!element?.matches('ion-modal')) return;
    if (phase === 'willPresent' || phase === 'didPresent') void schedule();
    // Retire modal clones before they can paint at the background rail offset.
    if (phase === 'didDismiss') update();
  });
  listeners.signal.addEventListener('abort', stopOverlays, { once: true });
  win.addEventListener(
    // Native-initiated acquires stay allowed even mid-epoch: suppression blocks
    // Web-initiated ownership changes, not the authorized transfer to native.
    'nativeUIVerticalBarsAcquire',
    (event) => {
      const instant = (event as CustomEvent<{ instant: boolean }>).detail?.instant ?? true;
      incomingInstant = undefined;
      // Acquisition is dispatched before Native records the source's original ARIA.
      // Transfer Web-owned visibility without destroying the prepared image target.
      for (const current of [...backProjections, ...toolbarProjections.flatMap(({ actions }) => actions)]) {
        if (!nativeOwned(current.source) || current.previousAriaHidden === undefined) continue;
        if (current.previousAriaHidden === null) current.source.removeAttribute('aria-hidden');
        else current.source.setAttribute('aria-hidden', current.previousAriaHidden);
        current.previousAriaHidden = undefined;
      }
      if ([...backProjections, ...toolbarProjections].some(({ source }) => needsInertTarget(source))) {
        // Conceal existing Web surfaces immediately; leave discovery and geometry
        // to the scheduled update so acquisition does not create new controls.
        const retained = [
          ...backProjections,
          ...toolbarProjections.filter(({ actions }) => actions.length > 1),
          ...toolbarProjections.flatMap(({ actions }) => actions),
        ];
        for (const { source, projection } of retained)
          for (const attribute of ['data-native-ui-vertical-bars', 'data-native-ui-vertical-bars-member'])
            projection.toggleAttribute(attribute, source.hasAttribute(attribute));
        void schedule();
        return;
      }
      restore((surface) => {
        // Keep only the outgoing visual at its last rectangle after Web ownership
        // is released. The native acknowledgement transfers input exactly once.
        const box = surface.getBoundingClientRect();
        surface.style.setProperty('position', 'fixed', 'important');
        surface.style.setProperty('display', 'block', 'important');
        surface.style.setProperty('left', `${box.left}px`, 'important');
        surface.style.setProperty('top', `${box.top}px`, 'important');
        surface.style.setProperty('right', 'auto', 'important');
        surface.style.setProperty('bottom', 'auto', 'important');
        surface.style.setProperty('width', `${box.width}px`, 'important');
        surface.style.setProperty('height', `${box.height}px`, 'important');
        crossfade.retire(surface, instant);
      });
    },
    { signal: listeners.signal },
  );
  win.addEventListener(
    'nativeUIVerticalBarsRelease',
    (event) => {
      incomingInstant = (event as CustomEvent<{ instant: boolean }>).detail.instant;
      void schedule();
    },
    { signal: listeners.signal },
  );
  const refresh = () => void schedule();
  win.addEventListener('resize', refresh, { signal: listeners.signal });
  win.addEventListener('nativeUIRefresh', refresh, { signal: listeners.signal });
  win.addEventListener(sourcesChangedEvent, refresh, { signal: listeners.signal });
  void schedule();

  return {
    markForCheck: () => {
      void schedule();
    },
    getStatus: (): NativeUIStatus => ({
      state: stopped ? 'stopped' : 'web',
      projected:
        backProjections.length + Number(!!search.source) + toolbarProjections.reduce((count, group) => count + group.actions.length, 0),
      updates,
    }),
    async suspend() {
      suspended++;
      restore();
      let resumed = false;
      return {
        async resume() {
          if (resumed) return;
          resumed = true;
          suspended = Math.max(0, suspended - 1);
          if (!suspended) await schedule();
        },
      };
    },
    async destroy() {
      if (stopped) return;
      stopped = true;
      win.cancelAnimationFrame(frame);
      frame = 0;
      waiters.forEach((resolve) => resolve());
      waiters = [];
      observer.disconnect();
      sourceObserver?.disconnect();
      listeners.abort();
      crossfade.destroy();
      restore();
    },
  };
};
