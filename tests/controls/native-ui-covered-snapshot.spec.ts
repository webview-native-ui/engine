import { createWebProjectionSurface } from '../../src/index';
import { getProjectionState } from '../../src/controls/shared/covered-source';
const projectionState = getProjectionState(document);
const { isProjectionMutation } = projectionState;
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createCoveredSnapshots } from '../../src/controls/shared/covered-snapshot';
import type { WebProjectionInteraction } from '../../src/types';
import type { NativeUIPlugin } from '../../src/controls/definitions';
import { createVerticalBarsWebProjection } from '../../src/controls/vertical-bars-web';
import { setVerticalBarsPlacement, prehiddenClass } from '../../src/controls/shared/dom';
import { createCandidate } from '../../src/controls/shared/candidate';
let managers: Awaited<ReturnType<typeof createCoveredSnapshots>>[];
beforeEach(() => {
  managers = [];
  // Engine uses the host resource handler without bootstrapping Capacitor.
  vi.stubGlobal('Capacitor', { convertFileSrc: (url: string) => url });
  vi.useFakeTimers();
  // jsdom has no layout; Engine's browser tests cover image coordinate conversion.
  vi.spyOn(HTMLImageElement.prototype, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ x: 1, y: 2, width: 50, height: 40 }));
  Object.defineProperty(HTMLImageElement.prototype, 'decode', { configurable: true, value: vi.fn().mockResolvedValue(undefined) });
});
afterEach(async () => {
  for (const manager of managers) await manager.destroy();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
});
const drain = () => vi.advanceTimersByTimeAsync(100);
const fixture = async (modal?: HTMLIonModalElement, stopScrollBeforeCapture = false) => {
  const button = document.createElement('ion-button');
  (modal ?? document.body).append(button);
  const candidate = createCandidate(button, 'button', () => 'button');
  if (modal) {
    candidate.control.placement = 'vertical-bars';
    const clone = document.createElement('ion-button');
    modal.append(clone);
    projectionState.setTarget(button, clone);
  }
  let interaction: (event: WebProjectionInteraction) => void = () => {};
  let serial = 0;
  const capture = () => ({
    token: `image-${++serial}`,
    parts: [{ ids: ['button'], url: 'file:///snapshot.png', x: 1, y: 2, width: 50, height: 40 }],
  });
  const bridge = vi.fn(async (args: { action: string }) => (args.action === 'prepare' ? capture() : { shown: true }));
  const listen = async (event: string, callback: (event: WebProjectionInteraction) => void) => {
    expect(event).toBe('snapshotInteraction');
    interaction = callback;
    return { remove: async () => {} };
  };
  const callbacks = {
    stopScrollBeforeCapture,
    wake: vi.fn(),
    blocked: vi.fn(() => false),
    modal,
  };
  const manager = await createCoveredSnapshots(
    document,
    { coveredSnapshot: bridge } as unknown as NativeUIPlugin,
    listen as NativeUIPlugin['addListener'],
    callbacks,
  );
  managers.push(manager);
  return {
    manager,
    button,
    candidate,
    bridge,
    capture,
    callbacks,
    interaction: (event: WebProjectionInteraction) => interaction(event),
    touch: (active: boolean) => interaction({ active }),
  };
};
test('missing image keeps Web projection without waiting or capturing', async () => {
  const f = await fixture();
  f.manager.begin();
  expect(f.manager.token).toBeUndefined();
  expect(projectionState.imageOwns(f.button)).toBe(false);
  expect(f.bridge).not.toHaveBeenCalled();
});
test('pins the pre-touch image across disabled updates and restores ownership on dismissal', async () => {
  const f = await fixture();
  f.manager.consider(1, [f.candidate]);
  await drain();
  f.touch(true);
  f.button.setAttribute('disabled', '');
  f.manager.consider(2, [f.candidate]);
  await drain();
  f.touch(false);
  const started = f.manager.begin();
  await drain();
  await started;
  expect(f.bridge.mock.calls.filter(([args]) => args.action === 'prepare')).toHaveLength(1);
  expect(f.manager.token).toBe('image-1');
  expect(projectionState.imageOwns(f.button)).toBe(true);
  f.manager.begin();
  f.manager.end();
  await vi.advanceTimersByTimeAsync(40);
  f.manager.updated(undefined, ['button'], 3);
  await drain();
  expect(projectionState.imageOwns(f.button)).toBe(false);
  expect(f.bridge).toHaveBeenCalledWith({ action: 'restored', token: 'image-1' });
});
test('keeps the Native return copy through the Web image removal paint', async () => {
  const f = await fixture();
  f.manager.consider(1, [f.candidate]);
  await drain();
  f.manager.begin();
  await drain();
  f.manager.end();
  f.manager.updated(undefined, ['button'], 2);
  expect(f.button.hasAttribute('data-native-ui-snapshot-visible')).toBe(false);
  expect(f.bridge).not.toHaveBeenCalledWith({ action: 'restored', token: 'image-1' });
  await vi.advanceTimersToNextFrame();
  expect(f.bridge).not.toHaveBeenCalledWith({ action: 'restored', token: 'image-1' });
  await vi.advanceTimersToNextFrame();
  expect(f.bridge).toHaveBeenCalledWith({ action: 'restored', token: 'image-1' });
});
test('a queued return acknowledgement cannot retire a reopened cover', async () => {
  const f = await fixture();
  f.manager.consider(1, [f.candidate]);
  await drain();
  f.manager.begin();
  await drain();
  f.manager.end();
  f.manager.updated(undefined, ['button'], 2);
  f.manager.begin();
  const actions = f.bridge.mock.calls.map(([args]) => args.action);
  expect(actions.lastIndexOf('restored')).toBeLessThan(actions.lastIndexOf('cover'));
  await drain();
  expect(f.bridge.mock.calls.filter(([args]) => args.action === 'restored')).toHaveLength(1);
});
test('late capture cannot replace the missing pre-touch image', async () => {
  const f = await fixture();
  let finish!: (value: ReturnType<typeof f.capture>) => void;
  f.bridge.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  f.manager.consider(1, [f.candidate]);
  await drain();
  f.touch(true);
  f.touch(false);
  finish(f.capture());
  await vi.advanceTimersByTimeAsync(0);
  f.manager.begin();
  expect(f.manager.token).toBeUndefined();
  expect(projectionState.imageOwns(f.button)).toBe(false);
  expect(f.bridge).toHaveBeenCalledWith({ action: 'release', token: 'image-1' });
});
test('newer revision during capture is prepared after the old capture settles', async () => {
  const f = await fixture();
  let finish!: (value: ReturnType<typeof f.capture>) => void;
  f.bridge.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  f.manager.consider(1, [f.candidate]);
  await drain();
  f.manager.consider(2, [f.candidate]);
  await drain();
  finish(f.capture());
  await drain();
  expect(f.bridge.mock.calls.filter(([args]) => args.action === 'prepare')).toHaveLength(2);
  const begun = f.manager.begin();
  await drain();
  await begun;
  expect(f.manager.token).toBe('image-2');
});

test('destroy during capture releases a late file without adopting it', async () => {
  const f = await fixture();
  let finish!: (value: ReturnType<typeof f.capture>) => void;
  f.bridge.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  f.manager.consider(1, [f.candidate]);
  await drain();
  await f.manager.destroy();
  finish(f.capture());
  await drain();
  f.manager.begin();
  expect(f.manager.token).toBeUndefined();
  expect(projectionState.imageOwns(f.button)).toBe(false);
  expect(f.bridge).toHaveBeenCalledWith({ action: 'release', token: 'image-1' });
});

test('incomplete image coverage keeps Web projection and releases the capture', async () => {
  const f = await fixture();
  const second = document.createElement('ion-button');
  document.body.append(second);
  f.manager.consider(1, [f.candidate, createCandidate(second, 'button', () => 'second')]);
  await drain();
  f.manager.begin();
  expect(f.manager.token).toBeUndefined();
  expect(projectionState.imageOwns(f.button)).toBe(false);
  expect(f.bridge).toHaveBeenCalledWith({ action: 'release', token: 'image-1' });
});

test.each([undefined, 'vertical-bars'] as const)('tab bars prepare and present pixels with placement %s', async (placement) => {
  const f = await fixture();
  const tabs = document.createElement('ion-tab-bar');
  f.button.replaceWith(tabs);
  const candidate = createCandidate(tabs, 'tab-bar', () => 'button');
  candidate.control.placement = placement;
  const target = placement ? document.createElement('div') : tabs;
  if (placement) {
    document.body.append(target);
    projectionState.setTarget(tabs, target);
  }
  f.manager.consider(1, [candidate]);
  await drain();
  expect(f.bridge).toHaveBeenCalledWith(expect.objectContaining({ action: 'prepare', ids: ['button'], revision: 1 }));
  expect(target.hasAttribute('data-native-ui-snapshot')).toBe(true);
  f.manager.begin();
  await drain();
  expect(projectionState.imageOwns(tabs)).toBe(true);
  expect(target.hasAttribute('data-native-ui-snapshot-visible')).toBe(true);
});

test('layout or appearance changes block presentation but retain the completed baseline', async () => {
  const f = await fixture();
  f.manager.consider(1, [f.candidate]);
  await drain();
  f.candidate.control.dark = !f.candidate.control.dark;
  f.manager.consider(2, [f.candidate]);
  f.manager.begin();
  expect(f.manager.token).toBeUndefined();
  expect(f.bridge).not.toHaveBeenCalledWith({ action: 'release', token: 'image-1' });
  await drain();
  expect(f.manager.token).toBe('image-2');
  expect(f.bridge).toHaveBeenCalledWith({ action: 'release', token: 'image-1' });
});

test('an unfinished replacement never holds up presentation of the last completed image', async () => {
  const f = await fixture();
  f.manager.consider(1, [f.candidate]);
  await drain();
  let finish!: (result: ReturnType<typeof f.capture>) => void;
  f.bridge.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  f.manager.consider(2, [f.candidate]);
  await drain();
  f.manager.begin();
  expect(f.manager.token).toBe('image-1');
  finish(f.capture());
  await drain();
  expect(f.manager.token).toBe('image-1');
  expect(f.bridge).toHaveBeenCalledWith({ action: 'release', token: 'image-2' });
});

test('invalidation during restoration does not strand the next prepared image', async () => {
  const f = await fixture();
  f.manager.consider(1, [f.candidate]);
  await drain();
  f.manager.begin();
  f.manager.end();
  f.manager.invalidate();
  f.manager.updated(undefined, ['button'], 3);
  f.manager.consider(2, [f.candidate]);
  await drain();
  f.manager.begin();
  expect(f.manager.token).toBe('image-2');
});
test.each([false, true])('reopening retires only accepted returns (acknowledged: %s)', async (acknowledged) => {
  const f = await fixture();
  f.manager.consider(1, [f.candidate]);
  await drain();
  f.manager.begin();
  f.manager.end();
  if (acknowledged) {
    await vi.advanceTimersByTimeAsync(40);
    f.manager.updated(undefined, ['button'], 3);
  }
  f.manager.begin();
  expect(f.manager.token).toBe('image-1');
  if (acknowledged) expect(f.bridge).toHaveBeenCalledWith({ action: 'restored', token: 'image-1' });
  else expect(f.bridge).not.toHaveBeenCalledWith({ action: 'restored', token: 'image-1' });
  expect(f.bridge.mock.calls.filter(([request]) => request.action === 'cover')).toHaveLength(2);
  expect(f.bridge).not.toHaveBeenCalledWith({ action: 'release', token: 'image-1' });
});

test('a stalled native restoration releases the image and Web ownership promptly', async () => {
  const f = await fixture();
  f.manager.consider(1, [f.candidate]);
  await drain();
  f.manager.begin();
  f.manager.end();
  await vi.advanceTimersByTimeAsync(251);
  expect(f.manager.token).toBeUndefined();
  expect(projectionState.imageOwns(f.button)).toBe(false);
  f.manager.consider(2, [f.candidate]);
  await drain();
  f.manager.begin();
  expect(f.manager.token).toBe('image-2');
});

test('covered visual belongs to its source surface and does not append a foreground image', async () => {
  const f = await fixture();
  const page = document.createElement('section');
  page.className = 'ion-page';
  document.body.append(page);
  page.append(f.button);
  f.manager.consider(1, [f.candidate]);
  await drain();
  f.manager.begin();
  expect(f.button.hasAttribute('data-native-ui-snapshot')).toBe(true);
  expect(page.hasAttribute('data-native-ui-snapshot')).toBe(false);
  expect(f.button.querySelector('[data-native-ui-projection-node]')).not.toBeNull();
  expect(page.querySelector(':scope > img')).toBeNull();
  f.manager.invalidate();
  expect(page.hasAttribute('data-native-ui-snapshot')).toBe(false);
  expect(f.button.hasAttribute('data-native-ui-snapshot-source')).toBe(false);
  expect(projectionState.preparedOwners.includes(f.button)).toBe(false);
});

test('handoff uses the prepared capture without waiting for the native reply', async () => {
  const f = await fixture();
  f.manager.consider(1, [f.candidate]);
  await drain();
  f.bridge.mockImplementation(async (args) => (args.action === 'cover' ? new Promise(() => {}) : { shown: true }));
  f.manager.begin();
  expect(projectionState.imageOwns(f.button)).toBe(true);
  expect(f.bridge).toHaveBeenCalledWith({ action: 'cover', token: 'image-1' });
  expect(f.manager.handoffPending).toBe(true);
  expect(f.button.hasAttribute('data-native-ui-snapshot-visible')).toBe(false);
  await vi.advanceTimersByTimeAsync(20);
  expect(f.bridge).not.toHaveBeenCalledWith({ action: 'painted', token: 'image-1' });
  expect(f.manager.handoffPending).toBe(false);
});

test('invalidating a prepared or active image clears ownership and cancels the pending handoff', async () => {
  const f = await fixture();
  f.manager.consider(1, [f.candidate]);
  await drain();
  expect(projectionState.preparedOwners.includes(f.button)).toBe(true);
  f.manager.invalidate();
  expect(projectionState.preparedOwners.includes(f.button)).toBe(false);
  f.manager.begin();
  expect(f.manager.token).toBeUndefined();
  expect(f.bridge).toHaveBeenCalledWith({ action: 'release', token: 'image-1' });
  f.manager.end();
  f.manager.consider(2, [f.candidate]);
  await drain();
  f.manager.begin();
  f.manager.invalidate();
  await drain();
  expect(f.manager.handoffPending).toBe(false);
  expect(f.bridge.mock.calls.filter(([args]) => args.action === 'painted')).toHaveLength(0);
  expect(f.bridge).toHaveBeenCalledWith({ action: 'release', token: 'image-2' });
  expect(projectionState.imageOwns(f.button)).toBe(false);
});

test('preparing an image leaves source styles intact until the handoff', async () => {
  const f = await fixture();
  f.button.style.filter = 'blur(1px)';
  f.button.style.transform = 'translateZ(0)';
  f.button.style.overflow = 'hidden';
  f.manager.consider(1, [f.candidate]);
  await drain();
  expect(getComputedStyle(f.button).filter).toBe('blur(1px)');
  expect(getComputedStyle(f.button).overflow).toBe('hidden');
  expect(f.button.hasAttribute('data-native-ui-snapshot-source')).toBe(false);
  f.manager.begin();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.button.hasAttribute('data-native-ui-snapshot-visible')).toBe(true);
  expect(getComputedStyle(f.button).transform).toBe('translateZ(0)');
  f.manager.invalidate();
  expect(getComputedStyle(f.button).filter).toBe('blur(1px)');
  expect(getComputedStyle(f.button).overflow).toBe('hidden');
});

test.each(['declined', 'rejected'] as const)('a %s native cover releases ownership and resumes reconciliation', async (outcome) => {
  const f = await fixture();
  f.manager.consider(1, [f.candidate]);
  await drain();
  if (outcome === 'rejected') f.bridge.mockRejectedValueOnce(new Error('bridge unavailable'));
  else f.bridge.mockResolvedValueOnce({ shown: false });
  f.manager.begin();
  await drain();
  expect(f.manager.token).toBeUndefined();
  expect(projectionState.imageOwns(f.button)).toBe(false);
  expect(f.manager.handoffPending).toBe(false);
  expect(f.button.hasAttribute('data-native-ui-snapshot')).toBe(false);
  expect(f.callbacks.wake).toHaveBeenCalled();
});

test('moving modal keeps the background cache and resumes only after its own controls return', async () => {
  const background = await fixture();
  background.manager.consider(1, [background.candidate]);
  await drain();
  background.manager.begin();
  await drain();
  const modal = document.createElement('ion-modal');
  document.body.append(modal);
  const foreground = await fixture(modal);
  const clone = projectionState.getTarget(foreground.button)!;
  clone.getBoundingClientRect = () => DOMRect.fromRect({ x: 13, y: 14, width: 48, height: 48 });
  foreground.manager.consider(2, [foreground.candidate]);
  await drain();
  expect(projectionState.preparedOwners.includes(background.button)).toBe(true);
  expect(projectionState.preparedOwners.includes(foreground.button)).toBe(true);
  foreground.manager.begin();
  await drain();
  expect(foreground.bridge).toHaveBeenCalledWith(
    expect.objectContaining({
      action: 'cover',
      token: 'image-1',
      transient: true,
      viewportWidth: window.innerWidth,
      parts: [expect.objectContaining({ ids: ['button'], x: 1, y: 2, width: 50, height: 40 })],
    }),
  );
  expect(projectionState.imageOwns(background.button)).toBe(true);
  clone.getBoundingClientRect = () => DOMRect.fromRect({ x: 394, y: 339, width: 48, height: 48 });
  foreground.bridge.mockImplementation(async (args) => (args.action === 'restore' ? new Promise(() => {}) : { shown: true }));
  foreground.manager.end();
  expect(projectionState.imageOwns(foreground.button)).toBe(false);
  expect(projectionState.imageOwns(background.button)).toBe(true);
  expect(foreground.bridge).toHaveBeenCalledWith(
    expect.objectContaining({ action: 'restore', token: 'image-1', parts: [expect.objectContaining({ ids: ['button'] })] }),
  );
  foreground.manager.updated(background.manager.token, [], 3);
  foreground.manager.updated(background.manager.token, ['button'], 2);
  expect(clone.hasAttribute('data-native-ui-snapshot-visible')).toBe(true);
  foreground.manager.updated(background.manager.token, ['button'], 3);
  expect(clone.hasAttribute('data-native-ui-snapshot-visible')).toBe(false);
  expect(projectionState.preparedOwners.includes(background.button)).toBe(true);
  expect(projectionState.imageOwns(background.button)).toBe(true);
  await foreground.manager.destroy();
  expect(foreground.bridge.mock.calls.some(([args]) => args.action === 'reset')).toBe(false);
});

test('projection clone styling does not recapture Native, while source changes still invalidate it', () => {
  const source = document.createElement('ion-button');
  source.setAttribute('data-native-ui-snapshot', 'source');
  const clone = document.createElement('ion-button');
  clone.className = 'ion-cloned-element';
  document.body.append(source, clone);
  const observer = new MutationObserver(() => {});
  observer.observe(document.body, { subtree: true, attributes: true, childList: true });
  clone.style.left = '394px';
  source.setAttribute('disabled', '');
  const sheet = document.createElement('style');
  sheet.setAttribute('data-native-ui-snapshot', '');
  document.body.append(sheet);
  sheet.textContent = 'button::before { left: 10px; }';
  sheet.remove();
  const records = observer.takeRecords();
  observer.disconnect();
  expect(records.map(isProjectionMutation)).toEqual([true, false, true, true, true]);
});

test.each(['segment', 'floating-action-button'] as const)('%s reuses the prepared component image', async (kind) => {
  const f = await fixture();
  f.candidate.control.kind = kind;
  f.manager.consider(1, [f.candidate]);
  await drain();
  expect(f.bridge).toHaveBeenCalledWith(expect.objectContaining({ action: 'prepare', ids: ['button'] }));
  f.manager.begin();
  await vi.advanceTimersByTimeAsync(0);
  expect(projectionState.imageOwns(f.button)).toBe(true);
  expect(f.button.hasAttribute('data-native-ui-snapshot-visible')).toBe(true);
});

test('an overlay retirement cannot invalidate the prepared pre-overlay layout', async () => {
  const f = await fixture();
  f.manager.consider(1, [f.candidate]);
  await drain();
  f.callbacks.blocked.mockReturnValue(true);
  f.manager.consider(2, []);
  f.manager.begin();
  expect(f.bridge).toHaveBeenCalledWith({ action: 'cover', token: 'image-1' });
  expect(projectionState.imageOwns(f.button)).toBe(true);
});

test.each(['button', 'button-group', 'back-button', 'menu-button', 'tab-bar', 'segment', 'floating-action-button', 'extension'] as const)(
  '%s restoration keeps its image until a complete post-resume Native acknowledgement',
  async (kind) => {
    const f = await fixture();
    f.candidate.control.kind = kind;
    f.manager.consider(2, [f.candidate]);
    await drain();
    f.manager.begin();
    await vi.advanceTimersByTimeAsync(0);
    f.manager.end();
    f.manager.updated(undefined, ['button'], 2);
    expect(f.button.hasAttribute('data-native-ui-snapshot-visible')).toBe(true);
    f.manager.updated(undefined, [], 3);
    expect(f.button.hasAttribute('data-native-ui-snapshot-visible')).toBe(true);
    f.manager.updated(undefined, ['button'], 4);
    expect(f.button.hasAttribute('data-native-ui-snapshot-visible')).toBe(false);
  },
);

test('an unrelated surface layout does not discard the last prepared image', async () => {
  const f = await fixture();
  const modal = document.createElement('ion-modal');
  document.body.append(modal);
  const control = document.createElement('ion-button');
  modal.append(control);
  const unrelated = createCandidate(control, 'button', () => 'other');
  f.manager.consider(1, [f.candidate, unrelated]);
  await drain();
  unrelated.control.x += 20;
  f.manager.consider(2, [f.candidate, unrelated]);
  f.manager.begin();
  expect(f.manager.token).toBe('image-1');
});

test('cache retirement preserves the host-owned prepared marker', async () => {
  const modal = document.createElement('ion-modal');
  document.body.append(modal);
  const f = await fixture(modal);
  const clone = projectionState.getTarget(f.button)!;
  clone.setAttribute('data-native-ui-proxy-prepared', '');
  f.manager.consider(1, [f.candidate]);
  await drain();
  expect(clone.hasAttribute('data-native-ui-proxy-prepared')).toBe(true);
  f.manager.invalidate();
  expect(clone.hasAttribute('data-native-ui-snapshot')).toBe(false);
  expect(clone.hasAttribute('data-native-ui-snapshot-visible')).toBe(false);
  expect(clone.hasAttribute('data-native-ui-proxy-prepared')).toBe(true);
  expect(projectionState.preparedOwners.includes(f.button)).toBe(false);
});

test('a departing modal image cannot restore onto the newly exposed modal', async () => {
  const modal = document.createElement('ion-modal');
  const parent = document.createElement('ion-modal');
  document.body.append(parent, modal);
  const f = await fixture(modal);
  f.manager.consider(1, [f.candidate]);
  await drain();
  f.manager.begin();
  await drain();
  parent.append(f.button);
  f.manager.end();
  expect(f.bridge.mock.calls.some(([args]) => args.action === 'restore')).toBe(false);
  expect(projectionState.imageOwns(f.button)).toBe(false);
  expect(f.manager.token).toBeUndefined();
});

test('a cached modal image cannot be adopted by another modal', async () => {
  const modal = document.createElement('ion-modal');
  const next = document.createElement('ion-modal');
  document.body.append(modal, next);
  const f = await fixture(modal);
  f.manager.consider(1, [f.candidate]);
  await drain();
  next.append(f.button);
  f.manager.begin();
  expect(f.manager.token).toBeUndefined();
  expect(f.bridge.mock.calls.some(([args]) => args.action === 'cover')).toBe(false);
});

test('rapid reopening reuses the completed image while its replacement is pending', async () => {
  const f = await fixture();
  f.manager.consider(1, [f.candidate]);
  await drain();
  f.manager.begin();
  await drain();
  f.manager.end();
  f.manager.updated(undefined, ['button'], 2);
  f.manager.begin();
  expect(f.manager.token).toBe('image-1');
  expect(f.bridge).not.toHaveBeenCalledWith({ action: 'release', token: 'image-1' });
  expect(f.bridge.mock.calls.filter(([args]) => args.action === 'prepare')).toHaveLength(1);
});

test('card images follow the existing fallback proxy without moving source controls', async () => {
  const f = await fixture();
  const page = document.createElement('main');
  document.body.append(page);
  const proxy = document.createElement('ion-button');
  proxy.className = 'ion-cloned-element';
  document.body.append(proxy);
  proxy.getBoundingClientRect = () =>
    DOMRect.fromRect({ x: proxy.parentElement === page ? 8 : 0, y: proxy.parentElement === page ? 20 : 0, width: 50, height: 40 });
  projectionState.setTarget(f.button, proxy);
  f.candidate.control.placement = 'vertical-bars';
  f.manager.consider(1, [f.candidate]);
  await drain();
  const originalParent = f.button.parentElement;
  f.manager.begin(page);
  expect(proxy.parentElement).toBe(page);
  expect(f.button.parentElement).toBe(originalParent);
  expect(proxy.querySelector('[data-native-ui-projection-node]')).not.toBeNull();
  expect(projectionState.imageOwns(f.button)).toBe(true);
  expect(f.bridge.mock.calls.filter(([args]) => args.action === 'prepare')).toHaveLength(1);
  f.manager.end();
  f.manager.updated(undefined, ['button'], 2);
  expect(proxy.parentElement).toBe(document.body);
  expect(projectionState.imageOwns(f.button)).toBe(false);
  f.manager.begin(page);
  expect(page.querySelector('ion-button')).toBe(proxy);
  expect(page.querySelectorAll('ion-button')).toHaveLength(1);
  f.manager.invalidate();
  expect(proxy.parentElement).toBe(document.body);
});

test.each(['cover-false', 'cover-error', 'painted-error'])('ignores a previous presentation reply after cache reuse: %s', async (reply) => {
  const f = await fixture();
  f.manager.consider(1, [f.candidate]);
  await drain();
  let finish!: (value: { shown: boolean }) => void;
  let fail!: (reason: Error) => void;
  const pending = new Promise<{ shown: boolean }>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  if (reply === 'painted-error') f.bridge.mockImplementationOnce(async () => ({ shown: true }));
  f.bridge.mockImplementationOnce(() => pending);
  f.manager.begin();
  await vi.advanceTimersByTimeAsync(20);
  f.manager.end();
  f.manager.updated(undefined, ['button'], 2);
  f.manager.begin();
  expect(f.manager.token).toBe('image-1');
  if (reply === 'cover-false') finish({ shown: false });
  else fail(new Error('Delayed previous presentation failure'));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.manager.token).toBe('image-1');
  expect(projectionState.imageOwns(f.button)).toBe(true);
  expect(f.button.hasAttribute('data-native-ui-snapshot-visible')).toBe(true);
});

test('a source moved from rail to element keeps its image on the source after target notifications', async () => {
  const f = await fixture();
  const proxy = document.createElement('button');
  document.body.append(proxy);
  projectionState.setTarget(f.button, proxy);
  f.candidate.control.placement = 'vertical-bars';
  f.manager.consider(1, [f.candidate]);
  await drain();
  expect(proxy.hasAttribute('data-native-ui-snapshot')).toBe(true);
  proxy.remove();
  f.candidate.control.placement = undefined;
  f.manager.consider(2, [f.candidate]);
  await drain();
  expect(f.button.hasAttribute('data-native-ui-snapshot')).toBe(true);
  f.manager.begin();
  window.dispatchEvent(new Event('nativeUISnapshotTargetsChange'));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.button.hasAttribute('data-native-ui-snapshot-visible')).toBe(true);
  expect(proxy.hasAttribute('data-native-ui-snapshot-visible')).toBe(false);
  f.manager.end();
  f.manager.updated(undefined, ['button'], 3);
  expect(f.button.hasAttribute('data-native-ui-snapshot-visible')).toBe(false);
});

test('engine base stylesheet insertion and removal are not source visual changes', () => {
  const observer = new MutationObserver(() => {});
  observer.observe(document.head, { childList: true });
  const style = document.createElement('style');
  style.setAttribute('data-native-ui-snapshot-base', '');
  document.head.append(style);
  style.remove();
  expect(observer.takeRecords().map(isProjectionMutation)).toEqual([true, true]);
  observer.disconnect();
});

test.each(['rejected', 'ack'])('card restores sibling fallback order after %s', async (completion) => {
  const f = await fixture();
  const surface = document.createElement('main');
  const parent = document.createElement('aside');
  const second = document.createElement('ion-button');
  document.body.append(surface, parent, second);
  const sources = [f.button, second];
  const proxies = sources.map((source) => {
    const proxy = document.createElement('ion-button');
    proxy.className = 'ion-cloned-element';
    parent.append(proxy);
    projectionState.setTarget(source, proxy);
    return proxy;
  });
  const tail = document.createElement('span');
  parent.append(tail);
  const candidates = sources.map((source, index) => {
    const candidate = createCandidate(source, 'button', () => String(index));
    candidate.control.placement = 'vertical-bars';
    return candidate;
  });
  f.bridge.mockImplementation(async (args) =>
    args.action === 'prepare'
      ? {
          token: 'pair',
          parts: candidates.map((candidate, index) => ({
            ids: [candidate.control.id],
            url: 'file:///snapshot.png',
            x: index * 50,
            y: 2,
            width: 50,
            height: 40,
          })),
        }
      : { shown: completion !== 'rejected' },
  );
  f.manager.consider(1, candidates);
  await drain();
  f.manager.begin(surface);
  expect([...surface.children]).toEqual(proxies);
  await vi.advanceTimersByTimeAsync(0);
  if (completion === 'ack') {
    f.manager.end();
    f.manager.updated(
      undefined,
      candidates.map((candidate) => candidate.control.id),
      2,
    );
  }
  expect([...parent.children]).toEqual([...proxies, tail]);
  expect(surface.children).toHaveLength(0);
});

test('retained engine image mutations do not invalidate captures, but author changes still do', () => {
  const source = document.createElement('div');
  document.body.append(source);
  const observer = new MutationObserver(() => {});
  observer.observe(source, { subtree: true, attributes: true, childList: true });
  const image = document.createElement('img');
  image.setAttribute('data-native-ui-projection-node', '');
  source.append(image);
  image.style.opacity = '1';
  image.setAttribute('src', 'prepared.png');
  source.setAttribute('data-native-ui-snapshot-content', '');
  source.setAttribute('data-native-ui-snapshot-positioned', '');
  image.remove();
  const authorImage = document.createElement('img');
  source.append(authorImage);
  authorImage.setAttribute('src', 'author.png');
  source.setAttribute('disabled', '');
  expect(observer.takeRecords().map(isProjectionMutation)).toEqual([true, true, true, true, true, true, false, false, false]);
  observer.disconnect();
  source.remove();
});

test('pre-dispatch pins a processing capture across contact and DOM revisions', async () => {
  const f = await fixture();
  let finish!: (value: ReturnType<typeof f.capture>) => void;
  f.bridge.mockImplementation(async (args) =>
    args.action === 'prepare'
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : { shown: true },
  );
  f.manager.consider(1, [f.candidate]);
  await vi.advanceTimersByTimeAsync(1);
  f.interaction({ active: false, capturePolicy: 'preinteraction' });
  await vi.advanceTimersByTimeAsync(1);
  const request = f.bridge.mock.calls.find(([args]) => args.action === 'prepare')![0] as { captureID: string; captureDelayMs: number };
  expect(request.captureDelayMs).toBe(50);
  f.interaction({ active: true, captureID: request.captureID, captureState: 'processing' });
  f.touch(true); // The ordinary gesture observer must not unpin the early selection.
  f.manager.consider(2, [f.candidate]);
  f.manager.begin();
  finish(f.capture());
  await drain();
  expect(f.manager.token).toBe('image-1');
  expect(f.bridge.mock.calls.filter(([args]) => args.action === 'prepare')).toHaveLength(1);
});

test('source invalidation rejects a pinned late completion', async () => {
  const f = await fixture();
  let finish!: (value: ReturnType<typeof f.capture>) => void;
  f.bridge.mockImplementation(async (args) =>
    args.action === 'prepare'
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : { shown: true },
  );
  f.manager.consider(1, [f.candidate]);
  await vi.advanceTimersByTimeAsync(1);
  f.interaction({ active: false, capturePolicy: 'preinteraction' });
  await vi.advanceTimersByTimeAsync(1);
  const request = f.bridge.mock.calls.find(([args]) => args.action === 'prepare')![0] as { captureID: string };
  f.interaction({ active: true, captureID: request.captureID });
  f.manager.invalidate(true);
  finish(f.capture());
  await drain();
  f.manager.begin();
  expect(f.manager.token).toBeUndefined();
  expect(f.bridge).toHaveBeenCalledWith({ action: 'release', token: 'image-1' });
});

test('a newer capture wins when an obsolete conversion completes last', async () => {
  const f = await fixture();
  const finishes: ((value: ReturnType<typeof f.capture>) => void)[] = [];
  f.bridge.mockImplementation(async (args) =>
    args.action === 'prepare'
      ? new Promise((resolve) => {
          finishes.push(resolve);
        })
      : { shown: true },
  );
  f.manager.consider(1, [f.candidate]);
  await vi.advanceTimersByTimeAsync(1);
  f.interaction({ active: false, capturePolicy: 'preinteraction' });
  await vi.advanceTimersByTimeAsync(1);
  f.manager.consider(2, [f.candidate]);
  await vi.advanceTimersByTimeAsync(1);
  expect(finishes).toHaveLength(2);
  finishes[1](f.capture());
  await vi.advanceTimersByTimeAsync(1);
  finishes[0](f.capture());
  await vi.advanceTimersByTimeAsync(1);
  f.manager.begin();
  expect(f.manager.token).toBe('image-1');
  expect(f.bridge).toHaveBeenCalledWith({ action: 'release', token: 'image-2' });
});

test('background DOM changes rearm capture while projection mutations do not loop', async () => {
  const f = await fixture();
  f.manager.consider(1, [f.candidate]);
  await vi.advanceTimersByTimeAsync(1);
  f.interaction({ active: false, capturePolicy: 'preinteraction' });
  await drain();
  const before = f.bridge.mock.calls.filter(([args]) => args.action === 'prepare').length;
  await drain();
  expect(f.bridge.mock.calls.filter(([args]) => args.action === 'prepare')).toHaveLength(before);
  document.body.style.backgroundColor = 'blue';
  await drain();
  expect(f.bridge.mock.calls.filter(([args]) => args.action === 'prepare')).toHaveLength(before + 1);
});

test('syncing a prehidden Vertical Bars action after capture stays idle until the page changes', async () => {
  document.body.innerHTML = `<ion-app class="ios-theme-vertical-bars"><main class="ion-page">
    <ion-header><ion-toolbar><ion-buttons><ion-button class="ios"><ion-icon slot="icon-only"></ion-icon></ion-button></ion-buttons></ion-toolbar></ion-header>
  </main></ion-app>`;
  const action = document.querySelector('ion-button')!;
  action.classList.add(prehiddenClass);
  for (const element of [document.querySelector('ion-buttons')!, action]) {
    element.getBoundingClientRect = () => DOMRect.fromRect({ width: 44, height: 44 });
    setVerticalBarsPlacement(element, true);
  }
  const rail = createVerticalBarsWebProjection(document, {});
  try {
    await drain();
    expect(document.querySelector('.ion-cloned-element')).not.toBeNull();
    const f = await fixture();
    const prepares = () => f.bridge.mock.calls.filter(([args]) => args.action === 'prepare');
    f.manager.consider(1, [f.candidate]);
    await vi.advanceTimersByTimeAsync(1);
    f.interaction({ active: false, capturePolicy: 'preinteraction' });
    await drain();
    expect(prepares()).toHaveLength(1);
    action.classList.add('native-ui-custom');
    await drain();
    expect(prepares()).toHaveLength(2);
  } finally {
    await rail.destroy();
  }
});

test('direct native-ui surfaces used by Capacitor ignore proxy and prehide writes without hiding changes from other namespaces', async () => {
  const proxy = document.createElement('div');
  proxy.setAttribute('data-native-ui-proxy', 'button');
  const button = document.createElement('button');
  button.className = 'ios';
  document.body.append(proxy, button);
  const changes = async (namespace: string) => {
    const send = vi.fn(async () => ({}));
    const manager = await createWebProjectionSurface(
      {
        send,
        listen: async (listener) => {
          listener({ active: false, capturePolicy: 'preinteraction' });
          return { remove() {} };
        },
      },
      { namespace, target: ({ element }) => element, wake: vi.fn(), blocked: () => true },
    );
    managers.push(manager);
    manager.consider(1, [createCandidate(button, 'button', () => 'button')]);
    await drain();
    return send.mockClear();
  };
  const native = await changes('native-ui');
  const standalone = await changes('standalone');
  proxy.textContent = 'updated';
  button.classList.add(prehiddenClass);
  await drain();
  expect(native).not.toHaveBeenCalled();
  expect(standalone).toHaveBeenCalledWith(expect.objectContaining({ action: 'change' }));
  button.classList.remove(prehiddenClass);
  button.classList.add('active');
  await drain();
  expect(native).toHaveBeenCalledWith(expect.objectContaining({ action: 'change' }));
});

test('another surface contact cannot steal this surface capture ownership', async () => {
  const f = await fixture();
  f.manager.consider(1, [f.candidate]);
  await drain();
  f.interaction({ active: false, capturePolicy: 'preinteraction' });
  f.interaction({ active: true, captureID: 'foreign', captureOwner: 'another-surface' });
  f.manager.begin();
  expect(f.manager.token).toBe('image-1');
});

test('projection image load does not rearm capture but a background image load does', async () => {
  const f = await fixture();
  f.manager.consider(1, [f.candidate]);
  await drain();
  f.interaction({ active: false, capturePolicy: 'preinteraction' });
  const before = f.bridge.mock.calls.filter(([args]) => args.action === 'prepare').length;
  const image = document.querySelector('[data-native-ui-projection-node]')!;
  image.dispatchEvent(new Event('load', { bubbles: true }));
  await drain();
  expect(f.bridge.mock.calls.filter(([args]) => args.action === 'prepare')).toHaveLength(before);
  document.body.dispatchEvent(new Event('load', { bubbles: true }));
  await drain();
  expect(f.bridge.mock.calls.filter(([args]) => args.action === 'prepare')).toHaveLength(before + 1);
});

test('modal proxy reuses acknowledged PNG pixels without decoding them twice', async () => {
  const modal = document.createElement('ion-modal');
  document.body.append(modal);
  const f = await fixture(modal);
  f.manager.consider(1, [f.candidate]);
  await drain();
  const image = document.querySelector<HTMLImageElement>('[data-native-ui-projection-node]')!;
  Object.defineProperties(image, { complete: { value: true }, naturalWidth: { value: 50 } });
  const decode = vi.mocked(HTMLImageElement.prototype.decode);
  expect(decode).toHaveBeenCalledTimes(1);
  f.bridge.mockImplementation(async (args) => (args.action === 'prepare' ? { ...f.capture(), reused: true } : { shown: true }));
  f.manager.changed();
  await drain();
  expect(decode).toHaveBeenCalledTimes(1);
  expect(document.querySelector('[data-native-ui-projection-node]')).toBe(image);
  const started = f.manager.begin();
  await drain();
  await started;
  expect(f.manager.token).toBe('image-2');
});

test('iframe projection updates and image loads do not rearm capture, but author changes do', async () => {
  const iframe = document.createElement('iframe');
  document.body.append(iframe);
  const doc = iframe.contentDocument!;
  const frame = iframe.contentWindow! as Window & typeof globalThis;
  frame.Element.prototype.getAnimations = () => [];
  Object.defineProperty(frame.HTMLImageElement.prototype, 'decode', { configurable: true, value: vi.fn().mockResolvedValue(undefined) });
  vi.spyOn(frame.HTMLImageElement.prototype, 'getBoundingClientRect').mockReturnValue(
    DOMRect.fromRect({ x: 1, y: 2, width: 50, height: 40 }),
  );
  const button = doc.createElement('button');
  doc.body.append(button);
  const candidate = createCandidate(button, 'button', () => 'button');
  let interaction: (event: WebProjectionInteraction) => void = () => {};
  let serial = 0;
  const send = vi.fn(async (args: { action: string }) =>
    args.action === 'prepare'
      ? {
          token: `frame-${++serial}`,
          parts: [{ ids: ['button'], url: 'file:///snapshot.png', x: 1, y: 2, width: 50, height: 40 }],
        }
      : { shown: true },
  );
  const manager = await createWebProjectionSurface(
    {
      send,
      listen: async (callback) => {
        interaction = callback;
        return { remove: async () => {} };
      },
    },
    { namespace: 'frame-ui', target: ({ element }) => element, wake: vi.fn(), blocked: () => false },
  );
  managers.push(manager);
  manager.consider(1, [candidate]);
  await drain();
  interaction({ active: false, capturePolicy: 'preinteraction' });
  manager.changed();
  await drain();
  const count = () => send.mock.calls.filter(([args]) => args.action === 'prepare').length;
  const prepared = count();
  const image = doc.querySelector('[data-native-ui-projection-node]')!;
  expect(image).not.toBeInstanceOf(Element);
  expect(image).toBeInstanceOf(frame.Element);
  image.dispatchEvent(new frame.Event('load', { bubbles: true }));
  await drain();
  expect(count()).toBe(prepared);
  doc.body.style.backgroundColor = 'blue';
  await drain();
  expect(count()).toBe(prepared + 1);
  await drain();
  expect(count()).toBe(prepared + 1);
});

test.each(['ready', 'processing'] as const)('appearance reconciliation preserves the %s pre-contact capture', async (state) => {
  const f = await fixture();
  f.manager.consider(1, [f.candidate]);
  await drain();
  f.interaction({ active: false, capturePolicy: 'preinteraction' });
  let finish: ((value: ReturnType<typeof f.capture>) => void) | undefined;
  if (state === 'processing') {
    f.bridge.mockImplementation(async (args) =>
      args.action === 'prepare'
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : { shown: true },
    );
    f.manager.changed();
    await vi.advanceTimersByTimeAsync(1);
  }
  const request = f.bridge.mock.calls.filter(([args]) => args.action === 'prepare').at(-1)![0] as { captureID: string };
  f.interaction({ active: true, captureID: request.captureID, captureState: 'processing' });
  f.candidate.control.dark = !f.candidate.control.dark;
  f.manager.consider(2, [f.candidate]);
  expect(f.bridge).not.toHaveBeenCalledWith({ action: 'release', token: 'image-1' });
  f.manager.begin();
  if (finish) finish(f.capture());
  await drain();
  expect(f.manager.token).toBe(state === 'ready' ? 'image-1' : 'image-2');
  expect(f.bridge).not.toHaveBeenCalledWith({ action: 'release', token: f.manager.token });
});

test('scroll changes retain the comparison baseline through a failed replacement', async () => {
  const f = await fixture();
  const scroller = document.createElement('div');
  document.body.append(scroller);
  f.candidate.scrollElement = scroller;
  f.manager.consider(1, [f.candidate]);
  await drain();
  f.interaction({ active: false, capturePolicy: 'preinteraction' });
  f.bridge.mockImplementation(async (args) => {
    if (args.action === 'prepare') throw new Error('capture unavailable');
    return { shown: true };
  });
  f.manager.changed(scroller);
  await drain();
  f.manager.begin();
  expect(f.manager.token).toBeUndefined();
  expect(f.bridge).not.toHaveBeenCalledWith({ action: 'release', token: 'image-1' });
  f.bridge.mockImplementation(async (args) => (args.action === 'prepare' ? f.capture() : { shown: true }));
  f.manager.changed();
  await drain();
  expect(f.manager.token).toBe('image-2');
  expect(f.bridge).toHaveBeenCalledWith({ action: 'release', token: 'image-1' });
});

test('replacing the source still releases a retained completed image', async () => {
  const f = await fixture();
  f.manager.consider(1, [f.candidate]);
  await drain();
  f.candidate.control.dark = !f.candidate.control.dark;
  f.manager.consider(2, [f.candidate]);
  expect(f.bridge).not.toHaveBeenCalledWith({ action: 'release', token: 'image-1' });
  const replacement = document.createElement('ion-button');
  f.button.replaceWith(replacement);
  f.manager.consider(3, [createCandidate(replacement, 'button', () => 'button')]);
  expect(f.bridge).toHaveBeenCalledWith({ action: 'release', token: 'image-1' });
});

test('the first pinned capture cannot adopt a source replaced while still connected', async () => {
  const f = await fixture();
  let finish!: (value: ReturnType<typeof f.capture>) => void;
  f.bridge.mockImplementation(async (args) =>
    args.action === 'prepare'
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : { shown: true },
  );
  f.manager.consider(1, [f.candidate]);
  await vi.advanceTimersByTimeAsync(1);
  f.interaction({ active: false, capturePolicy: 'preinteraction' });
  await vi.advanceTimersByTimeAsync(1);
  const request = f.bridge.mock.calls.find(([args]) => args.action === 'prepare')![0] as { captureID: string };
  f.interaction({ active: true, captureID: request.captureID, captureState: 'processing' });
  const replacement = document.createElement('ion-button');
  document.body.append(replacement);
  f.manager.consider(2, [createCandidate(replacement, 'button', () => 'button')]);
  expect(f.button.isConnected).toBe(true);
  finish(f.capture());
  await drain();
  f.manager.begin();
  expect(f.manager.token).toBeUndefined();
  expect(f.bridge).toHaveBeenCalledWith({ action: 'release', token: 'image-1' });
});

test.each([false, true])('only Modal rail preparation requests renderer-only capture: modal=%s', async (insideModal) => {
  const modal = insideModal ? document.createElement('ion-modal') : undefined;
  if (modal) document.body.append(modal);
  const f = await fixture(modal);
  f.manager.consider(1, [f.candidate]);
  await drain();
  const requests = f.bridge.mock.calls.map(([request]) => request).filter((request) => request.action === 'prepare');
  expect(requests).toHaveLength(1);
  if (modal) expect(requests[0]).toMatchObject({ captureMode: 'view', imageSurface: 'web' });
  else {
    expect(requests[0]).not.toHaveProperty('captureMode');
    expect(requests[0]).not.toHaveProperty('imageSurface');
    expect(f.manager.webSurface).toBe(false);
  }
});

test('ordinary Modal controls do not enter the rail image handoff', async () => {
  const modal = document.createElement('ion-modal');
  document.body.append(modal);
  const f = await fixture(modal);
  delete f.candidate.control.placement;
  f.manager.consider(1, [f.candidate]);
  await drain();
  f.manager.begin();
  await drain();
  expect(f.bridge.mock.calls.some(([request]) => request.action === 'prepare')).toBe(false);
  expect(projectionState.imageOwns(f.button)).toBe(false);
  expect(projectionState.imageVisible(f.button)).toBe(false);
  expect(document.querySelector('[data-native-ui-projection-node]')).toBeNull();
});

test('card images follow the existing fallback proxy without moving source controls', async () => {
  const f = await fixture();
  const page = document.createElement('main');
  document.body.append(page);
  const proxy = document.createElement('ion-button');
  proxy.className = 'ion-cloned-element';
  document.body.append(proxy);
  proxy.getBoundingClientRect = () =>
    DOMRect.fromRect({ x: proxy.parentElement === page ? 8 : 0, y: proxy.parentElement === page ? 20 : 0, width: 50, height: 40 });
  projectionState.setTarget(f.button, proxy);
  f.candidate.control.placement = 'vertical-bars';
  f.manager.consider(1, [f.candidate]);
  await drain();
  const originalParent = f.button.parentElement;
  f.manager.begin(page);
  expect(proxy.parentElement).toBe(page);
  expect(f.button.parentElement).toBe(originalParent);
  expect(proxy.querySelector('[data-native-ui-projection-node]')).not.toBeNull();
  expect(projectionState.imageOwns(f.button)).toBe(true);
  expect(f.bridge.mock.calls.filter(([args]) => args.action === 'prepare')).toHaveLength(1);
  f.manager.end();
  f.manager.updated(undefined, ['button'], 2);
  expect(proxy.parentElement).toBe(document.body);
  expect(projectionState.imageOwns(f.button)).toBe(false);
  f.manager.begin(page);
  expect(page.querySelector('ion-button')).toBe(proxy);
  expect(page.querySelectorAll('ion-button')).toHaveLength(1);
  f.manager.invalidate();
  expect(proxy.parentElement).toBe(document.body);
});

test.each([false, true])('prepare forwards the configured capture ordering policy: %s', async (stop) => {
  const f = await fixture(undefined, stop);
  f.manager.consider(1, [f.candidate]);
  await drain();
  expect(f.bridge).toHaveBeenCalledWith(expect.objectContaining({ action: 'prepare', stopScrollBeforeCapture: stop }));
  f.manager.begin();
  await drain();
  for (const [request] of f.bridge.mock.calls) {
    if (request.action !== 'prepare') expect(request).not.toHaveProperty('stopScrollBeforeCapture');
  }
});
