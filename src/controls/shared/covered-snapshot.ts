import { createBackgroundObserver } from '../../projection/background.js';
import { prehideOnlyMutation } from './dom.js';
import { createWebProjectionSurface } from '../../projection/surface.js';
import type { NativeUIPlugin } from '../definitions.js';
import { getProjectionState } from './covered-source.js';

const proxySelector = '.ion-cloned-element, [data-native-ui-proxy]';
// A completed capture resyncs rail proxies and temporarily unhides sources for measurement.
const observeBackground = createBackgroundObserver(proxySelector, prehideOnlyMutation);

/** Ionic supplies source ownership and proxy placement; Engine owns image handoff. */
export const createCoveredSnapshots = async (
  doc: Document,
  plugin: NativeUIPlugin,
  listen: NativeUIPlugin['addListener'],
  callbacks: { wake: () => void; blocked: () => boolean; modal?: HTMLIonModalElement; revision?: () => number },
) => {
  const state = getProjectionState(doc);
  const { modal, wake, blocked, revision } = callbacks;
  const projection = await createWebProjectionSurface(
    {
      send: (request) => plugin.coveredSnapshot!(request),
      listen: (listener) => listen('snapshotInteraction', listener),
    },
    {
      namespace: 'native-ui',
      target: ({ element: source, control }) => {
        const proxy = state.getTarget(source);
        return control.placement === 'vertical-bars' &&
          (proxy || source.matches('ion-button, ion-buttons, ion-back-button, ion-menu-button'))
          ? proxy
          : source;
      },
      canRelocate: (target) => target.matches(proxySelector),
      observeBackground,
      wake,
      blocked,
      revision,
      transient: !!modal,
      eligible: (source) =>
        modal
          ? source.element.closest('ion-modal') === modal && source.control.placement === 'vertical-bars'
          : !source.element.closest('ion-modal'),
      current: (sources) => !modal || sources.every((source) => source.closest('ion-modal') === modal),
    },
  );
  const unregister = state.register(projection);
  const destroy = projection.destroy;
  return Object.assign(projection, {
    async destroy() {
      try {
        await destroy();
      } finally {
        unregister();
      }
    },
  });
};
export type CoveredSnapshots = Awaited<ReturnType<typeof createCoveredSnapshots>>;
