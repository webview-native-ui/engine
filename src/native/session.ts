import { watchShadowRoots } from './shadow-roots.js';
import { applyNativeValues, type NativeValueBinding } from './values.js';
import { projectionPlacement } from '../projection/placement.js';
import { getProjectionPause } from '../projection/pause.js';
import { additionsRequireScan } from '../dom/mutations.js';
import { readScrollPlacement } from '../dom/scroll-placement.js';
import { projectionAncestors } from '../dom/geometry.js';
import { createWebProjection, type WebProjection } from '../projection/web.js';
import { createWebProjectionScope } from '../projection/scope.js';
import { bindProjectionEvents, type ProjectionDestination } from '../projection/events.js';
import type { Frame, ScrollPlacement, ListenerHandle, WebProjectionRequest, WebProjectionInteraction } from '../types.js';

/** Serialized by the native library. One registration owns one fixed fallback container. */
export interface NativeSessionConfiguration {
  id: string;
  plugin: string;
  runtime?: 'capacitor' | 'cordova';
  projectionSelector: string;
  captureDelayMs?: number;
  /** Value reflection is opt-in; native supplies the current values. */
  values?: Record<string, NativeValueBinding>;
  /** Recovery while native is requested. Explicit web/none destinations take precedence. */
  failedFallback?: 'web' | 'native';
  captureMode?: 'composited' | 'view';
  /** Native registration accepts a final placement in its reveal request. */
  placementHandoff?: boolean;
  /** Android can cover prepared pixels before a Web scroll event arrives. */
  nativeDragHandoff?: boolean;
  receiveListeners?: {
    update?: string[];
    projection?: Partial<Record<ProjectionDestination, string[]>>;
    match?: Record<string, string | number | boolean>;
  };
}
export interface NativeSessionBridge {
  send(
    request:
      | (WebProjectionRequest & { nativeContact?: boolean })
      | { action: 'resume'; token?: string }
      | { action: 'visibility'; visible: boolean }
      | { action: 'contact'; enabled: boolean }
      | {
          action: 'track';
          viewportWidth: number;
          scroll?: ScrollPlacement;
          gesture?: { viewport: Frame; offsetX: number; offsetY: number; rangeX: number; rangeY: number };
        }
      | { action: 'connect' }
      | { action: 'values' }
      | { action: 'destination'; destination: ProjectionDestination },
  ): Promise<any>;
  listen(listener: (event: WebProjectionInteraction & { precovered?: string; nativeContact?: string }) => void): Promise<ListenerHandle>;
}

/** Native startup calls this; application code does not initialize or wrap the plugin. */
export const startNativeSession = async (
  config: NativeSessionConfiguration,
  nativeBridge: NativeSessionBridge,
  plugin: { addListener(name: string, listener: (event: unknown) => void): Promise<ListenerHandle> } = {
    addListener: async (name, listener) => {
      const capacitor = (
        globalThis as unknown as {
          Capacitor: {
            addListener(plugin: string, event: string, listener: (event: unknown) => void): ListenerHandle;
          };
        }
      ).Capacitor;
      return capacitor.addListener(config.plugin, name, listener);
    },
  },
) => {
  const sourceID = 'view';
  const listeners = config.receiveListeners;
  let stopped = false;
  let ready = false;
  let requestedDestination: ProjectionDestination = 'native';
  let destination: ProjectionDestination = 'native';
  const projectionRequest = getProjectionPause(document);
  const effectiveDestination = (): ProjectionDestination =>
    requestedDestination === 'native' && projectionRequest.isPaused(target) ? 'web' : requestedDestination;
  let automaticMotion = false;
  let nativeDragging = false;
  let placementPending = false;
  let nativeScroll = false;
  let scrollOwner: HTMLElement | undefined;
  let scrollTimer: ReturnType<typeof setTimeout> | undefined;
  let manager: WebProjection | undefined;
  let startingProjection = false;
  const beginProjection = () => {
    const previous = startingProjection;
    startingProjection = true;
    try {
      manager?.begin();
    } finally {
      startingProjection = previous;
    }
  };
  let target: HTMLElement | undefined;
  let valueRequest = 0;
  let cancelValueWait: (() => void) | undefined;
  const retireValueRead = () => {
    valueRequest++;
    cancelValueWait?.();
    cancelValueWait = undefined;
  };
  const refreshValues = async () => {
    if (!config.values || !target || stopped) return;
    const element = target;
    retireValueRead();
    const request = valueRequest;
    const current = () => !stopped && request === valueRequest && target === element && findTarget() === element && element.isConnected;
    // Defining a custom element installs its setters. Earlier assignment would shadow them.
    if (
      element.localName.includes('-') &&
      !element.matches(':defined') &&
      Object.values(config.values).some((binding) => binding.property)
    ) {
      await Promise.race([
        element.ownerDocument.defaultView!.customElements.whenDefined(element.localName),
        new Promise<void>((resolve) => {
          cancelValueWait = resolve;
        }),
      ]);
      if (!current()) return;
      cancelValueWait = undefined;
    }
    const result = await nativeBridge.send({ action: 'values' }).catch(() => undefined);
    if (!current()) return;
    if (result?.values && typeof result.values === 'object' && !Array.isArray(result.values)) {
      try {
        applyNativeValues(element, result.values, config.values);
      } catch (error) {
        console.warn('[Native UI Engine] Cannot reflect values', error);
      }
    }
  };
  const placementOwner = {};
  let coveredToken: string | undefined;
  let placementEpoch = 0;
  const releases = new Set<Promise<unknown>>();
  let cancelReleaseWait = () => {};
  let releaseCancellation = new Promise<void>((resolve) => {
    cancelReleaseWait = resolve;
  });
  const cancelReleases = () => {
    releases.clear();
    cancelReleaseWait();
    releaseCancellation = new Promise<void>((resolve) => {
      cancelReleaseWait = resolve;
    });
  };
  const clearPlacement = () => {
    placementEpoch++;
    coveredToken = undefined;
    const binding = projectionPlacement(target);
    if (binding?.owner === placementOwner) {
      binding.projected = false;
      binding.owner = undefined;
    }
  };
  const bridge: NativeSessionBridge = {
    listen: (listener) =>
      nativeBridge.listen((event) => {
        listener(event);
        if (!event.active && nativeDragging) {
          nativeDragging = false;
          endAutomaticMotionLater();
        }
        if (event.precovered) adoptNativeCover(event.precovered);
        if (event.nativeContact) finishNativeContact(event.nativeContact);
      }),
    send: (request) => {
      if (request.action === 'cover') request = { ...request, nativeContact: destination === 'native' };
      if (!config.placementHandoff) return nativeBridge.send(request);
      if (request.action === 'visibility' && !request.visible) cancelReleases();
      if (request.action === 'visibility' && request.visible && releases.size) {
        const version = generation;
        const epoch = placementEpoch;
        const host = target;
        const cancellation = releaseCancellation;
        // All reveal paths (including scroll fallback) wait for idle release's placement/draw ACK.
        // Re-enter to include releases added while waiting. Hide/teardown cancels the wait.
        return Promise.race([Promise.allSettled([...releases]), cancellation]).then(() => {
          if (
            stopped ||
            cancellation !== releaseCancellation ||
            version !== generation ||
            epoch !== placementEpoch ||
            host !== target ||
            !host?.isConnected ||
            findTarget() !== target ||
            effectiveDestination() !== 'native'
          )
            return {};
          return bridge.send(request);
        });
      }
      const binding = projectionPlacement(target);
      if (request.action === 'cover') {
        const alreadyCovered = coveredToken === request.token && binding?.owner === placementOwner && binding.projected;
        const epoch = ++placementEpoch;
        coveredToken = request.token;
        if (binding) {
          binding.owner = placementOwner;
          binding.projected = !!alreadyCovered;
        }
        return nativeBridge
          .send(request)
          .then((result) => {
            if (epoch === placementEpoch && binding === projectionPlacement(target) && binding?.owner === placementOwner)
              binding.projected = result?.shown === true;
            return result;
          })
          .catch((error) => {
            if (epoch === placementEpoch && binding?.owner === placementOwner) {
              clearPlacement();
              binding.invalidate();
            }
            throw error;
          });
      }
      const releasing = request.action === 'release' && request.token === coveredToken;
      const revealing =
        coveredToken &&
        (request.action === 'restore' || releasing || request.action === 'reset' || (request.action === 'visibility' && request.visible));
      if (revealing) placementEpoch++;
      const epoch = placementEpoch;
      const failed = () => {
        if (epoch !== placementEpoch || binding?.owner !== placementOwner) return;
        clearPlacement();
        binding.invalidate();
      };
      // Measure synchronously and use the existing ordered reveal/draw acknowledgement.
      try {
        const payload =
          revealing && binding?.owner === placementOwner
            ? { ...request, token: ('token' in request ? request.token : coveredToken)!, placement: binding.measure() }
            : request;
        const pending = nativeBridge
          .send(payload)
          .then(async (result) => {
            // A native drag can race retirement before its notification reaches JS.
            // Keep the prepared underlay until native has applied a fresh return placement.
            if (request.action === 'release' && result?.requiresPlacement) {
              if (binding && (!binding.owner || binding.owner === placementOwner)) {
                result = await nativeBridge.send({ ...request, placement: binding.measure() } as typeof request);
              } else {
                await nativeBridge.send({ action: 'visibility', visible: false });
                result = await nativeBridge.send(request);
              }
            }
            if (
              epoch === placementEpoch &&
              (request.action === 'resume' || releasing || request.action === 'reset' || request.action === 'visibility')
            )
              clearPlacement();
            return result;
          })
          .catch((error) => {
            failed();
            throw error;
          });
        if (request.action !== 'release' || !config.nativeDragHandoff) return pending;
        releases.add(pending);
        return pending.finally(() => releases.delete(pending));
      } catch (error) {
        failed();
        return Promise.reject(error);
      }
    },
  };

  let revision = 0;
  let contentRevision = 0;
  let generation = 0;
  let restoring: WebProjection | undefined;
  let contactReturn: WebProjection | undefined;
  let initializing = false;
  let scheduled = false;
  let reconciling = false;
  const style = document.createElement('style');
  const marker = `data-native-ui-session-${config.id.replace(/[^a-zA-Z0-9-]/g, '')}`;
  style.textContent = `[${marker}="native"], [${marker}="native"] *, [${marker}="none"], [${marker}="none"] * {visibility:hidden!important}`;
  document.documentElement.append(style);
  let matched: NodeListOf<Element>;
  const findTarget = () => {
    matched = document.querySelectorAll(config.projectionSelector);
    return matched.length === 1 && matched[0] instanceof HTMLElement ? matched[0] : undefined;
  };
  const setVisibility = () => {
    const intent = effectiveDestination();
    if (target && target.getAttribute('data-native-ui-destination') !== intent) target.setAttribute('data-native-ui-destination', intent);
    if (!target) return;
    if (destination === 'web' || (destination === 'native' && placementPending)) target.removeAttribute(marker);
    else target.setAttribute(marker, destination);
  };
  const sources = () => {
    if (!target?.isConnected) return [];
    const r = target.getBoundingClientRect();
    const frame: Frame = { x: r.x, y: r.y, width: r.width, height: r.height };
    const scroll = scrollOwner && readScrollPlacement(target, scrollOwner, () => config.id);
    return [
      {
        element: target!,
        scrollElement: scrollOwner,
        control: { id: sourceID, ...frame, ...(scroll ? { scroll } : {}) },
      },
    ];
  };
  const recoverFailedProjection = async () => {
    if (stopped) return;
    const version = generation;
    const native = config.failedFallback === 'native' && effectiveDestination() === 'native' && !!target?.isConnected;
    await bridge.send({ action: 'visibility', visible: native }).catch(() => {});
    if (stopped || version !== generation) return;
    if (native || destination === 'none') setVisibility();
    else target?.removeAttribute(marker);
  };
  const applyFailedFallback = () => {
    if (!automaticMotion || destination !== 'native' || !target?.isConnected || manager?.token || manager?.restoring) return;
    const native = config.failedFallback === 'native';
    void bridge.send({ action: 'visibility', visible: native }).catch(() => {});
    if (native) setVisibility();
    else target.removeAttribute(marker);
  };
  const wake = () => {
    // begin() can synchronously retire a previous return before installing its next
    // image. That intermediate state is not a failed projection or a new reveal.
    if (stopped || startingProjection) return;
    applyFailedFallback();
    if (destination === 'web' && manager && !manager.token && !manager.restoring && !manager.capturingContact) {
      void bridge.send({ action: 'visibility', visible: false }).catch(() => {});
      target?.removeAttribute(marker);
      return;
    }
    if (!manager?.restoring || restoring === manager || destination !== 'native') return;
    restoring = manager;
    const version = generation;
    const current = manager;
    // The native library acknowledges after the live views have entered a draw pass.
    void bridge
      .send({ action: 'resume' })
      .then(() => {
        if (stopped || version !== generation || current !== manager || findTarget() !== target) return;
        placementPending = false;
        current.updated(undefined, [sourceID], ++revision);
        setVisibility();
        schedule();
      })
      .catch(() => {
        if (version !== generation || stopped) return;
        current.invalidate();
        void recoverFailedProjection();
      })
      .finally(() => {
        if (restoring === current) restoring = undefined;
        if (contactReturn === current) contactReturn = undefined;
        wake();
      });
  };
  const reconcile = async () => {
    if (stopped || initializing) return;
    const found = findTarget();
    if (found !== target) {
      generation++;
      automaticMotion = false;
      nativeDragging = false;
      cancelMotionEnd();
      clearPlacement();
      target?.removeAttribute(marker);
      target?.removeAttribute('data-native-ui-destination');
      retireValueRead();
      // A page/DOM replacement retires its old surface even during a drag or draw ACK.
      // Hide before releasing its image so retirement cannot reveal the departed view.
      const previous = manager;
      const previousTarget = target;
      manager = undefined;
      target = undefined;
      sizeObserver.disconnect();
      refreshScrollListeners();
      try {
        if (previousTarget) await bridge.send({ action: 'visibility', visible: false });
      } finally {
        await previous?.destroy();
      }
      if (stopped) return;
      target = findTarget();
      placementPending = false;
      if (target) {
        sizeObserver.observe(target);
        void refreshValues();
      }
    }
    refreshScrollListeners();
    if (automaticMotion) return;
    if (manager?.restoring) {
      wake();
      return;
    }
    destination = effectiveDestination();
    if (!target) {
      await bridge.send({ action: 'visibility', visible: false });
      return;
    }
    if (!manager) {
      initializing = true;
      const version = generation;
      try {
        const created = await createWebProjection(createWebProjectionScope(target, config.id), bridge, {
          wake,
          captureDelayMs: config.captureDelayMs,
          retainPreparedUntilRelease: config.nativeDragHandoff,
          blocked: () => destination !== 'native' || automaticMotion || (placementPending && !manager?.token),
          revision: () => revision,
          captureRevision: config.captureMode === 'view' ? () => contentRevision : undefined,
          transient: true,
          opaqueUnderlay: config.captureMode === 'view',
        });
        if (stopped || version !== generation) {
          await created.destroy();
          return;
        }
        manager = created;
      } finally {
        initializing = false;
      }
    }
    if (stopped) return;
    if (destination === 'native' && placementPending) {
      await bridge.send({ action: 'visibility', visible: false });
      setVisibility();
      return;
    }
    if (destination === 'native') {
      const version = generation;
      await bridge.send({ action: 'visibility', visible: true });
      if (stopped || version !== generation || destination !== 'native' || automaticMotion) return;
      setVisibility();
      scrollOwner = [...projectionAncestors(target!)].find((element) => {
        const style = getComputedStyle(element);
        return (
          /auto|scroll/.test(style.overflowX + style.overflowY) &&
          (element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth)
        );
      });
      const scroll = scrollOwner && readScrollPlacement(target!, scrollOwner, () => config.id);
      // Gesture gating needs a hit region, not native compositor scroll eligibility.
      // Rounded/clipped Ionic hosts can reject readScrollPlacement while still scrolling in Web.
      const gesture =
        config.nativeDragHandoff && config.captureMode === 'view' && scrollOwner
          ? {
              viewport: scrollOwner.getBoundingClientRect(),
              offsetX: scrollOwner.scrollLeft,
              offsetY: scrollOwner.scrollTop,
              rangeX: Math.max(0, scrollOwner.scrollWidth - scrollOwner.clientWidth),
              rangeY: Math.max(0, scrollOwner.scrollHeight - scrollOwner.clientHeight),
            }
          : undefined;
      const tracking = await bridge.send({
        action: 'track',
        viewportWidth: innerWidth,
        ...(scroll ? { scroll } : {}),
        ...(gesture ? { gesture } : {}),
      });
      if (stopped || version !== generation) return;
      nativeScroll = tracking?.tracked === true;
      manager.consider(config.captureMode === 'view' ? contentRevision : ++revision, sources());
    } else {
      // Once a token exists, cover owns hiding native and preserves its entry copy until painted.
      // A separate visibility:false would tear down that handoff; pending contact gets the same guard.
      if (destination !== 'web' || (!manager.token && !manager.capturingContact))
        await bridge.send({ action: 'visibility', visible: false });
      setVisibility();
    }
  };
  const schedule = () => {
    if (stopped) return;
    scheduled = true;
    if (!ready || reconciling) return;
    reconciling = true;
    void Promise.resolve().then(async () => {
      try {
        while (scheduled && !stopped) {
          scheduled = false;
          await reconcile();
        }
      } catch {
        // Preserve the selected recovery policy without overriding a newer destination.
        await recoverFailedProjection();
      } finally {
        reconciling = false;
        if (scheduled) schedule();
      }
    });
  };
  const resized = () => {
    manager?.invalidate();
    schedule();
  };
  const sizeObserver = new ResizeObserver(resized);
  window.addEventListener('resize', resized);
  const scrollAncestors = new Set<HTMLElement>();
  const handledScrolls = new WeakSet<Event>();
  const onScroll = (event: Event) => {
    const owner = event.composedPath()[0] ?? event.target;
    if (
      stopped ||
      destination !== 'native' ||
      !target ||
      handledScrolls.has(event) ||
      (owner !== document && !scrollAncestors.has(owner as HTMLElement))
    )
      return;
    handledScrolls.add(event);
    // A native contact has stopped motion, but WebKit/Chromium may still deliver
    // queued scroll events. Keep the same return until its native draw ACK.
    if (contactReturn === manager && manager?.restoring) return;
    if (nativeScroll && owner === scrollOwner) {
      manager?.changed(owner as EventTarget);
      return;
    }
    if (!automaticMotion) {
      // A fresh gesture supersedes the preceding presentation's pending draw ACK.
      // begin() retires that return image and starts another presentation on the same manager.
      if (restoring || manager?.restoring) generation++;
      automaticMotion = true;
      beginProjection();
      placementPending = config.failedFallback !== 'native';
      if (manager?.token) target.removeAttribute(marker);
      else applyFailedFallback();
    } else if (config.captureMode === 'view') manager?.moved();
    else manager?.changed();
    endAutomaticMotionLater();
  };
  let scrollEndFrame: number | undefined;
  function cancelMotionEnd() {
    clearTimeout(scrollTimer);
    if (scrollEndFrame !== undefined) cancelAnimationFrame(scrollEndFrame);
    scrollEndFrame = undefined;
  }
  function endAutomaticMotionLater() {
    cancelMotionEnd();
    scrollTimer = setTimeout(() => {
      // After a long task the timer may run before queued scroll events.
      // Let those events cancel the return before exposing live native pixels.
      scrollEndFrame = requestAnimationFrame(() => {
        scrollEndFrame = undefined;
        if (nativeDragging) return;
        automaticMotion = false;
        if (stopped || destination !== 'native') return;
        manager?.end();
        if (!manager?.restoring) schedule();
      });
    }, 100);
  }
  function adoptNativeCover(token: string) {
    if (stopped || destination !== 'native' || !target?.isConnected || !manager) return;
    nativeDragging = true;
    // A scroll handler may have adopted the same native cover before its notification arrives.
    if (manager.token) return;
    if (restoring || manager.restoring) generation++;
    coveredToken = token;
    const binding = projectionPlacement(target);
    if (binding) {
      binding.owner = placementOwner;
      binding.projected = true;
    }
    automaticMotion = true;
    beginProjection();
    if (!manager.token) {
      automaticMotion = false;
      void recoverFailedProjection();
      return;
    }
    endAutomaticMotionLater();
  }
  function finishNativeContact(token: string): boolean {
    if (stopped || destination !== 'native' || effectiveDestination() !== 'native' || !target?.isConnected || !manager) return false;
    if (manager.token && manager.token !== token) return false;
    if (!manager.token && !manager.restoring) adoptNativeCover(token);
    if (!manager.token && !manager.restoring) return false;
    nativeDragging = false;
    automaticMotion = false;
    cancelMotionEnd();
    contactReturn = manager;
    manager.end();
    return true;
  }
  const observeRoots = watchShadowRoots(() => refreshScrollListeners());
  // Listen on composed-tree ancestors themselves: non-composed scroll events inside
  // Ionic's shadow tree never reach document, and Node.contains excludes slotted children.
  const refreshScrollListeners = () => {
    const next = new Set(target ? projectionAncestors(target) : []);
    const changed = next.size !== scrollAncestors.size || [...next].some((element) => !scrollAncestors.has(element));
    for (const element of scrollAncestors)
      if (!next.has(element)) {
        element.removeEventListener('scroll', onScroll);
        element.removeEventListener('slotchange', slotChanged);
        scrollAncestors.delete(element);
      }
    for (const element of next)
      if (!scrollAncestors.has(element)) {
        element.addEventListener('scroll', onScroll, { passive: true });
        element.addEventListener('slotchange', slotChanged);
        scrollAncestors.add(element);
      }
    observeRoots(next);
    if (changed) {
      nativeScroll = false;
      scrollOwner = undefined;
      manager?.invalidate();
      schedule();
    }
  };
  const slotChanged = () => {
    refreshScrollListeners();
    schedule();
  };
  document.addEventListener('scroll', onScroll, true);
  // Only optimize selectors whose membership depends on the element alone.
  const selector = config.projectionSelector;
  const attributeName = /^\[([a-z_][a-z0-9_-]*)(?:=(?:"[\w-]*"|'[\w-]*'))?\]$/.exec(selector)?.[1];
  const simple = attributeName !== undefined || /^[.#]?[a-zA-Z_][\w-]*$/.test(selector);
  const attribute = selector.startsWith('#') ? 'id' : selector.startsWith('.') ? 'class' : attributeName;
  const affected = (records: MutationRecord[]) => {
    if (!simple || !matched || matched.length > 1 || (matched[0] && !document.contains(matched[0]))) return true;
    return (
      records.some(
        (record) =>
          record.type === 'attributes' &&
          record.attributeName === attribute &&
          (matched[0] === record.target || Element.prototype.matches.call(record.target, selector)),
      ) || additionsRequireScan(records, selector)
    );
  };
  const observer = new MutationObserver((records) => {
    const moved = records.some((record) => record.type === 'childList');
    // A host may attach a shadow scroller after binding. Its hydration attribute
    // can be the only change visible to the document observer.
    if (
      target &&
      (moved ||
        records.some(
          (record) => record.attributeName === 'slot' || record.target === target || scrollAncestors.has(record.target as HTMLElement),
        ))
    )
      refreshScrollListeners();
    if (affected(records) && findTarget() !== target) schedule();
    // Moving the same host into or out of an overlay changes coverage, not registration.
    else if (target && moved) applyDestination(effectiveDestination());
  });
  observer.observe(document.documentElement, { childList: true, attributes: true, subtree: true });
  const applyDestination = (next: ProjectionDestination, force?: ProjectionDestination) => {
    if (stopped || (!force && next === destination)) return;
    automaticMotion = false;
    nativeDragging = false;
    cancelMotionEnd();
    destination = next;
    void nativeBridge.send({ action: 'contact', enabled: next === 'native' }).catch(() => {});
    generation++;
    const version = generation;
    if (destination === 'none') {
      // Retire native visibility before releasing images; release must not resurrect hidden views.
      void bridge
        .send({ action: 'visibility', visible: false })
        .then(() => {
          if (destination !== 'none' || version !== generation || stopped) return;
          manager?.invalidate(true);
          setVisibility();
        })
        .catch(() => {
          if (destination !== 'none' || version !== generation || stopped) return;
          manager?.invalidate(true);
          setVisibility();
        });
    } else if (destination === 'web') {
      // A native show starts a new local request; the screen-wide Web request prevents restoration.
      if (force === 'native' && projectionRequest.isPaused()) manager?.end();
      beginProjection();
      if (!manager?.token && !manager?.capturingContact) void bridge.send({ action: 'visibility', visible: false }).catch(() => {});
      setVisibility();
    } else if (destination === 'native') {
      manager?.end();
      if (!manager?.restoring) schedule();
    }
  };
  // Let a renderer claim a native child window during the same Ionic event dispatch.
  const stopPause = projectionRequest.subscribe(() =>
    queueMicrotask(() => {
      if (ready) applyDestination(effectiveDestination());
    }),
  );
  let events: ListenerHandle | undefined;
  const destroy = async () => {
    if (stopped) return;
    stopped = true;
    cancelReleases();
    retireValueRead();
    clearPlacement();
    generation++;
    stopPause();
    observer.disconnect();
    sizeObserver.disconnect();
    window.removeEventListener('resize', resized);
    document.removeEventListener('scroll', onScroll, true);
    for (const element of scrollAncestors) {
      element.removeEventListener('scroll', onScroll);
      element.removeEventListener('slotchange', slotChanged);
    }
    scrollAncestors.clear();
    observeRoots(scrollAncestors);
    cancelMotionEnd();
    target?.removeAttribute(marker);
    target?.removeAttribute('data-native-ui-destination');
    style.remove();
    await Promise.allSettled([Promise.resolve(events?.remove()), manager?.destroy()]);
  };
  try {
    const initialGeneration = generation;
    events = await bindProjectionEvents(
      {
        addListener: (name, listener) => plugin.addListener(name, listener),
        update: listeners?.update,
        projection: listeners?.projection,
        accepts: (event) =>
          !listeners?.match ||
          Object.entries(listeners?.match).every(
            ([key, value]) => typeof event === 'object' && event !== null && (event as Record<string, unknown>)[key] === value,
          ),
      },
      (next, updated) => {
        if (stopped) return;
        if (next) {
          if (next === 'native') placementPending = false;
          requestedDestination = next;
          void bridge.send({ action: 'destination', destination: next }).catch(() => {});
          applyDestination(effectiveDestination(), next);
        }
        if (updated) {
          void refreshValues();
          contentRevision++;
          manager?.changed();
          if (destination === 'native') schedule();
        }
      },
    );
    const initial = await bridge.send({ action: 'connect' });
    if (generation === initialGeneration && ['native', 'web', 'none'].includes(initial?.destination))
      requestedDestination = initial.destination;
    destination = effectiveDestination();
    ready = true;
    schedule();
    return {
      destroy,
      contact: finishNativeContact,
      show: () => {
        placementPending = false;
        requestedDestination = 'native';
        applyDestination(effectiveDestination(), 'native');
      },
      hide: () => {
        requestedDestination = destination = 'none';
        generation++;
        cancelReleases();
        automaticMotion = false;
        nativeDragging = false;
        cancelMotionEnd();
        manager?.invalidate(true);
        setVisibility();
      },
    };
  } catch (error) {
    await destroy();
    throw error;
  }
};
