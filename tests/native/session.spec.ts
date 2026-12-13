import { expect, test } from '@playwright/test';
import { buildSync } from 'esbuild';
const bundle = buildSync({
  entryPoints: ['src/native/session.ts'],
  bundle: true,
  format: 'iife',
  globalName: 'sessionEngine',
  write: false,
}).outputFiles[0].text;
const placementBundle = buildSync({
  entryPoints: ['src/projection/placement.ts'],
  bundle: true,
  format: 'iife',
  globalName: 'placementEngine',
  write: false,
}).outputFiles[0].text;
const boot = async (
  page: import('@playwright/test').Page,
  present = true,
  projectionSelector = '#slot',
  failedFallback: 'web' | 'native' = 'web',
  unavailable = false,
  captureMode: 'view' | 'composited' = 'composited',
  placementHandoff = false,
  nativeDragHandoff = false,
) => {
  await page.setContent(present ? '<div id="slot" style="width:120px;height:40px"><button>Fallback</button></div>' : '<main></main>');
  await page.evaluate(() => {
    (window as any).Capacitor = {
      convertFileSrc: () => 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"/>'),
    };
  });
  await page.addScriptTag({ content: bundle });
  await page.addScriptTag({ content: placementBundle });
  await page.evaluate(
    async ({ projectionSelector, failedFallback, unavailable, captureMode, placementHandoff, nativeDragHandoff }) => {
      const w = window as any;
      w.calls = [];
      w.events = {};
      w.removed = [];
      w.pendingResume = [];
      w.pendingCover = [];
      w.pendingPrepare = [];
      w.pendingHide = [];
      w.pendingRelease = [];
      w.session = await w.sessionEngine.startNativeSession(
        {
          id: 'surface',
          plugin: 'Example',
          projectionSelector,
          failedFallback,
          captureMode,
          placementHandoff,
          nativeDragHandoff,
          receiveListeners: {
            update: ['updated'],
            projection: { native: ['shown'], web: ['moving'], none: ['hidden'] },
            match: { slot: 1 },
          },
        },
        {
          send: async (request: any) => {
            w.calls.push(request);
            if (request.action === 'visibility' && !request.visible && w.holdHide) {
              w.holdHide = false;
              return new Promise((resolve, reject) => {
                w.pendingHide.push(resolve);
                w.rejectHide = reject;
              });
            }
            if (request.action === 'track' && w.holdTrack)
              return new Promise((_resolve, reject) => {
                w.rejectTrack = reject;
              });
            if (request.action === 'track' && w.failTrack) throw new Error('Tracking reply unavailable');
            if (request.action === 'prepare' && w.holdPrepare) return new Promise((resolve) => w.pendingPrepare.push(resolve));
            if (request.action === 'prepare' && (unavailable || w.unavailable || w.noCapture)) return {};
            if (request.action === 'cover' && w.holdCover) return new Promise((resolve) => w.pendingCover.push(resolve));
            if (request.action === 'cover' && w.failCover) return { shown: false };
            if (request.action === 'prepare')
              return { token: 'pixels', parts: [{ ids: ['view'], url: 'file:///pixels.png', x: 8, y: 8, width: 120, height: 40 }] };
            if (request.action === 'release' && w.holdInitialRelease && !request.placement)
              return new Promise((resolve) => {
                w.pendingInitialRelease = resolve;
              });
            if (request.action === 'release' && w.nativeCoverUnclaimed && !request.placement) return { requiresPlacement: true };
            if (request.action === 'release' && w.holdRelease) return new Promise((resolve) => w.pendingRelease.push(resolve));
            if (request.action === 'release' && w.failRelease) throw new Error('Native release failed');
            if (request.action === 'visibility' && w.failVisibility) throw new Error('Native recovery failed');
            if (request.action === 'resume' && w.failResume) throw new Error('Native restore failed');
            if (request.action === 'resume' && w.holdResume) return new Promise((resolve) => w.pendingResume.push(resolve));
            if (request.action === 'cover' || request.action === 'restore') return { shown: true };
            return {};
          },
          listen: async (listener: (event: any) => void) => {
            w.interaction = listener;
            return { remove() {} };
          },
        },
        {
          addListener: async (name: string, callback: (event: unknown) => void) => {
            w.events[name] = callback;
            return {
              remove() {
                w.removed.push(name);
              },
            };
          },
        },
      );
    },
    { projectionSelector, failedFallback, unavailable, captureMode, placementHandoff, nativeDragHandoff },
  );
};

test('native startup waits for a corresponding DOM and owns subscription teardown', async ({ page }) => {
  await boot(page, false);
  await page.evaluate(() => {
    const slot = document.createElement('div');
    slot.id = 'slot';
    slot.style.cssText = 'width:120px;height:40px';
    document.body.append(slot);
  });
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.evaluate(async () => {
    await (window as any).session.destroy();
  });
  await expect(page.locator('#slot')).not.toHaveAttribute('data-native-ui-snapshot');
  expect(await page.evaluate(() => (window as any).removed.sort())).toEqual(['hidden', 'moving', 'shown', 'updated']);
  expect(await page.evaluate(() => (window as any).calls.some((call: any) => call.action === 'values'))).toBe(false);
});

test('event-driven return retains pixels until the engine receives native draw completion', async ({ page }) => {
  await boot(page);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.evaluate(() => (window as any).events.moving({ slot: 1 }));
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => {
    const w = window as any;
    w.holdResume = true;
    w.events.shown({ slot: 1 });
  });
  await expect.poll(() => page.evaluate(() => (window as any).pendingResume.length)).toBe(1);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => (window as any).pendingResume.shift()({}));
  await expect(page.locator('#slot')).not.toHaveAttribute('data-native-ui-snapshot-visible');
});

test('a late native draw completion cannot resurrect a hidden surface', async ({ page }) => {
  await boot(page);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.evaluate(() => {
    const w = window as any;
    w.events.moving({ slot: 1 });
  });
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => {
    const w = window as any;
    w.holdResume = true;
    w.events.shown({ slot: 1 });
  });
  await expect.poll(() => page.evaluate(() => (window as any).pendingResume.length)).toBe(1);
  await page.evaluate(() => {
    const w = window as any;
    w.events.hidden({ slot: 1 });
    w.events.updated({ slot: 1 });
    w.pendingResume.shift()({});
  });
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-session-surface', 'none');
  await expect(page.locator('#slot')).not.toHaveAttribute('data-native-ui-snapshot-visible');
});

test('replacing a DOM creates a new fixed scope; another slot event cannot move it', async ({ page }) => {
  await boot(page);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.evaluate(() => {
    const w = window as any;
    w.old = document.querySelector('#slot');
    const replacement = document.createElement('div');
    replacement.id = 'slot';
    replacement.style.cssText = 'width:120px;height:40px';
    w.old.replaceWith(replacement);
  });
  await expect.poll(() => page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'prepare').length)).toBe(2);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  expect(await page.evaluate(() => (window as any).old.hasAttribute('data-native-ui-snapshot'))).toBe(false);
  await page.evaluate(() => (window as any).events.moving({ slot: 2 }));
  await expect(page.locator('#slot')).not.toHaveAttribute('data-native-ui-snapshot-visible');
});

for (const pending of ['native drag', 'draw acknowledgement'] as const) {
  test(`DOM replacement retires a pending ${pending} without waiting for its completion`, async ({ page }) => {
    await boot(page);
    await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
    await page.evaluate((pending) => {
      const w = window as any;
      if (pending === 'native drag') w.interaction({ active: true, precovered: 'pixels' });
      else {
        w.holdResume = true;
        w.events.moving({ slot: 1 });
        w.events.shown({ slot: 1 });
      }
    }, pending);
    if (pending === 'draw acknowledgement') await expect.poll(() => page.evaluate(() => (window as any).pendingResume.length)).toBe(1);
    await page.evaluate(() => {
      const w = window as any;
      w.old = document.querySelector('#slot');
      w.old.remove();
    });
    await expect.poll(() => page.evaluate(() => (window as any).old.hasAttribute('data-native-ui-snapshot'))).toBe(false);
    await expect.poll(() => page.evaluate(() => (window as any).calls.at(-1))).toEqual({ action: 'visibility', visible: false });
    await page.evaluate(() => {
      const replacement = document.createElement('div');
      replacement.id = 'slot';
      replacement.style.cssText = 'width:120px;height:40px';
      document.body.append(replacement);
    });
    await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
    // A new surface must be able to complete its own handoff before the old ACK arrives.
    await page.evaluate(() => {
      const w = window as any;
      w.holdResume = false;
      w.events.moving({ slot: 1 });
    });
    await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot-visible', '');
    await page.evaluate(() => (window as any).events.shown({ slot: 1 }));
    await expect(page.locator('#slot')).not.toHaveAttribute('data-native-ui-snapshot-visible');
    await page.evaluate(() => {
      const w = window as any;
      w.pendingResume.shift()?.({});
      w.interaction({ active: false });
    });
    await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-session-surface', 'native');
    expect(await page.evaluate(() => (window as any).old.hasAttribute('data-native-ui-session-surface'))).toBe(false);
  });
}

test('automatic scroll restoration cannot override explicit none', async ({ page }) => {
  await boot(page);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.evaluate(() => {
    const owner = document.createElement('div');
    owner.id = 'scroll';
    owner.style.cssText = 'height:80px;width:160px;overflow:auto';
    const content = document.createElement('div');
    content.style.height = '800px';
    content.append(document.querySelector('#slot')!);
    owner.append(content);
    document.body.append(owner);
    (window as any).events.updated({ slot: 1 });
  });
  await expect.poll(() => page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'prepare').length)).toBe(2);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.evaluate(() => {
    document.querySelector('#scroll')!.scrollTop = 20;
  });
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => (window as any).events.hidden({ slot: 1 }));
  await page.waitForTimeout(150);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-session-surface', 'none');
  await expect(page.locator('#slot')).not.toHaveAttribute('data-native-ui-snapshot-visible');
  expect(await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'resume').length)).toBe(0);
});

test('a custom element host binds and unbinds when its selector attributes change', async ({ page }) => {
  await boot(page, false, 'native-ad[placement="home"]');
  await expect.poll(() => page.evaluate(() => (window as any).calls.at(-1))).toEqual({ action: 'visibility', visible: false });
  const waitingCalls = await page.evaluate(() => (window as any).calls.length);
  await page.evaluate(() => {
    const slot = document.createElement('native-ad');
    slot.style.cssText = 'display:block;width:120px;height:40px';
    slot.attachShadow({ mode: 'open' }).innerHTML = '<button>Ad fallback</button>';
    document.body.append(slot);
  });
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  expect(await page.evaluate(() => (window as any).calls.length)).toBe(waitingCalls);
  await page.evaluate(() => document.querySelector('native-ad')!.setAttribute('placement', 'home'));
  await expect(page.locator('native-ad')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await expect(page.locator('native-ad button')).toBeHidden();
  const prepared = await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'prepare').length);
  await page.evaluate(() => (window as any).events.moving({ slot: 1 }));
  await expect(page.locator('native-ad')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await expect(page.locator('native-ad button')).toBeHidden();
  expect(await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'prepare').length)).toBe(prepared);
  await page.evaluate(() => document.querySelector('native-ad')!.setAttribute('placement', 'other'));
  await expect(page.locator('native-ad')).not.toHaveAttribute('data-native-ui-snapshot');
  await expect(page.locator('native-ad button')).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).calls.at(-1))).toEqual({ action: 'visibility', visible: false });
});

test('a failed native reconciliation hides native content before exposing the fallback and can retry', async ({ page }) => {
  await boot(page);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.evaluate(() => {
    const w = window as any;
    w.failTrack = true;
    w.calls = [];
    w.events.updated({ slot: 1 });
  });
  await expect(page.locator('#slot')).not.toHaveAttribute('data-native-ui-session-surface');
  await expect.poll(() => page.evaluate(() => (window as any).calls.at(-1))).toEqual({ action: 'visibility', visible: false });
  await expect(page.locator('#slot button')).toBeVisible();
  await page.evaluate(() => {
    const w = window as any;
    w.failTrack = false;
    w.events.updated({ slot: 1 });
  });
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-session-surface', 'native');
  await expect(page.locator('#slot button')).toBeHidden();
});

for (const destination of ['shown', 'hidden']) {
  test(`a ${destination} event during failure cleanup is not lost or overwritten`, async ({ page }) => {
    await boot(page);
    await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
    await page.evaluate(() => {
      const w = window as any;
      w.failTrack = true;
      w.holdHide = true;
      w.events.updated({ slot: 1 });
    });
    await expect.poll(() => page.evaluate(() => (window as any).pendingHide.length)).toBe(1);
    await page.evaluate((destination) => {
      const w = window as any;
      w.failTrack = false;
      w.events[destination]({ slot: 1 });
    }, destination);
    if (destination === 'hidden') await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-session-surface', 'none');
    await page.evaluate(() => (window as any).pendingHide.shift()({}));
    if (destination === 'shown') {
      await expect.poll(() => page.evaluate(() => (window as any).calls.at(-1)?.action)).toBe('track');
    }
    await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-session-surface', destination === 'shown' ? 'native' : 'none');
    await expect(page.locator('#slot button')).toBeHidden();
  });
}

const ionicBundle = buildSync({
  stdin: { contents: "export * from './src/ionic'; export * from './src/dom/overlays';", resolveDir: process.cwd() },
  bundle: true,
  format: 'iife',
  globalName: 'ionicEngine',
  write: false,
}).outputFiles[0].text;

test('shared overlays temporarily cover native sessions without changing the explicit destination', async ({ page }) => {
  await boot(page);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.addScriptTag({ content: ionicBundle });
  await page.evaluate(() => {
    const w = window as any;
    w.ionicEngine.enableSupportIonicOverlays();
    const modal = document.createElement('ion-modal');
    const alert = document.createElement('ion-alert');
    document.body.append(modal, alert);
    modal.dispatchEvent(new CustomEvent('ionModalWillPresent', { bubbles: true }));
    alert.dispatchEvent(new CustomEvent('ionAlertWillPresent', { bubbles: true }));
  });
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  expect(await page.evaluate(() => (window as any).session.contact('pixels'))).toBe(false);
  expect(await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'contact').at(-1)?.enabled)).toBe(false);
  await page.evaluate(() => document.querySelector('ion-modal')!.dispatchEvent(new CustomEvent('ionModalDidDismiss', { bubbles: true })));
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => (window as any).events.hidden({ slot: 1 }));
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-session-surface', 'none');
  await page.evaluate(() => document.querySelector('ion-alert')!.dispatchEvent(new CustomEvent('ionAlertDidDismiss', { bubbles: true })));
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-session-surface', 'none');
  const destinations = await page.evaluate(() =>
    (window as any).calls.filter((c: any) => c.action === 'destination').map((c: any) => c.destination),
  );
  expect(destinations).toEqual(['none']);
  await page.evaluate(() => (window as any).events.shown({ slot: 1 }));
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-session-surface', 'native');
});

test('a native popover claim prevents image handoff; failed native presentation returns to DOM coverage', async ({ page }) => {
  await boot(page);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.addScriptTag({ content: ionicBundle });
  await page.evaluate(() => {
    const w = window as any;
    w.overlays = w.ionicEngine.enableSupportIonicOverlays();
    const popover = document.createElement('ion-popover');
    document.body.append(popover);
    document.addEventListener('ionPopoverWillPresent', () => w.overlays.setNative(popover, true), { once: true });
    popover.dispatchEvent(new CustomEvent('ionPopoverWillPresent', { bubbles: true }));
  });
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  expect(await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'cover').length)).toBe(0);
  await page.evaluate(() => (window as any).overlays.setNative(document.querySelector('ion-popover'), false));
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() =>
    document.querySelector('ion-popover')!.dispatchEvent(new CustomEvent('ionPopoverDidDismiss', { bubbles: true })),
  );
  await expect(page.locator('#slot')).not.toHaveAttribute('data-native-ui-snapshot-visible');
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-session-surface', 'native');
});

test('moving a projection host into the foreground modal restores it without a new registration', async ({ page }) => {
  await boot(page);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.addScriptTag({ content: ionicBundle });
  await page.evaluate(() => {
    (window as any).ionicEngine.enableSupportIonicOverlays();
    const modal = document.createElement('ion-modal');
    document.body.append(modal);
    modal.dispatchEvent(new CustomEvent('ionModalWillPresent', { bubbles: true }));
  });
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => document.querySelector('ion-modal')!.append(document.querySelector('#slot')!));
  await expect(page.locator('#slot')).not.toHaveAttribute('data-native-ui-snapshot-visible');
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-session-surface', 'native');
  expect(await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'connect').length)).toBe(1);
});

for (const fallback of ['web', 'native'] as const) {
  test(`unavailable capture uses ${fallback} fallback during scroll`, async ({ page }) => {
    await boot(page, true, '#slot', fallback, true);
    await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-session-surface', 'native');
    await page.evaluate(() => {
      const w = window as any;
      w.calls = [];
      document.dispatchEvent(new Event('scroll'));
    });
    await expect
      .poll(() => page.evaluate(() => (window as any).calls.filter((r: any) => r.action === 'visibility').at(-1)?.visible))
      .toBe(fallback === 'native');
    expect(await page.evaluate(() => (window as any).calls.some((call: any) => call.action === 'cover'))).toBe(false);
    if (fallback === 'native') await expect(page.locator('#slot button')).toBeHidden();
    else await expect(page.locator('#slot button')).toBeVisible();
    await page.evaluate(() => (window as any).events.hidden({ slot: 1 }));
    await page.waitForTimeout(150);
    await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-session-surface', 'none');
  });
}

for (const result of ['success', 'failure', 'none', 'timeout'] as const) {
  test(`a pinned contact capture survives web fallback until ${result}`, async ({ page }) => {
    await boot(page, false);
    if (result === 'timeout') await page.clock.install();
    await page.evaluate(() => {
      const w = window as any;
      w.holdPrepare = true;
      document.body.innerHTML = '<div id="slot" style="width:120px;height:40px"><button>Fallback</button></div>';
    });
    await expect.poll(() => page.evaluate(() => (window as any).pendingPrepare.length)).toBe(1);
    await page.evaluate(() => {
      const w = window as any;
      const request = w.calls.find((call: any) => call.action === 'prepare');
      w.interaction({ active: false, capturePolicy: 'preinteraction' });
      w.interaction({ active: true, captureID: request.captureID, captureOwner: request.captureOwner, captureState: 'processing' });
      w.interaction({ active: false });
      w.calls = [];
      // The SDK activates while immutable contact pixels are still being converted.
      w.events.moving({ slot: 1 });
    });
    await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-destination', 'web');
    await page.evaluate(() => {
      (window as any).events.updated({ slot: 1 });
      return new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });
    expect(await page.evaluate(() => (window as any).calls.some((call: any) => call.action === 'visibility' && !call.visible))).toBe(false);
    if (result === 'none') {
      await page.evaluate(() => (window as any).events.hidden({ slot: 1 }));
      await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-session-surface', 'none');
      await expect
        .poll(() => page.evaluate(() => (window as any).calls.some((call: any) => call.action === 'visibility' && !call.visible)))
        .toBe(true);
    }
    if (result === 'timeout') await page.clock.runFor(5100);
    else {
      await page.evaluate((result) => {
        (window as any).pendingPrepare.shift()(
          result === 'failure'
            ? {}
            : { token: 'contact-pixels', parts: [{ ids: ['view'], url: 'file:///contact.png', x: 8, y: 8, width: 120, height: 40 }] },
        );
      }, result);
    }
    if (result === 'success') {
      await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot-visible', '');
      expect(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'cover'))).toContainEqual(
        expect.objectContaining({ token: 'contact-pixels' }),
      );
      expect(await page.evaluate(() => (window as any).calls.some((call: any) => call.action === 'visibility' && !call.visible))).toBe(
        false,
      );
    } else {
      await expect
        .poll(() => page.evaluate(() => (window as any).calls.some((call: any) => call.action === 'visibility' && !call.visible)))
        .toBe(true);
      await expect(page.locator('#slot')).not.toHaveAttribute('data-native-ui-snapshot-visible');
      expect(await page.evaluate(() => (window as any).calls.some((call: any) => call.action === 'cover'))).toBe(false);
      if (result === 'timeout') {
        await page.evaluate(() => (window as any).pendingPrepare.shift()({ token: 'contact-pixels' }));
      }
      if (result === 'none' || result === 'timeout') {
        await expect
          .poll(() =>
            page.evaluate(() => (window as any).calls.some((call: any) => call.action === 'release' && call.token === 'contact-pixels')),
          )
          .toBe(true);
      } else await expect(page.locator('#slot button')).toBeVisible();
    }
  });
}

test('native failed fallback recovers rejected handoff without capturing on motion', async ({ page }) => {
  await boot(page, true, '#slot', 'native');
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.evaluate(() => {
    const w = window as any;
    w.failCover = true;
    w.calls = [];
    document.dispatchEvent(new Event('scroll'));
  });
  await expect.poll(() => page.evaluate(() => (window as any).calls.some((r: any) => r.action === 'cover'))).toBe(true);
  await expect
    .poll(() => page.evaluate(() => (window as any).calls.filter((r: any) => r.action === 'visibility').at(-1)?.visible))
    .toBe(true);
  await expect(page.locator('#slot button')).toBeHidden();
});

test('explicit web and overlay coverage override native failed fallback', async ({ page }) => {
  await boot(page, true, '#slot', 'native', true);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-session-surface', 'native');
  await page.evaluate(() => (window as any).events.moving({ slot: 1 }));
  await expect(page.locator('#slot button')).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => (window as any).calls.filter((r: any) => r.action === 'visibility').at(-1)?.visible))
    .toBe(false);
  await page.evaluate(() => (window as any).events.shown({ slot: 1 }));
  await expect(page.locator('#slot button')).toBeHidden();
  await page.addScriptTag({ content: ionicBundle });
  await page.evaluate(() => {
    (window as any).ionicEngine.enableSupportIonicOverlays();
    const modal = document.createElement('ion-modal');
    document.body.append(modal);
    modal.dispatchEvent(new CustomEvent('ionModalWillPresent', { bubbles: true }));
    document.dispatchEvent(new Event('scroll'));
  });
  await expect
    .poll(() => page.evaluate(() => (window as any).calls.filter((r: any) => r.action === 'visibility').at(-1)?.visible))
    .toBe(false);
});

test('slotted content receives non-composed shadow scroller events and tears them down', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => {
    const host = document.createElement('ion-content');
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<div id="inner" style="height:80px;overflow:auto"><slot></slot></div>';
    const content = document.createElement('div');
    content.style.height = '800px';
    content.append(document.querySelector('#slot')!);
    host.append(content);
    document.body.append(host);
    (window as any).scroller = root.querySelector('#inner');
    (window as any).events.updated({ slot: 1 });
  });
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.evaluate(() => {
    (window as any).calls = [];
    (window as any).scroller.dispatchEvent(new Event('scroll', { composed: false }));
  });
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  expect(await page.evaluate(() => (window as any).calls.filter((r: any) => r.action === 'cover').length)).toBe(1);
  await page.evaluate(async () => {
    await (window as any).session.destroy();
  });
  await page.waitForTimeout(200);
  await page.evaluate(() => {
    (window as any).calls = [];
    (window as any).scroller.dispatchEvent(new Event('scroll'));
  });
  await page.waitForTimeout(150);
  expect(await page.evaluate(() => (window as any).calls.length)).toBe(0);
});

test('native fallback also recovers failed native restoration', async ({ page }) => {
  await boot(page, true, '#slot', 'native');
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.evaluate(() => document.dispatchEvent(new Event('scroll')));
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => {
    (window as any).failResume = true;
  });
  await expect.poll(() => page.evaluate(() => (window as any).calls.some((r: any) => r.action === 'resume'))).toBe(true);
  await expect
    .poll(() => page.evaluate(() => (window as any).calls.filter((r: any) => r.action === 'visibility').at(-1)?.visible))
    .toBe(true);
  await expect(page.locator('#slot button')).toBeHidden();
});

test('moving a host between scroll roots refreshes the binding even without a size change', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => {
    for (const [id, x, y] of [
      ['one', 10, 100],
      ['two', 260, 200],
    ] as const) {
      const owner = document.createElement('div');
      owner.id = id;
      owner.style.cssText = `position:absolute;left:${x}px;top:${y}px;width:160px;height:80px;overflow:auto`;
      owner.innerHTML = '<div style="height:800px"></div>';
      document.body.append(owner);
    }
    document.querySelector('#one > div')!.prepend(document.querySelector('#slot')!);
  });
  await expect.poll(() => page.evaluate(() => (window as any).calls.filter((r: any) => r.action === 'track').length)).toBeGreaterThan(1);
  expect(await page.evaluate(() => (window as any).calls.filter((r: any) => r.action === 'track').at(-1)?.scroll?.viewport)).toEqual({
    x: 10,
    y: 100,
    width: 160,
    height: 80,
  });
  await page.evaluate(() => {
    (window as any).calls = [];
    document.querySelector('#two > div')!.prepend(document.querySelector('#slot')!);
    document.querySelector('#two')!.scrollTop = 40;
  });
  await expect.poll(() => page.evaluate(() => (window as any).calls.filter((r: any) => r.action === 'track').length)).toBeGreaterThan(0);
  expect(await page.evaluate(() => (window as any).calls.filter((r: any) => r.action === 'track').at(-1)?.scroll)).toMatchObject({
    viewport: { x: 260, y: 200, width: 160, height: 80 },
    offsetY: 40,
    frame: { x: 0, y: 0 },
  });
});

test('late reconciliation failure after destroy cannot restore native visibility', async ({ page }) => {
  await boot(page, true, '#slot', 'native');
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.evaluate(() => {
    const w = window as any;
    w.holdTrack = true;
    w.events.updated({ slot: 1 });
  });
  await expect.poll(() => page.evaluate(() => !!(window as any).rejectTrack)).toBe(true);
  await page.evaluate(async () => {
    const w = window as any;
    await w.session.destroy();
    w.calls = [];
    w.rejectTrack(new Error('late failure'));
  });
  await page.waitForTimeout(100);
  expect(await page.evaluate(() => (window as any).calls.filter((r: any) => r.action === 'visibility'))).toEqual([]);
});

test('native-confirmed hide removes Web pixels synchronously without another bridge round trip', async ({ page }) => {
  await boot(page);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.evaluate(() => (window as any).events.moving({ slot: 1 }));
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  const hidden = await page.evaluate(() => {
    const w = window as any;
    w.holdHide = true;
    w.session.hide();
    const slot = document.querySelector('#slot')!;
    return {
      image: slot.hasAttribute('data-native-ui-snapshot-visible'),
      destination: slot.getAttribute('data-native-ui-session-surface'),
    };
  });
  expect(hidden).toEqual({ image: false, destination: 'none' });
});

test('opaque movement retains decoded pixels and local coordinates until content changes', async ({ page }) => {
  await boot(page, true, '#slot', 'native', false, 'view');
  await page.evaluate(() => {
    document.body.style.height = '3000px';
  });
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  expect(await page.evaluate(() => (window as any).calls.some((call: any) => call.action === 'cover'))).toBe(false);
  await page.waitForTimeout(200);
  const preparations = await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'prepare').length);
  for (let i = 1; i <= 3; i++) {
    await page.evaluate((y) => scrollTo(0, y), i * 10);
    await expect.poll(() => page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'resume').length)).toBe(i);
    await page.waitForTimeout(150);
    expect(await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'prepare').length)).toBe(preparations);
    await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot-visible', '');
    expect(
      await page.evaluate(
        () =>
          `${document.querySelector('#slot > img')!.getBoundingClientRect().y - document.querySelector('#slot')!.getBoundingClientRect().y}px`,
      ),
    ).toBe('0px');
  }
  await page.evaluate(() => (window as any).events.updated({ slot: 1 }));
  await expect
    .poll(() => page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'prepare').length))
    .toBeGreaterThan(preparations);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => (window as any).session.hide());
  await expect(page.locator('#slot')).not.toHaveAttribute('data-native-ui-snapshot-visible');
});

test('full-view pixels remain host-local when native position lags DOM during first preparation', async ({ page }) => {
  await boot(page, true, '#slot', 'native', false, 'view');
  await page.evaluate(() => {
    document.body.style.marginTop = '150px';
  });
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  expect(
    await page.evaluate(
      () =>
        `${document.querySelector('#slot > img')!.getBoundingClientRect().y - document.querySelector('#slot')!.getBoundingClientRect().y}px`,
    ),
  ).toBe('0px');
});

for (const confirmation of ['notification', 'show'] as const) {
  test(`scroll without capture waits for placement confirmation through ${confirmation}`, async ({ page }) => {
    await boot(page, false);
    await page.evaluate(() => {
      (window as any).noCapture = true;
      document.body.innerHTML =
        '<div id="scroller" style="height:100px;overflow:auto"><div style="height:400px;padding-top:60px"><div id="slot" style="width:120px;height:40px">Fallback</div></div></div>';
    });
    await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-session-surface', 'native');
    await page.evaluate(() => {
      (window as any).calls = [];
      document.querySelector('#scroller')!.scrollTop = 30;
    });
    await expect(page.locator('#slot')).not.toHaveAttribute('data-native-ui-session-surface');
    // Wait beyond scroll settling and force another reconciliation through an appearance event.
    await page.waitForTimeout(200);
    await page.evaluate(() => (window as any).events.updated({ slot: 1 }));
    await page.waitForTimeout(100);
    expect(await page.evaluate(() => (window as any).calls.some((c: any) => c.action === 'visibility' && c.visible))).toBe(false);
    await expect(page.locator('#slot')).not.toHaveAttribute('data-native-ui-session-surface');
    await page.evaluate((confirmation) => {
      const w = window as any;
      if (confirmation === 'notification') w.events.shown({ slot: 1 });
      else {
        w.session.hide();
        w.session.show();
      }
    }, confirmation);
    await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-session-surface', 'native');
  });
}

test('a scroll queued behind a delayed idle timeout keeps the active cover', async ({ page }) => {
  await boot(page);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  const actions = await page.evaluate(async () => {
    const calls = ((window as any).calls = [] as any[]);
    const original = window.setTimeout;
    let expire: (() => void) | undefined;
    window.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (delay === 100 && typeof handler === 'function') {
        expire = () => handler(...args);
        return 0;
      }
      return original(handler, delay, ...args);
    }) as typeof window.setTimeout;
    try {
      document.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
      expire!();
    } finally {
      window.setTimeout = original;
    }
    document.dispatchEvent(new Event('scroll'));
    await new Promise(requestAnimationFrame);
    return calls.map((call) => call.action);
  });
  expect(actions.filter((action) => action === 'cover')).toHaveLength(1);
  expect(actions).not.toContain('restore');
  await expect.poll(() => page.evaluate(() => (window as any).calls.some((c: any) => c.action === 'restore'))).toBe(true);
});

test('scroll with a prepared image still restores through the native placement acknowledgement', async ({ page }) => {
  await boot(page, false);
  await page.evaluate(() => {
    document.body.innerHTML =
      '<div id="scroller" style="height:100px;overflow:auto"><div style="height:400px;padding-top:60px"><div id="slot" style="width:120px;height:40px">Fallback</div></div></div>';
  });
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.evaluate(() => {
    (window as any).calls = [];
    document.querySelector('#scroller')!.scrollTop = 30;
  });
  await expect.poll(() => page.evaluate(() => (window as any).calls.some((c: any) => c.action === 'restore'))).toBe(true);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-session-surface', 'native');
  await expect(page.locator('#slot')).not.toHaveAttribute('data-native-ui-snapshot-visible');
  const calls = await page.evaluate(() => (window as any).calls);
  expect(calls.find((c: any) => c.action === 'restore').parts[0].y).toBe(-22);
  expect(calls.some((c: any) => c.action === 'resume')).toBe(true);
});

const bindPlacement = async (
  page: import('@playwright/test').Page,
  enabled = true,
  early = false,
  fallback: 'native' | 'web' = 'native',
) => {
  await boot(page, true, '#slot', fallback, false, 'view', enabled, early);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.evaluate(() => {
    const w = window as any;
    w.measureCount = 0;
    w.latestPlacement = { sequence: 1, x: 10, y: 20 };
    w.binding = w.placementEngine.bindProjectionPlacement(document.querySelector('#slot'), () => {
      w.measureCount++;
      return { ...w.latestPlacement };
    });
  });
};

test('placement handoff measures latest geometry once and waits for cover and resume acknowledgements', async ({ page }) => {
  await bindPlacement(page);
  await page.evaluate(() => {
    const w = window as any;
    w.holdCover = true;
    w.holdResume = true;
    w.events.moving({ slot: 1 });
  });
  await expect.poll(() => page.evaluate(() => (window as any).pendingCover.length)).toBe(1);
  expect(await page.evaluate(() => (window as any).binding.projected)).toBe(false);
  await page.evaluate(() => (window as any).pendingCover.shift()({ shown: true }));
  await expect.poll(() => page.evaluate(() => (window as any).binding.projected)).toBe(true);
  await page.evaluate(() => {
    const w = window as any;
    w.latestPlacement = { sequence: 9, x: 30, y: 80 };
    w.events.shown({ slot: 1 });
  });
  await expect.poll(() => page.evaluate(() => (window as any).pendingResume.length)).toBe(1);
  expect(await page.evaluate(() => (window as any).binding.projected)).toBe(true);
  expect(await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'restore').map((c: any) => c.placement))).toEqual([
    { sequence: 9, x: 30, y: 80 },
  ]);
  expect(await page.evaluate(() => (window as any).measureCount)).toBe(1);
  await page.evaluate(() => (window as any).pendingResume.shift()({}));
  await expect.poll(() => page.evaluate(() => (window as any).binding.projected)).toBe(false);
});

test('late cover acknowledgement cannot mark a hidden placement projected again', async ({ page }) => {
  await bindPlacement(page);
  await page.evaluate(() => {
    const w = window as any;
    w.holdCover = true;
    w.events.moving({ slot: 1 });
  });
  await expect.poll(() => page.evaluate(() => (window as any).pendingCover.length)).toBe(1);
  await page.evaluate(() => (window as any).session.hide());
  await page.evaluate(() => (window as any).pendingCover.shift()({ shown: true }));
  await page.waitForTimeout(50);
  expect(await page.evaluate(() => (window as any).binding.projected)).toBe(false);
});

test('releasing an idle cached image does not measure a final native placement', async ({ page }) => {
  await bindPlacement(page);
  await page.evaluate(() => (window as any).events.updated({ slot: 1 }));
  await expect.poll(() => page.evaluate(() => (window as any).calls.some((c: any) => c.action === 'release'))).toBe(true);
  expect(await page.evaluate(() => (window as any).measureCount)).toBe(0);
  expect(
    await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'release').some((c: any) => 'placement' in c)),
  ).toBe(false);
});

test('placement binding stays inert for registrations without handoff opt-in', async ({ page }) => {
  await bindPlacement(page, false);
  await page.evaluate(() => (window as any).events.moving({ slot: 1 }));
  await expect.poll(() => page.evaluate(() => (window as any).calls.some((c: any) => c.action === 'cover'))).toBe(true);
  expect(await page.evaluate(() => (window as any).binding.projected)).toBe(false);
  await page.evaluate(() => (window as any).events.shown({ slot: 1 }));
  await expect.poll(() => page.evaluate(() => (window as any).calls.some((c: any) => c.action === 'resume'))).toBe(true);
  expect(await page.evaluate(() => (window as any).measureCount)).toBe(0);
  expect(await page.evaluate(() => (window as any).calls.some((c: any) => 'placement' in c))).toBe(false);
});

test('late unused capture release preserves an active placement without measuring', async ({ page }) => {
  await bindPlacement(page);
  await page.evaluate(() => {
    const w = window as any;
    w.holdPrepare = true;
    w.events.updated({ slot: 1 });
  });
  await expect.poll(() => page.evaluate(() => (window as any).pendingPrepare.length)).toBe(1);
  await page.evaluate(() => (window as any).events.moving({ slot: 1 }));
  await expect.poll(() => page.evaluate(() => (window as any).binding.projected)).toBe(true);
  await page.evaluate(() =>
    (window as any).pendingPrepare.shift()({
      token: 'unused-late-image',
      parts: [{ ids: ['view'], url: 'file:///unused.png', x: 0, y: 0, width: 120, height: 40 }],
    }),
  );
  await expect
    .poll(() => page.evaluate(() => (window as any).calls.some((c: any) => c.action === 'release' && c.token === 'unused-late-image')))
    .toBe(true);
  expect(await page.evaluate(() => (window as any).measureCount)).toBe(0);
  expect(await page.evaluate(() => (window as any).binding.projected)).toBe(true);
});

for (const failure of ['resume', 'release'] as const) {
  test(`placement ${failure} rejection resumes consumer measurement when recovery rejects`, async ({ page }) => {
    await bindPlacement(page);
    await page.evaluate(() => {
      const w = window as any;
      w.invalidations = 0;
      w.resumedMeasurements = 0;
      w.binding.dispose();
      w.binding = w.placementEngine.bindProjectionPlacement(
        document.querySelector('#slot'),
        () => {
          w.measureCount++;
          return { ...w.latestPlacement };
        },
        () => {
          w.invalidations++;
          if (!w.binding.projected) w.resumedMeasurements++;
        },
      );
      w.events.moving({ slot: 1 });
    });
    await expect.poll(() => page.evaluate(() => (window as any).binding.projected)).toBe(true);
    await page.evaluate((failure) => {
      const w = window as any;
      w.failRelease = true;
      w.failVisibility = true;
      if (failure === 'resume') {
        w.failResume = true;
        w.events.shown({ slot: 1 });
      } else document.querySelector<HTMLElement>('#slot')!.style.width = '130px';
    }, failure);
    await expect.poll(() => page.evaluate((action) => (window as any).calls.some((c: any) => c.action === action), failure)).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).binding.projected)).toBe(false);
    expect(await page.evaluate(() => (window as any).invalidations)).toBeGreaterThan(0);
    expect(await page.evaluate(() => (window as any).resumedMeasurements)).toBeGreaterThan(0);
  });
}

test('an older session resume acknowledgement cannot clear a newer session placement owner', async ({ page }) => {
  await bindPlacement(page);
  await page.evaluate(() => {
    const w = window as any;
    w.holdResume = true;
    w.events.moving({ slot: 1 });
  });
  await expect.poll(() => page.evaluate(() => (window as any).binding.projected)).toBe(true);
  await page.evaluate(async () => {
    const w = window as any;
    w.newEvents = {};
    w.newPrepared = false;
    w.newSession = await w.sessionEngine.startNativeSession(
      {
        id: 'replacement',
        plugin: 'Example',
        projectionSelector: '#slot',
        failedFallback: 'native',
        captureMode: 'view',
        placementHandoff: true,
        receiveListeners: { projection: { web: ['replacementMoving'] } },
      },
      {
        send: async (request: any) => {
          if (request.action === 'prepared') w.newPrepared = true;
          if (request.action === 'prepare')
            return {
              token: 'replacement-pixels',
              parts: [{ ids: ['view'], url: 'file:///replacement.png', x: 8, y: 8, width: 120, height: 40 }],
            };
          if (request.action === 'cover' || request.action === 'restore') return { shown: true };
          return {};
        },
        listen: async () => ({ remove() {} }),
      },
      {
        addListener: async (name: string, callback: (event: unknown) => void) => {
          w.newEvents[name] = callback;
          return { remove() {} };
        },
      },
    );
  });
  await expect.poll(() => page.evaluate(() => (window as any).newPrepared)).toBe(true);
  await page.evaluate(() => (window as any).events.shown({ slot: 1 }));
  await expect.poll(() => page.evaluate(() => (window as any).pendingResume.length)).toBe(1);
  await page.evaluate(() => (window as any).newEvents.replacementMoving({}));
  await expect.poll(() => page.evaluate(() => (window as any).binding.projected)).toBe(true);
  await page.evaluate(() => (window as any).pendingResume.shift()({}));
  await page.waitForTimeout(50);
  expect(await page.evaluate(() => (window as any).binding.projected)).toBe(true);
  await page.evaluate(() => (window as any).session.destroy());
  expect(await page.evaluate(() => (window as any).binding.projected)).toBe(true);
});

test('a previous automatic-scroll resume cannot finish a newer image presentation', async ({ page }) => {
  await bindPlacement(page);
  await page.evaluate(() => {
    const w = window as any;
    w.holdResume = true;
    document.dispatchEvent(new Event('scroll'));
  });
  await expect.poll(() => page.evaluate(() => (window as any).pendingResume.length), { intervals: [10] }).toBe(1);
  await page.evaluate(() => document.dispatchEvent(new Event('scroll')));
  await expect
    .poll(() => page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'restore').length), { intervals: [10] })
    .toBe(2);
  await page.evaluate(() => (window as any).pendingResume.shift()({}));
  // The old draw acknowledgement must start a new resume, not retire its image.
  await expect.poll(() => page.evaluate(() => (window as any).pendingResume.length), { intervals: [10] }).toBe(1);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot-source', '');
  expect(await page.evaluate(() => (window as any).binding.projected)).toBe(true);
  await page.evaluate(() => (window as any).pendingResume.shift()({}));
  await expect(page.locator('#slot')).not.toHaveAttribute('data-native-ui-snapshot-source');
  await expect.poll(() => page.evaluate(() => (window as any).binding.projected)).toBe(false);
});

for (const next of ['scroll', 'web'] as const) {
  test(`reentering a returning image through ${next} does not send an intermediate visibility request`, async ({ page }) => {
    await bindPlacement(page);
    await page.evaluate(() => {
      const w = window as any;
      w.holdResume = true;
      document.dispatchEvent(new Event('scroll'));
    });
    await expect.poll(() => page.evaluate(() => (window as any).pendingResume.length), { intervals: [10] }).toBe(1);
    const actions = await page.evaluate((next) => {
      const w = window as any;
      w.calls = [];
      if (next === 'scroll') document.dispatchEvent(new Event('scroll'));
      else w.events.moving({ slot: 1 });
      return w.calls.map((request: any) => ({ action: request.action, visible: request.visible }));
    }, next);
    expect(actions.filter((request: any) => request.action === 'cover')).toHaveLength(1);
    expect(actions.filter((request: any) => request.action === 'visibility')).toHaveLength(0);
    await expect.poll(() => page.evaluate(() => (window as any).binding.projected), { intervals: [10] }).toBe(true);
  });
}

for (const [selector, name, value] of [
  ['#slot', 'id', 'slot'],
  ['[data-admob-projection="admob-123"]', 'data-admob-projection', 'admob-123'],
  ['[data-stripe-embedded-1]', 'data-stripe-embedded-1', ''],
]) {
  test(`only relevant mutations rescan ${selector}`, async ({ page }) => {
    await boot(page, true, selector);
    const slot = page.locator('#slot');
    await slot.evaluate((el, [name, value]) => el.setAttribute(name, value), [name, value]);
    await expect(slot).toHaveAttribute('data-native-ui-snapshot', /.+/);
    const scans = await page.evaluate(
      async ([name, value]) => {
        let count = 0;
        const original = document.querySelectorAll.bind(document);
        document.querySelectorAll = ((selector: string) => (count++, original(selector))) as typeof document.querySelectorAll;
        const noise = document.createElement('section');
        document.body.append(noise);
        noise.className = 'unrelated';
        await Promise.resolve();
        const skipped = count;
        noise.setAttribute(name, value);
        await Promise.resolve();
        document.querySelectorAll = original;
        return { skipped, relevant: count - skipped };
      },
      [name, value],
    );
    expect(scans.skipped).toBe(0);
    expect(scans.relevant).toBeGreaterThanOrEqual(1);
  });
}

test('descendant selectors track reparenting and host class changes', async ({ page }) => {
  await boot(page, false, '.host div');
  const host = page.locator('main');
  await host.evaluate((el) => {
    el.className = 'host';
    el.innerHTML = '<div style="width:120px;height:40px"></div><div></div>';
  });
  const slot = host.locator('div').first();
  await expect(slot).not.toHaveAttribute('data-native-ui-snapshot');
  await host.evaluate((el) => document.body.append(el.lastElementChild!));
  await expect(slot).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await host.evaluate((el) => el.classList.remove('host'));
  await expect(slot).not.toHaveAttribute('data-native-ui-snapshot');
});

test('native drag adopts prepared pixels without waiting for cover and restores without a scroll event', async ({ page }) => {
  await bindPlacement(page, true, true);
  await page.evaluate(() => {
    const w = window as any;
    w.holdCover = true;
    w.holdResume = true;
    w.interaction({ active: true, precovered: 'pixels' });
  });
  await expect.poll(() => page.evaluate(() => (window as any).pendingCover.length)).toBe(1);
  expect(await page.evaluate(() => (window as any).binding.projected)).toBe(true);
  await page.evaluate(() => (window as any).pendingCover.shift()({ shown: true }));
  await page.waitForTimeout(150);
  expect(await page.evaluate(() => (window as any).pendingResume.length)).toBe(0);
  await page.evaluate(() => (window as any).interaction({ active: false }));
  await expect.poll(() => page.evaluate(() => (window as any).pendingResume.length)).toBe(1);
  expect(await page.evaluate(() => (window as any).measureCount)).toBe(1);
  await page.evaluate(() => (window as any).pendingResume.shift()({}));
  await expect.poll(() => page.evaluate(() => (window as any).binding.projected)).toBe(false);
});

test('native drag without a retained cache reconciles placement and returns native ownership', async ({ page }) => {
  await bindPlacement(page, true, true);
  await page.evaluate(async () => {
    const w = window as any;
    w.noCapture = true;
    document.querySelector<HTMLElement>('#slot')!.style.width = '130px';
  });
  await expect(page.locator('#slot')).not.toHaveAttribute('data-native-ui-snapshot');
  await page.evaluate(() => (window as any).interaction({ active: true, precovered: 'pixels' }));
  await expect.poll(() => page.evaluate(() => (window as any).calls.some((c: any) => c.action === 'visibility' && c.placement))).toBe(true);
  await expect.poll(() => page.evaluate(() => (window as any).binding.projected)).toBe(false);
});

test('idle image retirement waits for early native cover reconciliation, including repeated invalidation', async ({ page }) => {
  await bindPlacement(page, true, true);
  await page.evaluate(() => {
    const w = window as any;
    w.noCapture = true;
    w.nativeCoverUnclaimed = true;
    w.holdRelease = true;
    document.querySelector<HTMLElement>('#slot')!.style.width = '130px';
  });
  await expect.poll(() => page.evaluate(() => (window as any).pendingRelease.length)).toBe(1);
  expect(await page.evaluate(() => (window as any).measureCount)).toBe(1);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => {
    document.querySelector<HTMLElement>('#slot')!.style.width = '140px';
  });
  await page.waitForTimeout(150);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => (window as any).pendingRelease.shift()({}));
  await expect(page.locator('#slot')).not.toHaveAttribute('data-native-ui-snapshot');
});

test('native hide retires a pending idle image immediately and cannot clear its successor', async ({ page }) => {
  await bindPlacement(page, true, true);
  await page.evaluate(() => {
    const w = window as any;
    w.holdRelease = true;
    w.noCapture = true;
    document.querySelector<HTMLElement>('#slot')!.style.width = '130px';
  });
  await expect.poll(() => page.evaluate(() => (window as any).pendingRelease.length)).toBe(1);
  await page.evaluate(() => (window as any).session.hide());
  await expect(page.locator('#slot')).not.toHaveAttribute('data-native-ui-snapshot');
  await page.evaluate(() => {
    const w = window as any;
    w.noCapture = false;
    w.holdRelease = false;
    w.session.show();
  });
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.evaluate(() => (window as any).pendingRelease.shift()({}));
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
});

for (const outcome of ['resolve', 'reject'] as const) {
  test(`a retired selector cannot resume when its pending hide will ${outcome}`, async ({ page }) => {
    await boot(page, true, '#slot', 'native');
    await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
    await page.evaluate(() => {
      const w = window as any;
      w.holdResume = true;
      w.events.moving({ slot: 1 });
      w.events.shown({ slot: 1 });
    });
    await expect.poll(() => page.evaluate(() => (window as any).pendingResume.length)).toBe(1);
    await page.evaluate(() => {
      const w = window as any;
      w.holdHide = true;
      w.retirementStart = w.calls.length;
      document.querySelector('#slot')!.id = 'departed';
    });
    await expect.poll(() => page.evaluate(() => (window as any).pendingHide.length)).toBe(1);
    await page.evaluate(() => (window as any).pendingResume.shift()({}));
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'resume').length)).toBe(1);
    await page.evaluate((outcome) => {
      const w = window as any;
      if (outcome === 'reject') w.rejectHide(new Error('Hide reply unavailable'));
      else w.pendingHide.shift()({});
    }, outcome);
    await expect(page.locator('#departed')).not.toHaveAttribute('data-native-ui-snapshot');
    await expect(page.locator('#departed')).not.toHaveAttribute('data-native-ui-session-surface');
    expect(
      await page.evaluate(() => {
        const w = window as any;
        return w.calls.slice(w.retirementStart).some((c: any) => c.action === 'visibility' && c.visible);
      }),
    ).toBe(false);
  });
}

test('value reflection follows current DOM ownership and rejects stale replies', async ({ page }) => {
  await page.setContent('<main></main>');
  await page.addScriptTag({ content: bundle });
  await page.evaluate(async () => {
    const w = window as any;
    w.pendingValues = [];
    w.valueEvents = {};
    w.session = await w.sessionEngine.startNativeSession(
      {
        id: 'values',
        plugin: 'Example',
        projectionSelector: '#value-slot',
        values: {
          selected: { property: 'value' },
          checked: { property: 'checked' },
        },
        receiveListeners: { update: ['updated'] },
      },
      {
        send: async (request: any) => (request.action === 'values' ? new Promise((resolve) => w.pendingValues.push(resolve)) : {}),
        listen: async () => ({ remove() {} }),
      },
      {
        addListener: async (name: string, callback: any) => {
          w.valueEvents[name] = callback;
          return { remove() {} };
        },
      },
    );
    w.notifications = [];
    for (const name of ['input', 'change', 'ionChange']) document.addEventListener(name, (event) => w.notifications.push(event.type));
    document.body.insertAdjacentHTML('beforeend', '<input id="value-slot" style="width:120px;height:40px">');
  });
  await expect.poll(() => page.evaluate(() => (window as any).pendingValues.length)).toBe(1);
  await page.evaluate(() => (window as any).pendingValues.shift()({ values: { selected: 'initial', checked: true, count: 2 } }));
  await expect(page.locator('#value-slot')).toHaveValue('initial');
  await expect(page.locator('#value-slot')).toHaveAttribute('data-native-ui-value-count', '2');
  expect(await page.evaluate(() => (window as any).notifications)).toEqual([]);
  await page.evaluate(() => {
    const w = window as any;
    w.valueEvents.updated({});
    w.valueEvents.updated({});
  });
  await expect.poll(() => page.evaluate(() => (window as any).pendingValues.length)).toBe(2);
  await page.evaluate(() => {
    const w = window as any;
    w.pendingValues.pop()({ values: { selected: 'new', checked: false } });
    w.pendingValues.shift()({ values: { selected: 'stale' } });
  });
  await expect(page.locator('#value-slot')).toHaveValue('new');
  expect(await page.locator('#value-slot').evaluate((element) => (element as HTMLInputElement).checked)).toBe(false);
  expect(await page.evaluate(() => (window as any).notifications)).toEqual([]);
  await page.evaluate(() => {
    const w = window as any;
    w.valueEvents.updated({});
    document.querySelector('#value-slot')!.outerHTML = '<input id="value-slot" style="width:120px;height:40px">';
  });
  await expect.poll(() => page.evaluate(() => (window as any).pendingValues.length)).toBe(2);
  await page.evaluate(() => {
    const w = window as any;
    w.pendingValues.pop()({ values: { selected: 'replacement' } });
    w.pendingValues.shift()({ values: { selected: 'departed' } });
  });
  await expect(page.locator('#value-slot')).toHaveValue('replacement');
  expect(await page.evaluate(() => (window as any).notifications.length)).toBe(0);
  await page.evaluate(() => (window as any).session.destroy());
  await expect(page.locator('#value-slot')).toHaveValue('replacement');
});

test('late custom element definitions receive current values through setters without reviving replaced hosts', async ({ page }) => {
  await page.setContent('<late-first id="slot"></late-first><late-attributes id="attributes"></late-attributes>');
  await page.addScriptTag({ content: bundle });
  await page.evaluate(async () => {
    const w = window as any;
    w.reads = [];
    w.currentValue = 'initial';
    w.assignments = [];
    const register = (id: string, values: any) =>
      w.sessionEngine.startNativeSession(
        { id, plugin: 'Example', projectionSelector: '#' + id, values, receiveListeners: { update: ['updated'] } },
        {
          send: async (request: any) => {
            if (request.action !== 'values') return {};
            w.reads.push(id);
            return { values: { selected: w.currentValue } };
          },
          listen: async () => ({ remove() {} }),
        },
        {
          addListener: async (_name: string, callback: any) => {
            if (id === 'slot') w.update = callback;
            return { remove() {} };
          },
        },
      );
    w.sessions = [await register('slot', { selected: { property: 'value' } }), await register('attributes', {})];
  });
  await expect(page.locator('#attributes')).toHaveAttribute('data-native-ui-value-selected', 'initial');
  await page.evaluate(() => {
    const w = window as any;
    w.currentValue = 'latest';
    w.update({});
    document.querySelector('#slot')!.outerHTML = '<late-current id="slot"></late-current>';
    customElements.define(
      'late-first',
      class extends HTMLElement {
        set value(value: string) {
          w.assignments.push(['retired', value]);
        }
      },
    );
  });
  await expect.poll(() => page.evaluate(() => document.querySelector('#slot')?.getAttribute('data-native-ui-destination'))).toBe('native');
  await page.evaluate(() => {
    const w = window as any;
    customElements.define(
      'late-current',
      class extends HTMLElement {
        set value(value: string) {
          w.assignments.push(['current', value]);
        }
      },
    );
  });
  await expect.poll(() => page.evaluate(() => (window as any).assignments)).toEqual([['current', 'latest']]);
  expect(await page.evaluate(() => Object.hasOwn(document.querySelector('#slot'), 'value'))).toBe(false);
  expect(await page.evaluate(() => (window as any).reads)).toEqual(['attributes', 'slot']);
  await page.evaluate(() => {
    document.querySelector('#slot')!.outerHTML = '<late-destroyed id="slot"></late-destroyed>';
  });
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-destination', 'native');
  await page.evaluate(async () => {
    const w = window as any;
    await Promise.all(w.sessions.map((session: any) => session.destroy()));
    customElements.define(
      'late-destroyed',
      class extends HTMLElement {
        set value(value: string) {
          w.assignments.push(['destroyed', value]);
        }
      },
    );
  });
  expect(await page.evaluate(() => (window as any).reads)).toEqual(['attributes', 'slot']);
  expect(await page.evaluate(() => (window as any).assignments)).toEqual([['current', 'latest']]);
});

for (const hide of [false, true]) {
  test(`idle retirement waits for placement and draw before reconciliation (hide: ${hide})`, async ({ page }) => {
    await bindPlacement(page, true, true);
    await page.evaluate(() => {
      const w = window as any;
      w.noCapture = w.holdInitialRelease = w.nativeCoverUnclaimed = w.holdRelease = true;
      w.calls = [];
      document.querySelector<HTMLElement>('#slot')!.style.width = '130px';
    });
    await expect.poll(() => page.evaluate(() => !!(window as any).pendingInitialRelease)).toBe(true);
    await page.evaluate(() => document.dispatchEvent(new Event('scroll')));
    await page.waitForTimeout(150);
    expect(await page.evaluate(() => (window as any).calls.some((c: any) => c.action === 'visibility' && c.visible))).toBe(false);
    await page.evaluate(() => (window as any).pendingInitialRelease({ requiresPlacement: true }));
    await expect.poll(() => page.evaluate(() => (window as any).pendingRelease.length)).toBe(1);
    expect(await page.evaluate(() => (window as any).measureCount)).toBe(1);
    expect(await page.evaluate(() => (window as any).calls.some((c: any) => c.action === 'visibility' && c.visible))).toBe(false);
    if (hide) {
      await page.evaluate(() => (window as any).session.hide());
      await expect(page.locator('#slot')).not.toHaveAttribute('data-native-ui-snapshot');
    }
    await page.evaluate(() => (window as any).pendingRelease.shift()({}));
    if (hide) await page.waitForTimeout(100);
    await expect
      .poll(() => page.evaluate(() => (window as any).calls.some((c: any) => c.action === 'visibility' && c.visible)))
      .toBe(!hide);
  });
}

test('newer retirement also blocks native reconciliation', async ({ page }) => {
  await bindPlacement(page, true, true);
  await page.evaluate(() => {
    const w = window as any;
    w.holdInitialRelease = true;
    w.calls = [];
    document.querySelector<HTMLElement>('#slot')!.style.width = '130px';
  });
  await expect.poll(() => page.evaluate(() => !!(window as any).pendingInitialRelease)).toBe(true);
  await page.evaluate(() => {
    const w = window as any;
    w.firstRelease = w.pendingInitialRelease;
    w.pendingInitialRelease = undefined;
    w.events.updated({ slot: 1 });
  });
  await expect.poll(() => page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'prepare').length)).toBeGreaterThan(0);
  await page.waitForTimeout(100);
  await page.evaluate(() => {
    document.querySelector<HTMLElement>('#slot')!.style.width = '140px';
  });
  await expect.poll(() => page.evaluate(() => !!(window as any).pendingInitialRelease)).toBe(true);
  await page.evaluate(() => (window as any).firstRelease({}));
  await page.waitForTimeout(100);
  expect(await page.evaluate(() => (window as any).calls.some((c: any) => c.action === 'visibility' && c.visible))).toBe(false);
  await page.evaluate(() => (window as any).pendingInitialRelease({}));
});

test('Web fallback cancels an idle reveal without waiting for the native hide acknowledgement', async ({ page }) => {
  await bindPlacement(page, true, true, 'web');
  await page.evaluate(() => {
    const w = window as any;
    w.noCapture = w.holdInitialRelease = w.holdHide = true;
    w.calls = [];
    document.querySelector<HTMLElement>('#slot')!.style.width = '130px';
  });
  await expect.poll(() => page.evaluate(() => !!(window as any).pendingInitialRelease)).toBe(true);
  await page.waitForTimeout(50);
  await page.evaluate(() => document.dispatchEvent(new Event('scroll')));
  await expect.poll(() => page.evaluate(() => (window as any).pendingHide.length)).toBe(1);
  expect(await page.evaluate(() => (window as any).calls.some((c: any) => c.action === 'visibility' && c.visible))).toBe(false);
  await expect(page.locator('#slot')).not.toHaveAttribute('data-native-ui-session-surface');
  await page.evaluate(() => {
    const w = window as any;
    w.pendingHide.shift()({});
    w.pendingInitialRelease({});
  });
});

test('pause re-covers native show without releasing placement ownership', async ({ page }) => {
  await bindPlacement(page);
  const application = buildSync({
    entryPoints: ['src/index.ts'],
    bundle: true,
    format: 'iife',
    globalName: 'appEngine',
    write: false,
  }).outputFiles[0].text;
  await page.addScriptTag({ content: application });
  await page.evaluate(() => (window as any).appEngine.pause());
  await expect.poll(() => page.evaluate(() => (window as any).binding.projected)).toBe(true);
  await page.evaluate(() => {
    const w = window as any;
    w.calls.length = 0;
    w.events.shown({ slot: 1 });
  });
  await expect.poll(() => page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'cover').length)).toBe(1);
  await expect.poll(() => page.evaluate(() => (window as any).binding.projected)).toBe(true);
  expect(await page.evaluate(() => (window as any).calls.some((c: any) => c.action === 'visibility'))).toBe(false);
  await page.evaluate(() => (window as any).appEngine.resume());
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-session-surface', 'native');
  await expect.poll(() => page.evaluate(() => (window as any).binding.projected)).toBe(false);
});

for (const path of ['direct contact', 'window notification']) {
  test(`first photo ${path} restores current placement and retains pixels until native draw`, async ({ page }) => {
    await bindPlacement(page, true, true);
    await page.evaluate(() => {
      const w = window as any;
      w.interaction({ active: true, precovered: 'pixels' });
    });
    await expect.poll(() => page.evaluate(() => (window as any).binding.projected)).toBe(true);
    await page.evaluate((path) => {
      const w = window as any;
      w.calls = [];
      w.holdResume = true;
      w.latestPlacement = { sequence: 12, x: 10, y: 180 };
      if (path === 'direct contact') {
        if (w.session.contact('stale-token')) throw new Error('Stale contact must not retire current pixels');
        if (!w.session.contact('pixels')) throw new Error('Current photo contact must be accepted');
      } else w.interaction({ active: true, nativeContact: 'pixels' });
      // A final compositor scroll notification can arrive after contact stopped inertia.
      document.dispatchEvent(new Event('scroll'));
    }, path);
    await expect.poll(() => page.evaluate(() => (window as any).pendingResume.length)).toBe(1);
    expect(await page.evaluate(() => (window as any).binding.projected)).toBe(true);
    expect(
      await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'restore').map((c: any) => c.placement)),
    ).toEqual([{ sequence: 12, x: 10, y: 180 }]);
    expect(await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'cover'))).toHaveLength(0);
    expect(await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'prepare'))).toHaveLength(0);
    await page.evaluate(() => (window as any).pendingResume.shift()({}));
    await expect.poll(() => page.evaluate(() => (window as any).binding.projected)).toBe(false);
  });
}

test('a form field named nodeType does not hide a newly inserted projection target', async ({ page }) => {
  await boot(page, false, '[data-stripe-embedded-1]');
  await expect.poll(() => page.evaluate(() => (window as any).calls.at(-1))).toEqual({ action: 'visibility', visible: false });
  const state = await page.evaluate(async () => {
    const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await frame();
    await frame();
    const form = document.createElement('form');
    form.innerHTML = '<input name="nodeType"><div data-stripe-embedded-1 style="width:120px;height:40px"></div>';
    document.body.append(form);
    await frame();
    return document.querySelector('[data-stripe-embedded-1]')!.getAttribute('data-native-ui-session-surface');
  });
  expect(state).toBe('native');
});

for (const timing of ['after', 'before', 'silent', 'empty root', 'peer destination'] as const) {
  test(`late shadow hydration registers the new scroll owner (host signal: ${timing})`, async ({ page }) => {
    await boot(page, false, '#slot', 'native');
    await page.evaluate((timing) => {
      const tag = timing === 'peer destination' ? 'main' : 'ion-content';
      document.body.innerHTML = `<${tag} style="display:block"><div style="height:800px"><div id="slot" style="width:120px;height:40px"></div><footer></footer></div></${tag}>`;
    }, timing);
    const slot = page.locator('#slot');
    await expect(slot).toHaveAttribute('data-native-ui-snapshot', /.+/);
    await page.evaluate(async (timing) => {
      const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const host = document.body.firstElementChild!;
      if (timing === 'before') {
        host.classList.add('hydrated');
        await frame();
      }
      const root = host.attachShadow({ mode: 'open' });
      if (timing === 'empty root') {
        host.classList.add('hydrated');
        await frame();
      }
      root.innerHTML = '<div style="height:100px;overflow:auto"><slot></slot></div>';
      if (timing === 'peer destination') document.querySelector('footer')!.setAttribute('data-native-ui-destination', 'web');
      if (timing === 'after') host.classList.add('hydrated');
      if (timing === 'before') document.querySelector('#slot')!.setAttribute('aria-label', 'Payment options');
    }, timing);
    await expect
      .poll(() => page.evaluate(() => (window as any).calls.some((r: any) => r.action === 'track' && r.scroll?.viewport.height === 100)), {
        timeout: 2000,
      })
      .toBe(true);
    await expect(slot).toHaveAttribute('data-native-ui-snapshot', /.+/);
    await page.evaluate(() => {
      (window as any).calls = [];
      document.body.firstElementChild!.shadowRoot!.firstElementChild!.scrollTop = 18;
    });
    await expect
      .poll(() => page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'cover').length), { timeout: 2000 })
      .toBe(1);
  });
}

test('large additions beside existing rows do not match each node separately', async ({ page }) => {
  await boot(page);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  const counts = await page.evaluate(async () => {
    const list = document.createElement('section');
    document.body.append(list);
    const original = Element.prototype.matches;
    let matches = 0;
    Element.prototype.matches = function (selector) {
      if (selector === '#slot') matches++;
      return original.call(this, selector);
    };
    const results: number[] = [];
    try {
      for (const mode of ['append', 'prepend', 'individual']) {
        list.innerHTML = '<div><span>existing</span></div>'.repeat(100);
        await Promise.resolve();
        matches = 0;
        const rows = Array.from({ length: 3000 }, () => document.createElement('div'));
        if (mode === 'individual') for (const row of rows) list.append(row);
        else if (mode === 'prepend') list.prepend(...rows);
        else list.append(...rows);
        await Promise.resolve();
        results.push(matches);
      }
      return results;
    } finally {
      Element.prototype.matches = original;
    }
  });
  for (const count of counts) expect(count).toBeLessThan(32);
});

test('a populated list keeps existing matches local and discovers new nested matches', async ({ page }) => {
  await boot(page, false);
  await page.evaluate(() => {
    document.body.innerHTML = '<section><div id="slot" style="width:120px;height:40px"></div></section>';
  });
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  const result = await page.evaluate(async () => {
    const list = document.querySelector('section')!;
    const original = document.querySelectorAll.bind(document);
    let scans = 0;
    document.querySelectorAll = ((selector: string) => {
      if (selector === '#slot') scans++;
      return original(selector);
    }) as typeof document.querySelectorAll;
    try {
      list.append(...Array.from({ length: 500 }, () => document.createElement('div')));
      await Promise.resolve();
      const unchanged = scans;
      const rows = Array.from({ length: 500 }, () => document.createElement('div'));
      rows[499].innerHTML = '<div id="slot"></div>';
      list.append(...rows);
      await Promise.resolve();
      return [unchanged, scans];
    } finally {
      document.querySelectorAll = original;
    }
  });
  expect(result).toEqual([0, 1]);
});

test('large sibling and nested batches bound projection searches and still discover the last target', async ({ page }) => {
  await boot(page, false);
  const costs = await page.evaluate(async () => {
    const original = Element.prototype.querySelector;
    let searches = 0;
    Element.prototype.querySelector = function (this: Element, selector: string) {
      if (selector === '#slot') searches++;
      return original.call(this, selector);
    } as typeof original;
    try {
      document.body.append(...Array.from({ length: 3000 }, () => document.createElement('div')));
      await Promise.resolve();
      const siblings = searches;
      searches = 0;
      let parent: Element = document.body;
      for (let i = 0; i < 400; i++) parent = parent.appendChild(document.createElement('div'));
      await Promise.resolve();
      const nested = searches;
      searches = 0;
      const wrapper = document.createElement('section');
      wrapper.append(...Array.from({ length: 3000 }, () => document.createElement('div')));
      document.body.append(wrapper);
      await Promise.resolve();
      const wrapped = searches;
      const sink = document.createElement('section');
      document.body.append(sink);
      await Promise.resolve();
      searches = 0;
      for (let i = 0; i < 3000; i++) sink.append(document.createElement('div'));
      await Promise.resolve();
      const individual = searches;
      // A single existing sibling may contain thousands of descendants.
      sink.innerHTML = '<section>' + '<div></div>'.repeat(3000) + '</section>';
      await Promise.resolve();
      searches = 0;
      sink.prepend(...Array.from({ length: 100 }, () => document.createElement('div')));
      await Promise.resolve();
      const populated = searches;
      const anchor = sink.firstChild!;
      searches = 0;
      sink.prepend(...Array.from({ length: 100 }, () => document.createElement('div')));
      document.createElement('aside').append(anchor);
      await Promise.resolve();
      const moved = searches;
      const nodes = Array.from({ length: 100 }, () => document.createElement('div'));
      nodes[99].id = 'slot';
      nodes[99].style.cssText = 'width:120px;height:40px';
      document.body.append(...nodes);
      return { siblings, nested, wrapped, individual, populated, moved };
    } finally {
      Element.prototype.querySelector = original;
    }
  });
  expect(costs.individual).toBe(1);
  expect(costs.populated).toBe(0);
  expect(costs.moved).toBe(0);
  for (const count of Object.values(costs)) expect(count).toBeLessThanOrEqual(1);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
});

test('adding unrelated siblings to a large page does not trigger a document scan', async ({ page }) => {
  await boot(page);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  const scans = await page.evaluate(async () => {
    const sink = document.createElement('section');
    const existing = document.createElement('section');
    existing.hidden = true;
    existing.innerHTML = '<div></div>'.repeat(30000);
    document.body.append(existing, sink);
    await Promise.resolve();
    const original = document.querySelectorAll.bind(document);
    let count = 0;
    document.querySelectorAll = ((s: string) => {
      if (s === '#slot') count++;
      return original(s);
    }) as typeof document.querySelectorAll;
    try {
      for (const size of [32, 33, 3000]) {
        sink.append(...Array.from({ length: size }, () => document.createElement('div')));
        await Promise.resolve();
      }
      for (let i = 0; i < 400; i++) sink.append('text');
      await Promise.resolve();
      return count;
    } finally {
      document.querySelectorAll = original;
    }
  });
  expect(scans).toBe(0);
});

test('reparenting a slot within an existing shadow tree detaches the old scroller', async ({ page }) => {
  await boot(page, false);
  await page.evaluate(() => {
    const host = document.createElement('ion-content');
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<div style="height:90px;overflow:auto"><slot></slot></div><div style="height:120px;overflow:auto"></div>';
    host.innerHTML = '<div style="height:500px"><div id="slot" style="width:120px;height:40px"></div></div>';
    document.body.append(host);
  });
  const height = () => page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'track').at(-1)?.scroll?.viewport.height);
  await expect.poll(height).toBe(90);
  await page.evaluate(() => {
    const root = document.querySelector('ion-content')!.shadowRoot!;
    root.lastElementChild!.append(root.querySelector('slot')!);
  });
  await expect.poll(height).toBe(120);
  await expect(page.locator('#slot')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  const covers = await page.evaluate(async () => {
    const root = document.querySelector('ion-content')!.shadowRoot!;
    const calls = ((window as any).calls = []);
    root.firstElementChild!.dispatchEvent(new Event('scroll'));
    await Promise.resolve();
    const before = calls.length;
    root.lastElementChild!.dispatchEvent(new Event('scroll'));
    await Promise.resolve();
    return [before, calls.filter((r: any) => r.action === 'cover').length];
  });
  expect(covers).toEqual([0, 1]);
});

test('sessions share pending shadow checks and release them when detached', async ({ page }) => {
  await page.setContent('<app-shell><div id="first"></div><div id="second"></div></app-shell>');
  await page.addScriptTag({ content: bundle });
  const result = await page.evaluate(async () => {
    const active = new Set<number>();
    const start = window.setInterval.bind(window);
    const stop = window.clearInterval.bind(window);
    window.setInterval = ((fn: TimerHandler, ms: number, ...args: unknown[]) => {
      const id = start(fn, ms, ...args);
      active.add(id);
      return id;
    }) as typeof window.setInterval;
    window.clearInterval = (id?: number) => {
      if (id !== undefined) active.delete(id);
      stop(id);
    };
    try {
      const sessions = await Promise.all(
        ['first', 'second'].map((id) =>
          (window as any).sessionEngine.startNativeSession(
            { id, plugin: 'Example', projectionSelector: '#' + id },
            { send: async () => ({}), listen: async () => ({ remove() {} }) },
          ),
        ),
      );
      const counts = [active.size];
      await sessions[0].destroy();
      counts.push(active.size);
      await sessions[1].destroy();
      counts.push(active.size);
      return counts;
    } finally {
      window.setInterval = start;
      window.clearInterval = stop;
    }
  });
  expect(result).toEqual([1, 1, 0]);
});
