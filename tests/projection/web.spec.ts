import { expect, test, type Page } from '@playwright/test';
import { buildSync } from 'esbuild';
const bundle = buildSync({ entryPoints: ['src/index.ts'], bundle: true, format: 'iife', globalName: 'engine', write: false }).outputFiles[0]
  .text;
const boot = async (page: Page) => {
  await page.setContent(
    '<main id="surface" style="position:relative"><div id="scroll" style="height:300px;width:300px;overflow:auto"><div style="height:100px"></div><div id="source" style="width:120px;height:40px"><button>Web action</button></div><div style="height:900px"></div></div></main><div id="other"></div>',
  );
  await page.evaluate(() => {
    (window as any).Capacitor = {
      convertFileSrc: (url: string) =>
        'data:image/svg+xml,' +
        encodeURIComponent(
          `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" fill="${url.endsWith('/ad.png') ? 'blue' : 'red'}"/></svg>`,
        ),
    };
  });
  await page.addScriptTag({ content: bundle });
  await page.evaluate(() => {
    const w = window as any;
    w.createProjection = (target: HTMLElement, namespace: string, send: any, options = {}) =>
      w.engine.createWebProjection(
        w.engine.createWebProjectionScope(target, namespace),
        { listen: async () => ({ remove() {} }), send },
        { wake() {}, blocked: () => false, captureDelayMs: 0, ...options },
      );
  });
};
const prepare = async (
  page: Page,
  {
    shadow = false,
    proxy = false,
    shared = false,
    events = false,
    captureDelayMs,
    transient = false,
    webSurface = false,
    opaqueUnderlay = false,
  }: {
    shadow?: boolean;
    proxy?: boolean;
    shared?: boolean;
    events?: boolean;
    captureDelayMs?: number;
    transient?: boolean;
    webSurface?: boolean;
    opaqueUnderlay?: boolean;
  } = {},
) => {
  await boot(page);
  if (shadow)
    await page.evaluate(() => {
      const host = document.createElement('div');
      host.attachShadow({ mode: 'open' }).append(document.querySelector('main')!);
      document.body.append(host);
      (window as any).sourceRoot = host.shadowRoot;
    });
  await page.evaluate(
    async ({ proxy, shared, events, captureDelayMs, transient, webSurface, opaqueUnderlay }) => {
      const w = window as any,
        source = (w.sourceRoot ?? document).querySelector('#source') as HTMLElement,
        owner = (w.sourceRoot ?? document).querySelector('#scroll') as HTMLElement;
      const rect = source.getBoundingClientRect(),
        viewport = owner.getBoundingClientRect();
      w.calls = [];
      w.revision = 1;
      w.coverReplies = [];
      if (proxy) {
        const target = document.createElement('button');
        target.id = 'proxy';
        target.textContent = 'Web proxy';
        document.body.append(target);
      }
      if (shared) {
        const host = document.createElement('div');
        host.id = 'projection-host';
        host.style.cssText = 'position:absolute;inset:0;z-index:7;pointer-events:none';
        document.querySelector('#surface')!.append(host);
      }
      w.scope = w.engine.createWebProjectionScope(
        shared ? document.getElementById('projection-host') : proxy ? document.getElementById('proxy') : source,
        'test',
      );
      w.source = {
        element: source,
        scrollElement: owner,
        control: {
          id: 'counter',
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          scroll: {
            id: 'owner',
            offsetX: 0,
            offsetY: 0,
            viewport: { x: viewport.x, y: viewport.y, width: viewport.width, height: viewport.height },
            clip: { x: viewport.x, y: viewport.y, width: viewport.width, height: viewport.height },
            contentWidth: 300,
            contentHeight: 1040,
            frame: { x: 0, y: 100, width: 120, height: 40 },
          },
        },
      };
      w.manager = await w.engine.createWebProjection(
        w.scope,
        {
          send: async (request: any) => {
            w.calls.push(request);
            if (request.action === 'prepare')
              return {
                token: w.nextToken ?? 'image',
                parts: [{ ids: ['counter'], url: 'file:///image.png', x: rect.x, y: rect.y, width: rect.width, height: rect.height }],
              };
            if (request.action === 'cover') {
              if (w.holdCover) return new Promise((resolve) => w.coverReplies.push(resolve));
              return { shown: true };
            }
            if (request.action === 'release' && w.failRelease) throw new Error('release rejected');
            if (request.action === 'release' && w.holdRelease) return new Promise((resolve) => (w.releaseReply = resolve));
            return transient && request.action === 'restore' ? { shown: !w.failRestore } : {};
          },
          listen: async (listener: (event: { active: boolean }) => void) => {
            w.interact = listener;
            return {
              remove() {
                w.removed = true;
              },
            };
          },
        },
        {
          captureDelayMs,
          transient,
          imageSurface: webSurface ? document.body : undefined,
          opaqueUnderlay,
          wake() {
            w.onWake?.();
          },
          blocked: () => !!w.blocked,
          revision: () => w.revision,
          events: events
            ? {
                addListener: async (name: string, callback: (event: unknown) => void) => {
                  (w.eventListeners ??= {})[name] = callback;
                  return { remove: () => (w.removedEvents ??= []).push(name) };
                },
                update: ['setColors', 'shown'],
                projection: { native: ['shown'], web: ['transitionStarted'], none: ['hidden'] },
                accepts: (event: any) => event.id === 'counter',
              }
            : undefined,
        },
      );
      w.manager.consider(1, [w.source]);
    },
    { proxy, shared, events, captureDelayMs, transient, webSurface, opaqueUnderlay },
  );
  await expect(page.locator(shared ? '#projection-host' : proxy ? '#proxy' : '#source')).toHaveAttribute('data-native-ui-snapshot', /.+/);
};

for (const composite of ['partial', 'companion', 'replacement'] as const)
  test(`image leases and source-context validation use the declared ${composite} sources`, async ({ page }) => {
    await boot(page);
    await page.evaluate(async (composite) => {
      const w = window as any;
      const anchor = document.getElementById('source')!;
      anchor.innerHTML = '<button id="selected">Native</button><button id="unselected">Web</button>';
      const selected = document.getElementById('selected')!;
      const fallback = document.createElement('div');
      document.body.append(fallback);
      w.claimCalls = [];
      w.claimManager = await w.createProjection(
        fallback,
        'claims',
        async (request: any) => {
          w.claimCalls.push(request);
          if (request.action === 'prepare')
            return { token: 'claims-image', parts: [{ ids: ['group'], url: 'file:///image.png', x: 0, y: 0, width: 120, height: 40 }] };
          return { shown: true };
        },
        {
          current: (sources: HTMLElement[]) => {
            w.currentClaimIDs = sources.map((source) => source.id);
            return sources.every((source) => !!source.closest('#surface'));
          },
        },
      );
      w.claimManager.consider(1, [
        {
          element: anchor,
          sources: composite !== 'companion' ? [selected] : [anchor, selected],
          control: { id: 'group', x: 0, y: 0, width: 120, height: 40 },
        },
      ]);
    }, composite);
    const expected = composite !== 'companion' ? ['selected'] : ['source', 'selected'];
    await expect
      .poll(() => page.evaluate(() => (window as any).claimManager.preparedOwners.map((source: HTMLElement) => source.id)))
      .toEqual(expected);
    if (composite === 'replacement') {
      const owners = await page.evaluate(() => {
        const w = window as any;
        w.claimManager.consider(2, [
          {
            element: document.getElementById('source'),
            sources: [document.getElementById('unselected')],
            control: { id: 'group', x: 0, y: 0, width: 120, height: 40 },
          },
        ]);
        w.claimManager.begin();
        return w.claimManager.owners.length;
      });
      expect(owners).toBe(0); // Matching geometry cannot lease the previous DOM source.
      await page.evaluate(() => (window as any).claimManager.destroy());
      return;
    }
    await page.evaluate(() => (window as any).claimManager.begin());
    await expect
      .poll(() => page.evaluate(() => (window as any).claimManager.visibleOwners.map((source: HTMLElement) => source.id)))
      .toEqual(expected);
    expect(await page.evaluate(() => (window as any).currentClaimIDs)).toEqual(expected);
    if (composite === 'partial')
      expect(
        await page.evaluate(() =>
          (window as any).claimManager.owners.some((source: HTMLElement) => source.contains(document.getElementById('unselected'))),
        ),
      ).toBe(false);
    await page.evaluate(() => {
      // The anchor remains mounted, but a represented source has left its context.
      document.getElementById('other')!.append(document.getElementById('selected')!);
      (window as any).claimManager.end();
    });
    expect(await page.evaluate(() => (window as any).claimManager.token)).toBeUndefined();
    expect(await page.evaluate(() => (window as any).claimManager.visibleOwners.length)).toBe(0);
    await page.evaluate(() => (window as any).claimManager.destroy());
  });

test('returning images follow host motion until native acknowledges restoration', async ({ page }) => {
  await prepare(page);
  await page.clock.install();
  await page.evaluate(async () => {
    const w = window as any;
    w.registry = w.engine.createWebProjectionSurfaces();
    await w.registry.ensure(document.querySelector('main'), async () => w.manager);
    w.manager.begin();
  });
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => {
    const w = window as any,
      host = document.querySelector('#source') as HTMLElement;
    host.style.boxSizing = 'border-box';
    w.manager.end();
    w.registry.changed();
    host.style.borderLeft = '20px solid blue';
    w.registry.followMotion(new Map([[host, true]]));
  });
  await page.clock.runFor(32);
  expect(
    await page.evaluate(() => {
      const host = document.querySelector('#source')!;
      return host.querySelector('img')!.getBoundingClientRect().x - host.getBoundingClientRect().x;
    }),
  ).toBe(0);
});

for (const moving of [false, true]) {
  test(`prepared pixels persist until matching restore ACK (moving surface: ${moving})`, async ({ page }) => {
    await prepare(page, { captureDelayMs: 50, transient: moving, webSurface: moving });
    const ownership = () =>
      page.evaluate(() => {
        const manager = (window as any).manager;
        return [manager.owners.length, manager.visibleOwners.length, manager.preparedOwners.length];
      });
    expect(await ownership()).toEqual([0, 0, 1]);
    await page.evaluate(() => (window as any).manager.begin());
    await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
    expect(await ownership()).toEqual([1, 1, 1]);
    expect(await page.evaluate(() => getComputedStyle(document.querySelector('img[data-native-ui-projection-image]')!).opacity)).toBe('1');
    expect(await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'prepare').length)).toBe(1);
    await page.evaluate(() => {
      const w = window as any;
      w.manager.end();
      w.manager.updated(undefined, ['counter'], 1);
    });
    await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
    expect(await ownership()).toEqual([0, 1, 1]);
    await page.evaluate(() => (window as any).manager.updated(undefined, ['counter'], 2));
    await expect(page.locator('#source')).not.toHaveAttribute('data-native-ui-snapshot-visible');
    await expect(page.locator('button')).toBeVisible();
    expect(await ownership()).toEqual([0, 0, 1]);
    if (moving) expect(await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'restore').length)).toBe(1);
  });
}
for (const related of [true, false])
  test(`image geometry invalidation is owner-scoped (${related})`, async ({ page }) => {
    await prepare(page);
    await page.evaluate(() => {
      const w = window as any;
      w.source.sources = [document.querySelector('#source button')];
      w.manager.consider(2, [w.source]);
    });
    await expect.poll(() => page.evaluate(() => (window as any).manager.preparedOwners[0]?.tagName)).toBe('BUTTON');
    const layers = await page.evaluate((related) => {
      const w = window as any,
        owner = document.querySelector('#scroll') as HTMLElement;
      if (related) owner.scrollTop = 50;
      w.manager.changed(related ? owner : document.querySelector('#other'));
      w.manager.begin();
      return w.manager.owners.length;
    }, related);
    expect(layers).toBe(related ? 0 : 1);
  });
test('interaction keeps the completed pre-interaction image', async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => {
    const w = window as any;
    w.interact({ active: true });
    w.manager.changed();
    w.manager.begin();
  });
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  expect(await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'prepare').length)).toBe(1);
});
for (const rtl of [false, true])
  test(`scroll placement reports fractional geometry and signed offsets (${rtl ? 'RTL' : 'LTR'})`, async ({ page }) => {
    await boot(page);
    const placement = await page.evaluate((rtl) => {
      const w = window as any,
        owner = document.querySelector('#scroll') as HTMLElement,
        source = document.querySelector('#source') as HTMLElement;
      document.body.style.margin = '0';
      owner.style.cssText =
        'position:absolute;left:20.25px;top:30.5px;width:300.5px;height:300px;overflow:auto;border:1px solid;direction:' +
        (rtl ? 'rtl' : 'ltr');
      owner.firstElementChild!.setAttribute('style', 'width:1200px;height:100px');
      owner.scrollLeft = rtl ? -40 : 40;
      owner.scrollTop = 50;
      return w.engine.readScrollPlacement(source, owner, () => 'owner');
    }, rtl);
    // Independent fixture coordinates: reconstructing a DOM rect from frame + viewport
    // would also pass if both fields carried the same incorrect border offset.
    expect(placement).toMatchObject({
      id: 'owner',
      offsetX: rtl ? -40 : 40,
      offsetY: 50,
      viewport: { x: 21.25, y: 31.5, width: 300.5, height: 300 },
      clip: { x: 21.25, y: 31.5, width: 300.5, height: 300 },
      frame: { x: rtl ? 180.5 : 0, y: 100, width: 120, height: 40 },
    });
  });
test('unsupported transforms keep the Web layout intact', async ({ page }) => {
  await boot(page);
  expect(
    await page.evaluate(() => {
      const w = window as any,
        owner = document.querySelector('#scroll') as HTMLElement;
      owner.style.transform = 'translateY(1px)';
      return w.engine.readScrollPlacement(document.querySelector('#source'), owner, () => 'owner');
    }),
  ).toBeUndefined();
});
test('ACK during motion never establishes a stale origin; content resize requires reacquisition', async ({ page }) => {
  await prepare(page);
  expect(
    await page.evaluate(() => {
      const w = window as any,
        b = w.engine.createScrollBindings(),
        s = w.source,
        owner = s.scrollElement;
      const attempt = b.acquiring([s], innerWidth);
      b.changed(owner);
      const stale = b.unconfirmed([s], attempt).has(owner),
        moving = b.eligible(s, innerWidth);
      b.settled(owner);
      b.acknowledge([s], innerWidth);
      const reuse = b.reuse(s, innerWidth);
      const changed = { ...s, control: { ...s.control, scroll: { ...s.control.scroll, contentHeight: 2000 } } };
      return { stale, moving, reuse, resized: b.reuse(changed, innerWidth) };
    }),
  ).toEqual({ stale: true, moving: false, reuse: true, resized: false });
});

test('image presentation works inside a shadow tree and restores Web', async ({ page }) => {
  await prepare(page, { shadow: true });
  await page.evaluate(() => (window as any).manager.begin());
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  expect(await page.evaluate(() => getComputedStyle((window as any).source.element.querySelector('img')).opacity)).toBe('1');
  await page.evaluate(async () => (window as any).manager.destroy());
  await expect(page.locator('button')).toBeVisible();
  expect(await page.evaluate(() => (window as any).sourceRoot.querySelectorAll('style[data-native-ui-snapshot-base]').length)).toBe(0);
});

test('identical native tokens stay isolated across plugin scopes and teardown', async ({ page }) => {
  await prepare(page, { proxy: true });
  await page.evaluate(async () => {
    const w = window as any,
      element = document.createElement('div');
    element.id = 'second';
    element.style.cssText = 'height:40px;width:120px';
    element.textContent = 'Ad slot';
    document.body.append(element);
    const r = element.getBoundingClientRect();
    w.secondScope = w.engine.createWebProjectionScope(element, 'ads');
    w.second = await w.engine.createWebProjection(
      w.secondScope,
      {
        send: async (request: any) =>
          request.action === 'prepare'
            ? { token: 'image', parts: [{ ids: ['ad'], url: 'file:///ad.png', x: r.x, y: r.y, width: r.width, height: r.height }] }
            : { shown: true },
        listen: async () => ({
          remove() {
            w.secondRemoved = true;
          },
        }),
      },
      { wake() {}, blocked: () => false },
    );
    w.second.consider(1, [{ element, control: { id: 'ad', x: r.x, y: r.y, width: r.width, height: r.height } }]);
  });
  await expect(page.locator('#second')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.evaluate(async () => {
    const w = window as any;
    w.manager.begin();
    w.second.begin();
  });
  await expect(page.locator('#second')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await expect(page.locator('#proxy')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  expect(
    await page.evaluate(() => {
      const first = document.querySelector('#proxy')!,
        second = document.querySelector('#second')!;
      return {
        distinct: first.getAttribute('data-native-ui-snapshot') !== second.getAttribute('data-native-ui-snapshot'),
        first: decodeURIComponent((first.querySelector('img') as HTMLImageElement).src).includes('fill="red"'),
        second: decodeURIComponent((second.querySelector('img') as HTMLImageElement).src).includes('fill="blue"'),
      };
    }),
  ).toEqual({ distinct: true, first: true, second: true });
  await page.evaluate(() => (window as any).manager.destroy());

  await expect(page.locator('#proxy')).not.toHaveAttribute('data-native-ui-snapshot-prepared');
  await expect(page.locator('#proxy')).toBeVisible();
  expect(
    await page.evaluate(() => {
      const w = window as any;
      return {
        removed: w.removed,
        owners: w.manager.owners.length,
        reset: w.calls.some((c: any) => c.action === 'reset'),
        released: w.calls.some((c: any) => c.action === 'release'),
        styles: document.querySelectorAll('style[data-native-ui-snapshot-base]').length,
      };
    }),
  ).toEqual({ removed: true, owners: 0, reset: false, released: true, styles: 1 });
  expect(
    await page.evaluate(() => {
      const w = window as any;
      return {
        owners: w.second.owners.length,
        removed: !!w.secondRemoved,
        opacity: getComputedStyle(document.querySelector('#second > img')!).opacity,
      };
    }),
  ).toEqual({ owners: 1, removed: false, opacity: '1' });
  await page.evaluate(() => (window as any).second.destroy());
  expect(await page.evaluate(() => document.querySelectorAll('style[data-native-ui-snapshot-base]').length)).toBe(0);
});

for (const surface of ['element', 'shared', 'moving'] as const)
  test(`delayed cover never exposes pixels before Native is hidden (${surface})`, async ({ page }) => {
    const shared = surface === 'shared';
    await prepare(page, { shared, captureDelayMs: 50, transient: surface === 'moving', webSurface: surface === 'moving' });
    const host = page.locator(shared ? '#projection-host' : '#source');
    await page.evaluate(() => {
      const w = window as any;
      w.holdCover = true;
      w.manager.begin();
    });
    expect(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'cover').length)).toBe(1);
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(host).not.toHaveAttribute('data-native-ui-snapshot-visible');
    expect(
      await page.evaluate(() => {
        const w = window as any;
        return {
          pending: w.manager.handoffPending,
          visible: w.manager.visibleOwners.length,
          painted: w.calls.some((c: any) => c.action === 'painted'),
        };
      }),
    ).toEqual({ pending: false, visible: 0, painted: false });
    await page.evaluate(() => (window as any).coverReplies.shift()({ shown: true }));
    await expect(host).toHaveAttribute('data-native-ui-snapshot-visible', '');
    await expect.poll(() => page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'painted').length)).toBe(1);
    expect(await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'prepare').length)).toBe(1);
  });

for (const completion of ['paint', 'restore', 'destroy'] as const)
  test(`entry copy waits for a paint boundary and cancels stale painted notifications (${completion})`, async ({ page }) => {
    await prepare(page);
    await page.evaluate(() => {
      const w = window as any;
      const callbacks = new Map<number, FrameRequestCallback>();
      let next = 0;
      window.requestAnimationFrame = (callback) => {
        callbacks.set(++next, callback);
        return next;
      };
      window.cancelAnimationFrame = (id) => {
        callbacks.delete(id);
      };
      w.paintFrame = () => {
        const frame = [...callbacks.values()];
        callbacks.clear();
        frame.forEach((callback) => callback(performance.now()));
      };
      w.holdCover = true;
      w.manager.begin();
      w.coverReplies.shift()({ shown: true });
    });
    expect(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'painted'))).toHaveLength(0);
    await page.evaluate(() => (window as any).paintFrame());
    // The first callback is still before WebKit can paint the newly visible image.
    expect(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'painted'))).toHaveLength(0);
    await page.evaluate(async (completion) => {
      const w = window as any;
      if (completion === 'restore') {
        w.manager.end();
        w.manager.updated(undefined, ['counter'], 2);
      } else if (completion === 'destroy') await w.manager.destroy();
      w.paintFrame();
    }, completion);
    expect(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'painted'))).toHaveLength(
      completion === 'paint' ? 1 : 0,
    );
  });

test('a late cover reply cannot expose a reopened cached image before its own cover succeeds', async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => {
    const w = window as any;
    w.holdCover = true;
    w.manager.begin();
    w.manager.end();
    w.manager.updated(undefined, ['counter'], 2);
    w.manager.begin();
    w.coverReplies.shift()({ shown: true });
  });
  await expect(page.locator('#source')).not.toHaveAttribute('data-native-ui-snapshot-visible');
  await page.evaluate(() => (window as any).coverReplies.shift()({ shown: true }));
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  expect(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'prepare').length)).toBe(1);
});

test('cover without a positive acknowledgement restores Web ownership', async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => {
    const w = window as any;
    w.holdCover = true;
    w.manager.begin();
    w.coverReplies.shift()({});
  });
  await expect.poll(() => page.evaluate(() => (window as any).manager.owners.length)).toBe(0);
  await expect(page.locator('#source')).not.toHaveAttribute('data-native-ui-snapshot-visible');
  expect(await page.evaluate(() => (window as any).manager.token)).toBeUndefined();
  await expect(page.locator('#source button')).toBeVisible();
});

test('existing fallback DOM, listeners, values and application updates survive handoff', async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => {
    const w = window as any,
      host = w.scope.element;
    w.originalHost = host;
    w.originalButton = host.querySelector('button');
    w.clicks = 0;
    w.originalButton.addEventListener('click', () => w.clicks++);
    host.setAttribute('aria-hidden', 'false');
    const input = document.createElement('input');
    input.value = 'before';
    host.append(input);
    w.originalInput = input;
    host.style.opacity = '0.25';
    host.style.overflow = 'hidden';
    w.originalStyle = host.getAttribute('style');
    w.manager.begin();
  });
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await expect(page.locator('#source')).toHaveCSS('opacity', '0.25');
  await expect(page.locator('#source')).toHaveCSS('overflow', 'hidden');
  expect(
    await page.locator('img[data-native-ui-projection-image]').evaluate((image: HTMLImageElement) => ({
      inert: image.inert,
      hidden: image.getAttribute('aria-hidden'),
      pointer: getComputedStyle(image).pointerEvents,
    })),
  ).toEqual({ inert: true, hidden: 'true', pointer: 'none' });
  await page.evaluate(() => {
    const w = window as any;
    w.originalInput.value = 'updated';
    w.originalButton.disabled = true;
    w.manager.end();
    w.manager.updated(undefined, ['counter'], 2);
  });
  expect(
    await page.evaluate(() => {
      const w = window as any,
        host = document.querySelector('#source')!;
      return {
        same: host === w.originalHost,
        button: host.querySelector('button') === w.originalButton,
        input: host.querySelector('input') === w.originalInput,
        value: w.originalInput.value,
        disabled: w.originalButton.disabled,
        inert: host.hasAttribute('inert'),
        aria: host.getAttribute('aria-hidden'),
        style: host.getAttribute('style') === w.originalStyle,
      };
    }),
  ).toEqual({ same: true, button: true, input: true, value: 'updated', disabled: true, inert: false, aria: 'false', style: true });
  await page.evaluate(() => {
    (window as any).originalButton.disabled = false;
  });
  await page.locator('#source button').click();
  expect(await page.evaluate(() => (window as any).clicks)).toBe(1);
});

test('fixed fallback follows its renderer-owned parent without recapturing', async ({ page }) => {
  await prepare(page, { proxy: true });
  await page.evaluate(() => {
    const w = window as any,
      surface = document.querySelector<HTMLElement>('#surface')!;
    surface.style.transform = 'translate(10px,20px)';
    surface.append(w.scope.element);
    w.manager.begin();
  });
  await expect(page.locator('#proxy')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  expect(await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'prepare').length)).toBe(1);
  const relativeFrame = () =>
    page.evaluate(() => {
      const host = document.querySelector('#proxy')!;
      const image = host.querySelector('img')!.getBoundingClientRect();
      const target = host.getBoundingClientRect();
      return { x: image.x - target.x, y: image.y - target.y, width: image.width, height: image.height };
    });
  const beforeMove = await relativeFrame();
  await page.evaluate(() => {
    const w = window as any;
    document.querySelector('#other')!.append(w.scope.element);
    w.manager.moved();
  });
  expect(await relativeFrame()).toEqual(beforeMove);
  await page.evaluate(() => (window as any).manager.destroy());
  await expect(page.locator('#other #proxy')).toBeVisible();
});

test('detached fallback cannot be replaced by an unrelated DOM', async ({ page }) => {
  await prepare(page, { proxy: true });
  await page.evaluate(() => {
    const w = window as any;
    w.scope.element.remove();
    w.manager.begin();
  });
  expect(await page.evaluate(() => (window as any).calls.some((c: any) => c.action === 'cover'))).toBe(false);
});

test('fallback adopted into another document is rejected on return', async ({ page }) => {
  await prepare(page, { proxy: true });
  await page.evaluate(() => (window as any).manager.begin());
  await expect(page.locator('#proxy')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  expect(
    await page.evaluate(() => {
      const w = window as any,
        frame = document.createElement('iframe');
      document.body.append(frame);
      frame.contentDocument!.body.append(w.scope.element);
      w.manager.end();
      return {
        owners: w.manager.owners.length,
        restoring: w.manager.restoring,
        visible: w.scope.element.hasAttribute('data-native-ui-snapshot-visible'),
        restores: w.calls.filter((c: any) => c.action === 'restore').length,
      };
    }),
  ).toEqual({ owners: 0, restoring: false, visible: false, restores: 0 });
});

test('batch uses one capture, listener and cover for multiple fixed fallback DOMs', async ({ page }) => {
  await boot(page);
  await page.evaluate(async () => {
    const w = window as any,
      first = document.querySelector<HTMLElement>('#source')!,
      second = document.querySelector<HTMLElement>('#other')!;
    second.style.cssText = 'width:120px;height:40px';
    w.calls = [];
    w.listeners = 0;
    w.batch = await w.engine.createWebProjectionBatch(
      {
        send: async (request: any) => {
          w.calls.push(request);
          return request.action === 'prepare'
            ? {
                token: 'batch',
                parts: request.ids.map((id: string) => ({ ids: [id], url: 'file:///pixels', x: 0, y: 0, width: 120, height: 40 })),
              }
            : { shown: true };
        },
        listen: async () => {
          w.listeners++;
          return { remove() {} };
        },
      },
      { wake() {}, blocked: () => false },
    );
    w.batchSources = [first, second].map((element, index) => ({
      scope: w.engine.createWebProjectionScope(element, 'batch'),
      element,
      control: { id: String(index), x: 0, y: 0, width: 120, height: 40 },
    }));
    w.batch.consider(1, w.batchSources);
  });
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await expect(page.locator('#other')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.evaluate(() => (window as any).batch.begin());
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await expect(page.locator('#other')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  expect(
    await page.evaluate(() => {
      const w = window as any;
      return {
        listeners: w.listeners,
        captures: w.calls.filter((c: any) => c.action === 'prepare').length,
        covers: w.calls.filter((c: any) => c.action === 'cover').length,
      };
    }),
  ).toEqual({ listeners: 1, captures: 1, covers: 1 });
  await page.evaluate(async () => {
    const w = window as any;
    w.batch.end();
    w.batch.updated(undefined, ['0', '1'], 2);
    await w.batch.destroy();
  });
  await expect(page.locator('#source button')).toBeVisible();
  await expect(page.locator('#other')).not.toHaveAttribute('data-native-ui-snapshot');
});

test('empty batch can begin and be destroyed before a document is known', async ({ page }) => {
  await boot(page);
  expect(
    await page.evaluate(async () => {
      const w = window as any;
      let listeners = 0;
      const batch = await w.engine.createWebProjectionBatch(
        {
          send: async () => ({}),
          listen: async () => {
            listeners++;
            return { remove() {} };
          },
        },
        { wake() {}, blocked: () => false },
      );
      batch.begin();
      batch.end();
      await batch.destroy();
      return listeners;
    }),
  ).toBe(0);
});

test('batch rejects mixed documents and disposes a listener resolved after teardown', async ({ page }) => {
  await boot(page);
  expect(
    await page.evaluate(async () => {
      const w = window as any;
      const source = document.querySelector<HTMLElement>('#source')!;
      const frame = document.createElement('iframe');
      document.body.append(frame);
      const foreign = frame.contentDocument!.body;
      let resolveListener!: (handle: { remove(): void }) => void;
      let removed = 0;
      let sends = 0;
      const batch = await w.engine.createWebProjectionBatch(
        {
          send: async () => {
            sends++;
            return {};
          },
          listen: () =>
            new Promise((resolve) => {
              resolveListener = resolve;
            }),
        },
        { wake() {}, blocked: () => false },
      );
      const candidate = (element: HTMLElement) => ({
        scope: w.engine.createWebProjectionScope(element, 'batch'),
        element,
        control: { id: 'a', x: 0, y: 0, width: 120, height: 40 },
      });
      let rejected = false;
      try {
        batch.consider(1, [candidate(source), candidate(foreign)]);
      } catch {
        rejected = true;
      }
      batch.consider(2, [candidate(source)]);
      let laterRejected = false;
      try {
        batch.consider(3, [candidate(foreign)]);
      } catch {
        laterRejected = true;
      }
      const destroyed = batch.destroy();
      resolveListener({
        remove() {
          removed++;
        },
      });
      await destroyed;
      batch.consider(4, [candidate(source)]);
      return { rejected, laterRejected, removed, sends };
    }),
  ).toEqual({ rejected: true, laterRejected: true, removed: 1, sends: 0 });
});

test('replacing a fallback scope invalidates the old image even with unchanged native geometry', async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const w = window as any;
    await w.manager.destroy();
    w.batch = await w.engine.createWebProjectionBatch(
      {
        send: async (request: any) => {
          if (request.action === 'prepare')
            return { token: 'same', parts: [{ ids: ['counter'], url: 'file:///image', ...w.source.control }] };
          return { shown: true };
        },
        listen: async () => ({ remove() {} }),
      },
      { wake() {}, blocked: () => false },
    );
    w.batch.consider(1, [{ ...w.source, scope: w.scope }]);
  });
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.evaluate(() => {
    const w = window as any;
    const other = document.querySelector<HTMLElement>('#other')!;
    other.style.cssText = 'width:120px;height:40px';
    w.batch.consider(1, [{ ...w.source, scope: w.engine.createWebProjectionScope(other, 'test') }]);
  });
  await expect(page.locator('#source')).not.toHaveAttribute('data-native-ui-snapshot');
  await expect(page.locator('#other')).toHaveAttribute('data-native-ui-snapshot', /.+/);
});

for (const detached of [false, true]) {
  test(`in-flight capture cannot adopt a replaced scope (old DOM detached: ${detached})`, async ({ page }) => {
    await boot(page);
    await page.evaluate(async () => {
      const w = window as any;
      w.captures = 0;
      w.released = [];
      const source = document.querySelector<HTMLElement>('#source')!;
      const old = document.createElement('div');
      old.id = 'old-fallback';
      old.style.cssText = 'width:120px;height:40px';
      document.body.append(old);
      const fallback = document.querySelector<HTMLElement>('#other')!;
      fallback.style.cssText = old.style.cssText;
      w.old = old;
      w.source = { element: source, control: { id: 'counter', x: 0, y: 0, width: 120, height: 40 } };
      w.batch = await w.engine.createWebProjectionBatch(
        {
          send: async (request: any) => {
            if (request.action === 'release') w.released.push(request.token);
            if (request.action !== 'prepare') return { shown: true };
            const serial = ++w.captures;
            const result = {
              token: String(serial),
              parts: [{ ids: ['counter'], url: 'file:///image', x: 0, y: 0, width: 120, height: 40 }],
            };
            if (serial === 1)
              return new Promise((resolve) => {
                w.finish = () => resolve(result);
              });
            return result;
          },
          listen: async () => ({ remove() {} }),
        },
        { wake() {}, blocked: () => false },
      );
      w.batch.consider(1, [{ ...w.source, scope: w.engine.createWebProjectionScope(old, 'test') }]);
    });
    await expect.poll(() => page.evaluate(() => (window as any).captures)).toBe(1);
    await page.evaluate((detached) => {
      const w = window as any;
      if (detached) w.old.remove();
      w.batch.consider(1, [{ ...w.source, scope: w.engine.createWebProjectionScope(document.querySelector('#other'), 'test') }]);
      w.finish();
    }, detached);
    await expect(page.locator('#other')).toHaveAttribute('data-native-ui-snapshot', /.+/);
    expect(
      await page.evaluate(() => {
        const w = window as any;
        return { old: w.old.hasAttribute('data-native-ui-snapshot'), captures: w.captures, released: w.released };
      }),
    ).toEqual({ old: false, captures: 2, released: ['1'] });
  });
}

test('unsupported fallback nodes are rejected before native ownership can change', async ({ page }) => {
  await boot(page);
  expect(
    await page.evaluate(() => Object.isFrozen((window as any).engine.createWebProjectionScope(document.querySelector('#source'), 'test'))),
  ).toBe(true);
  expect(
    await page.evaluate(() => {
      const w = window as any;
      return [
        document,
        ...['img', 'input', 'video', 'canvas', 'select', 'textarea', 'iframe'].map((tag) => document.createElement(tag)),
      ].map((element) => {
        try {
          w.engine.createWebProjectionScope(element, 'test');
          return false;
        } catch (error) {
          return error instanceof TypeError;
        }
      });
    }),
  ).toEqual([true, true, true, true, true, true, true, true]);
});

test('plugin events preserve web projection through updates and ignore other surfaces', async ({ page }) => {
  await prepare(page, { events: true });
  await page.evaluate(() => (window as any).eventListeners.transitionStarted({ id: 'other' }));
  await expect(page.locator('#source')).not.toHaveAttribute('data-native-ui-snapshot-visible');
  await page.evaluate(() => (window as any).eventListeners.transitionStarted({ id: 'counter' }));
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => {
    const w = window as any;
    for (let i = 0; i < 20; i++) w.eventListeners.setColors({ id: 'counter' });
  });
  await page.waitForTimeout(100);
  expect(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'prepare').length)).toBe(1);
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => (window as any).eventListeners.shown({ id: 'counter' }));
  // Notifications never bypass the native draw acknowledgement.
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => (window as any).manager.updated(undefined, ['counter'], 2));
  await expect(page.locator('#source')).not.toHaveAttribute('data-native-ui-snapshot-visible');
});

test('hidden notification invalidates delayed cover and updates cannot resurrect it', async ({ page }) => {
  await prepare(page, { events: true });
  await page.evaluate(() => {
    const w = window as any;
    w.holdCover = true;
    w.eventListeners.transitionStarted({ id: 'counter' });
  });
  expect(await page.evaluate(() => (window as any).coverReplies.length)).toBe(1);
  await page.evaluate(() => {
    const w = window as any;
    w.eventListeners.hidden({ id: 'counter' });
    w.coverReplies.shift()({ shown: true });
    w.eventListeners.setColors({ id: 'counter' });
  });
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.locator('#source')).not.toHaveAttribute('data-native-ui-snapshot-visible');
  expect(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'prepare').length)).toBe(1);
  await page.evaluate(() => (window as any).eventListeners.shown({ id: 'counter' }));
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.evaluate(async () => {
    const w = window as any;
    await w.manager.destroy();
    Object.values(w.eventListeners).forEach((callback: any) => callback({ id: 'counter' }));
  });
  await expect(page.locator('#source')).not.toHaveAttribute('data-native-ui-snapshot');
  expect(await page.evaluate(() => (window as any).removedEvents.sort())).toEqual(['hidden', 'setColors', 'shown', 'transitionStarted']);
});

test('renderer visibility excludes Engine hiding without changing authored visibility or projection ownership', async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => {
    const source = document.querySelector('#source') as HTMLElement;
    source.setAttribute('data-native-ui-session-fixture', 'native');
    const style = document.createElement('style');
    style.textContent = '[data-native-ui-session-fixture] { visibility:hidden!important }';
    document.head.append(style);
  });
  const read = () =>
    page.evaluate(() => {
      const source = document.querySelector('#source') as HTMLElement;
      const before = source.outerHTML;
      const visibility = (window as any).engine.getUnprojectedVisibility(source);
      return { visibility, unchanged: before === source.outerHTML, projected: getComputedStyle(source).visibility };
    });
  expect(await read()).toEqual({ visibility: 'visible', unchanged: true, projected: 'hidden' });
  await page.evaluate(() => (document.querySelector<HTMLElement>('#scroll')!.style.visibility = 'hidden'));
  expect(await read()).toEqual({ visibility: 'hidden', unchanged: true, projected: 'hidden' });
  await page.evaluate(() => (document.querySelector<HTMLElement>('#source')!.style.visibility = 'visible'));
  expect(await read()).toEqual({ visibility: 'visible', unchanged: true, projected: 'hidden' });
});

for (const delay of [undefined, 300]) {
  test(`capture delay ${delay ?? 'default 50'} debounces updates without blocking prepared handoff`, async ({ page }) => {
    await prepare(page, { captureDelayMs: delay });
    const now = new Date('2026-01-01T00:00:00Z');
    await page.clock.install({ time: now });
    await page.clock.pauseAt(now);
    const interval = delay ?? 50;
    const captures = () => page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'prepare').length);
    const update = () =>
      page.evaluate(() => {
        const w = window as any;
        w.manager.consider(++w.revision, [w.source]);
      });
    await update();
    await page.clock.runFor(interval - 1);
    expect(await captures()).toBe(1);
    await update();
    await page.clock.runFor(interval - 1);
    expect(await captures()).toBe(1);
    await page.clock.runFor(1);
    expect(await captures()).toBe(2);
    await update();
    await page.evaluate(() => (window as any).manager.begin());
    await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
    await page.clock.runFor(interval * 2);
    expect(await captures()).toBe(2);
  });
}

const destroyProjection = async (page: Page) => {
  await page.evaluate(() => (window as any).manager.destroy());
  await expect(page.locator('img')).toHaveCount(0);
};

test('inner multiple parts retain overlap order and remove every node', async ({ page }) => {
  await boot(page);
  await page.evaluate(async () => {
    const w = window as any,
      source = document.querySelector('#source')!,
      r = source.getBoundingClientRect();
    w.adoptions = 0;
    window.addEventListener('parts:sources-change', () => w.adoptions++);
    w.manager = await w.createProjection(source, 'parts', async (req: any) =>
      req.action === 'prepare'
        ? {
            token: `parts-${w.adoptions}`,
            parts: [
              { ids: ['a'], url: 'file:///red.png', reused: w.adoptions > 0, x: r.x, y: r.y, width: 120, height: 40 },
              { ids: ['b'], url: `file:///${w.adoptions}/ad.png`, x: r.x + 20, y: r.y, width: 120, height: 40 },
            ],
          }
        : { shown: true },
    );
    w.manager.consider(
      1,
      ['a', 'b'].map((id) => ({ element: source, control: { id, x: r.x, y: r.y, width: 120, height: 40 } })),
    );
  });
  await expect(page.locator('img[data-native-ui-projection-image]')).toHaveCount(2);
  await page.evaluate(() => {
    const w = window as any;
    w.front = document.querySelectorAll('img[data-native-ui-projection-image]')[1];
    w.manager.changed();
  });
  await expect.poll(() => page.evaluate(() => (window as any).adoptions)).toBe(2);
  await expect(page.locator('img[data-native-ui-projection-image]')).toHaveCount(2);
  expect(
    await page
      .locator('img[data-native-ui-projection-image]')
      .last()
      .evaluate((image) => image === (window as any).front),
  ).toBe(true);
  await page.evaluate(() => (window as any).manager.begin());
  await expect(page.locator('img[data-native-ui-projection-image]').last()).toHaveCSS('opacity', '1');
  expect(await page.locator('img[data-native-ui-projection-image]').last().getAttribute('src')).toContain('red');
  await page.evaluate(() => (window as any).manager.destroy());
  await expect(page.locator('img[data-native-ui-projection-image]')).toHaveCount(0);
});

test('overlapping images retain their order within and across hosts during a transfer', async ({ page }) => {
  await boot(page);
  await page.evaluate(async () => {
    const w = window as any;
    const first = document.querySelector('#source')!;
    const second = document.querySelector<HTMLElement>('#other')!;
    const { x, y, width, height } = first.getBoundingClientRect();
    second.style.cssText = `position:fixed;left:${x}px;top:${y}px;width:${width}px;height:${height}px`;
    const sources = [first, first, second].map((element, index) => ({
      scope: w.engine.createWebProjectionScope(element, 'layers'),
      element,
      control: { id: String(index), x: x + index * 10, y, width, height },
    }));
    w.manager = await w.engine.createWebProjectionBatch(
      {
        listen: async () => ({ remove() {} }),
        send: async (request: any) => {
          if (request.action === 'prepare')
            return {
              token: 'layers',
              parts: sources.map(({ control: { id, ...frame } }) => ({ ids: [id], url: `file:///${id}.png`, ...frame })),
            };
          if (request.action === 'painted') await new Promise((resolve) => (w.finishPaint = resolve));
          return { shown: true };
        },
      },
      { wake() {}, blocked: () => false, transient: true, imageSurface: document.body },
    );
    w.manager.consider(1, sources);
  });
  const images = 'img[data-native-ui-projection-image]';
  await expect(page.locator(images)).toHaveCount(3);
  await page.evaluate((selector) => {
    const w = window as any;
    w.order = Array.from(document.querySelectorAll(selector));
    w.manager.begin();
  }, images);
  await page.waitForFunction(() => !!(window as any).finishPaint);
  const order = () => page.locator(images).evaluateAll((nodes) => nodes.map((node) => (window as any).order.indexOf(node)));
  await expect(page.locator(`body > ${images}`)).toHaveCount(3);
  expect(await order()).toEqual([0, 1, 2]);
  await page.evaluate(() => (window as any).finishPaint());
  await expect(page.locator(`#source > ${images}`)).toHaveCount(2);
  expect(await order()).toEqual([0, 1, 2]);
  await destroyProjection(page);
});

for (const scenario of ['fractional-rtl', 'nested-scroll', 'parent-scale', 'host-scale', 'slot'])
  test(`inner coordinates ${scenario}`, async ({ page }) => {
    await boot(page);
    await page.evaluate(async (scenario) => {
      const w = window as any,
        target = document.querySelector('#source') as HTMLElement,
        parent = target.parentElement!;
      parent.style.position = 'relative';
      if (scenario === 'fractional-rtl') {
        parent.style.cssText += 'direction:rtl;border:0.5px solid;padding:7.25px;';
        target.style.cssText += 'width:120.5px;height:40.5px;margin-top:2.25px';
      }
      if (scenario === 'nested-scroll') {
        parent.scrollTop = 27;
        parent.style.border = '3px solid';
      }
      if (scenario === 'parent-scale') parent.style.transform = 'scale(.8)';
      if (scenario === 'host-scale') target.style.transform = 'scale(.8)';
      if (scenario === 'slot') {
        const host = document.createElement('section');
        host.attachShadow({ mode: 'open' }).innerHTML = '<div style="position:relative"><slot name="x"></slot></div>';
        parent.append(host);
        target.slot = 'x';
        host.append(target);
      }
      const rect = target.getBoundingClientRect();
      w.expected = { x: rect.x - 3.25, y: rect.y - 4.5, width: 125.5, height: 49.5 };
      w.manager = await w.createProjection(target, 'geometry', async (req: any) =>
        req.action === 'prepare' ? { token: 'geometry', parts: [{ ids: ['a'], url: 'file:///red.png', ...w.expected }] } : { shown: true },
      );
      w.manager.consider(1, [{ element: target, control: { id: 'a', ...rect.toJSON() } }]);
    }, scenario);
    await expect(page.locator('img[data-native-ui-projection-image]')).toHaveCount(1);
    await page.evaluate(() => (window as any).manager.begin());
    await expect(page.locator('img[data-native-ui-projection-image]')).toHaveCSS('opacity', '1');
    const result = await page.evaluate(() => ({
      expected: (window as any).expected,
      actual: document.querySelector('img[data-native-ui-projection-image]')!.getBoundingClientRect().toJSON(),
    }));
    for (const key of ['x', 'y', 'width', 'height']) expect(result.actual[key]).toBeCloseTo(result.expected[key], 1);
    if (scenario === 'parent-scale') {
      await page.evaluate(() => {
        document.querySelector<HTMLElement>('#source')!.parentElement!.style.transform = 'scale(.72)';
        (window as any).manager.moved();
      });
      const after = await page.locator('img[data-native-ui-projection-image]').boundingBox();
      expect(after!.width).toBeCloseTo(result.actual.width * 0.9, 1);
      expect(after!.height).toBeCloseTo(result.actual.height * 0.9, 1);
    }
  });

for (const transient of [false, true]) {
  test(`handoff retains prepared DOM through ${transient ? 'a moved native return' : 'repeated switches'}`, async ({ page }) => {
    await prepare(page, { captureDelayMs: 0, transient });
    await page.evaluate(() => {
      const w = window as any;
      w.treeChanges = 0;
      w.treeObserver = new MutationObserver((records) => (w.treeChanges += records.length));
      w.treeObserver.observe(document.documentElement, { childList: true, subtree: true });
    });
    for (let i = 0; i < (transient ? 1 : 5); i++) {
      await page.evaluate(() => (window as any).manager.begin());
      await expect(page.locator('img[data-native-ui-projection-image]')).toHaveCSS('opacity', '1');
      await page.evaluate((transient) => {
        const w = window as any;
        if (transient) document.querySelector<HTMLElement>('#source')!.style.transform = 'translateX(20px)';
        w.manager.end();
        w.manager.updated(undefined, ['counter'], 1000);
      }, transient);
      await expect(page.locator('img[data-native-ui-projection-image]')).toHaveCSS('opacity', '0');
    }
    if (transient)
      expect(
        await page.evaluate(() => {
          const part = (window as any).calls.find((c: any) => c.action === 'restore').parts[0];
          return Math.abs(part.x - document.querySelector('#source')!.getBoundingClientRect().x);
        }),
      ).toBeLessThan(0.01);
    expect(await page.evaluate(() => (window as any).treeChanges)).toBe(0);
    await page.evaluate(() => (window as any).treeObserver.disconnect());
    await destroyProjection(page);
  });
}

for (const rectNoise of [0, 0.00001525878906])
  test(`translated transient pixels survive immediate redrag with DOMRect noise ${rectNoise}`, async ({ page }) => {
    await prepare(page, { captureDelayMs: 50, transient: true });
    const result = await page.evaluate(async (rectNoise) => {
      const w = window as any;
      const imageNode = document.querySelector<HTMLImageElement>('img[data-native-ui-projection-image]')!;
      const measure = imageNode.getBoundingClientRect.bind(imageNode);
      imageNode.getBoundingClientRect = () => {
        const rect = measure();
        return DOMRect.fromRect({ x: rect.x, y: rect.y, width: rect.width, height: rect.height + rectNoise });
      };
      // Hold replacement captures throughout the test, independently of machine speed.
      w.interact({ active: true });
      const captures = w.calls.filter((c: any) => c.action === 'prepare').length;
      const source = document.querySelector<HTMLElement>('#source')!;
      const originalY = source.getBoundingClientRect().y;
      // Idle translation has no preceding restore, and an optional return copy can fail.
      source.style.transform = 'translateY(10px)';
      w.source.control.y = originalY + 10;
      w.manager.consider(++w.revision, [w.source]);
      w.failRestore = true;
      for (const y of [20, 0, 30]) {
        w.manager.begin();
        await Promise.resolve();
        source.style.transform = `translateY(${y}px)`;
        w.manager.end();
        w.manager.updated(undefined, ['counter'], ++w.revision);
        w.source.control.y = source.getBoundingClientRect().y;
        w.manager.consider(w.revision, [w.source]);
      }
      w.manager.begin();
      await Promise.resolve();
      const covers = w.calls.filter((c: any) => c.action === 'cover').length;
      const coverOffsets = w.calls.filter((c: any) => c.action === 'cover').map((c: any) => c.parts[0].y - originalY);
      const extraCaptures = w.calls.filter((c: any) => c.action === 'prepare').length - captures;
      const image = document.querySelector('img[data-native-ui-projection-image]')!;
      const offset = image.getBoundingClientRect().y - source.getBoundingClientRect().y;
      w.manager.end();
      w.manager.updated(undefined, ['counter'], ++w.revision);
      w.source.control.width++;
      w.manager.consider(w.revision, [w.source]);
      w.manager.begin();
      return { covers, coverOffsets, extraCaptures, offset, afterResize: w.calls.filter((c: any) => c.action === 'cover').length };
    }, rectNoise);
    expect(result).toEqual({ covers: 4, coverOffsets: [10, 20, 0, 30], extraCaptures: 0, offset: 0, afterResize: 4 });
    await destroyProjection(page);
  });

for (const webSurface of [false, true])
  test(`moving a source within a fixed transient scope invalidates its old image layout (webSurface: ${webSurface})`, async ({ page }) => {
    await prepare(page, { shared: true, webSurface, captureDelayMs: 50, transient: true });
    await page.evaluate(() => {
      const w = window as any;
      w.interact({ active: true });
      const source = document.querySelector<HTMLElement>('#source')!;
      source.style.transform = 'translateY(90px)';
      w.source.control.y = source.getBoundingClientRect().y;
      w.manager.consider(++w.revision, [w.source]);
      w.manager.begin();
    });
    expect(await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'cover'))).toEqual([]);
    await destroyProjection(page);
  });

for (const delayed of [false, true]) {
  test(`release acknowledgement (delayed: ${delayed}) preserves pixels and bounds buffers`, async ({ page }) => {
    await boot(page);
    await page.evaluate(async (delayed) => {
      const w = window as any,
        target = document.querySelector('#source')!,
        r = target.getBoundingClientRect();
      w.captures = w.adoptions = 0;
      w.releases = [];
      window.addEventListener('retained:sources-change', () => {
        if (target.hasAttribute('data-native-ui-snapshot')) w.adoptions++;
      });
      w.manager = await w.createProjection(
        target,
        'retained',
        async (req: any) => {
          if (req.action === 'prepare')
            return {
              token: `image-${++w.captures}`,
              parts: [
                {
                  ids: ['a'],
                  url: w.captures > 1 ? 'file:///ad.png' : 'file:///red.png',
                  x: r.x,
                  y: r.y,
                  width: 120,
                  height: 40,
                },
              ],
            };
          if (delayed && req.action === 'release') return new Promise((resolve) => w.releases.push(resolve));
          return { shown: true };
        },
        { opaqueUnderlay: true, retainPreparedUntilRelease: true },
      );
      w.sources = [{ element: target, control: { id: 'a', x: r.x, y: r.y, width: 120, height: 40 } }];
      w.manager.consider(1, w.sources);
    }, delayed);
    for (let i = 1; i <= 5; i++) {
      await expect.poll(() => page.evaluate(() => (window as any).adoptions)).toBe(i);
      if (!delayed) expect(await page.locator('img').count()).toBeLessThanOrEqual(2);
      if (i < 5)
        await page.evaluate((i) => {
          const w = window as any;
          w.manager.invalidate();
          w.manager.consider(i + 1, w.sources);
        }, i);
    }
    await expect(page.locator('img[data-native-ui-projection-image]')).toHaveAttribute('src', /blue/);
    await page.evaluate(() => {
      const w = window as any;
      w.releases.splice(0).forEach((r: any) => r({}));
    });
    await expect.poll(() => page.locator('img').count()).toBeLessThanOrEqual(2);
    await expect(page.locator('img[data-native-ui-projection-image]')).toHaveCSS('opacity', '1');
    expect(
      await page.evaluate(() => {
        const image = document.querySelector('img[data-native-ui-projection-image]') as HTMLImageElement;
        return decodeURIComponent(image.src).includes('blue') && image.complete && image.naturalWidth === 120;
      }),
    ).toBe(true);
    await destroyProjection(page);
  });
}

for (const previous of [false, true]) {
  test(`failed insertion preserves ${previous ? 'the completed image' : 'the live fallback'}`, async ({ page }) => {
    await boot(page);
    await page.evaluate(async (previous) => {
      const w = window as any;
      const target = document.querySelector('#source') as HTMLElement;
      const rect = target.getBoundingClientRect();
      w.calls = [];
      w.captures = 0;
      w.manager = await w.createProjection(target, 'insertion', async (request: any) => {
        w.calls.push(request);
        if (request.action === 'prepare') {
          const successful = previous && ++w.captures === 1;
          return {
            token: successful ? 'good' : 'failed',
            parts: [{ ids: ['one'], url: successful ? 'file:///red.png' : 'file:///ad.png', ...rect.toJSON() }],
          };
        }
        return { shown: true };
      });
      const parent = target;
      const insert = parent.insertBefore.bind(parent);
      parent.insertBefore = (node: Node, reference: Node | null) => {
        const result = insert(node, reference);
        if (node instanceof HTMLImageElement && decodeURIComponent(node.src).includes('blue')) throw new Error('Insertion rejected');
        return result;
      };
      w.manager.consider(1, [{ element: target, control: { id: 'one', ...rect.toJSON() } }]);
    }, previous);
    if (previous) {
      await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot', /.+/);
      await page.evaluate(() => (window as any).manager.changed());
    }
    await expect
      .poll(() =>
        page.evaluate(() => (window as any).calls.some((request: any) => request.action === 'release' && request.token === 'failed')),
      )
      .toBe(true);
    await page.evaluate(() => (window as any).manager.begin());
    if (previous) {
      await expect(page.locator('img[data-native-ui-projection-image]')).toHaveCSS('opacity', '1');
      expect(await page.evaluate(() => (window as any).manager.token)).toBe('good');
    } else {
      await expect(page.locator('#source')).not.toHaveAttribute('data-native-ui-snapshot');
      await expect(page.getByRole('button', { name: 'Web action' })).toBeVisible();
    }
    expect(
      await page.evaluate(() =>
        (window as any).calls.some(
          (request: any) => ['cover', 'painted', 'prepared'].includes(request.action) && request.token === 'failed',
        ),
      ),
    ).toBe(false);
    await destroyProjection(page);
  });
}

for (const shadow of [false, true]) {
  test(`inner projection preserves scroll clipping and fallback lifecycle (shadow: ${shadow})`, async ({ page }) => {
    await prepare(page);
    await page.evaluate((shadow) => {
      const target = (window as any).scope.element as HTMLElement;
      if (shadow) target.attachShadow({ mode: 'open' }).innerHTML = '<div style="overflow:hidden;padding:20px"><slot></slot></div>';
      (window as any).manager.begin();
    }, shadow);
    const image = page.locator('img[data-native-ui-projection-image]');
    await expect(image).toHaveCSS('opacity', '1');
    expect(await image.boundingBox()).toEqual(await page.locator('#source').boundingBox());
    const outside = { x: 10, y: 0, width: 100, height: 8 };
    const clipped = await page.screenshot({ clip: outside });
    await page.evaluate(() => {
      document.querySelector('#scroll')!.scrollTop = 120;
    });
    expect(await page.screenshot({ clip: outside })).toEqual(clipped);
    // No moved() call: the CSS containing block must carry the image while scrolling.
    expect(await image.boundingBox()).toEqual(await page.locator('#source').boundingBox());
    await page.evaluate(() => (window as any).manager.destroy());
    await expect(page.locator('img[data-native-ui-projection-node]')).toHaveCount(0);
    await page.evaluate(() => {
      document.querySelector('#scroll')!.scrollTop = 0;
    });
    await expect(page.getByRole('button', { name: 'Web action' })).toBeVisible();
  });
}

for (const location of ['host', 'light', 'shadow-host', 'shadow', 'nested-shadow'] as const) {
  test(`projection suppresses and restores explicit pseudo-elements in ${location}`, async ({ page }) => {
    await prepare(page);
    await page.evaluate((location) => {
      const w = window as any;
      const host = w.scope.element as HTMLElement;
      let root: Document | ShadowRoot = document;
      let target = host;
      if (location === 'shadow-host') root = host.attachShadow({ mode: 'open' });
      else if (location !== 'host') {
        if (location.includes('shadow')) root = host.attachShadow({ mode: 'open' });
        target = document.createElement('span');
        (root === document ? host : root).append(target);
        if (location === 'nested-shadow') {
          root = target.attachShadow({ mode: 'open' });
          target = document.createElement('span');
          root.append(target);
        }
      }
      target.id = 'decoration';
      const style = document.createElement('style');
      style.textContent =
        '#decoration::before, #decoration::after { content:"Decoration"; position:absolute; inset:0; background:lime; visibility:visible!important; transition:visibility 500ms linear; }';
      if (location === 'shadow-host') style.textContent = style.textContent.replaceAll('#decoration', ':host');
      (root === document ? document.head : root).append(style);
      w.decoration = target;
      w.decorations = () =>
        ['::before', '::after'].map((pseudo) => {
          const css = getComputedStyle(target, pseudo);
          return { content: css.content, visibility: css.visibility, background: css.backgroundColor };
        });
      w.original = w.decorations();
      w.manager.begin();
    }, location);
    await expect(page.locator('img[data-native-ui-projection-image]')).toHaveCSS('opacity', '1');
    expect(await page.evaluate(() => (window as any).decorations().map((s: any) => s.visibility))).toEqual(['hidden', 'hidden']);
    await page.evaluate(() => {
      const w = window as any;
      w.manager.end();
      w.manager.updated(undefined, ['counter'], 1000);
    });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await page.evaluate(() => (window as any).decorations())).toEqual(await page.evaluate(() => (window as any).original));
    await page.evaluate(() => (window as any).manager.destroy());
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await page.evaluate(() => (window as any).decorations())).toEqual(await page.evaluate(() => (window as any).original));
  });
}

test('hiding fallback content does not cancel its other CSS transitions', async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => {
    const button = document.querySelector('button')!;
    button.style.transition = 'opacity 10s linear';
    button.getAnimations();
    button.style.opacity = '0.5';
    (window as any).opacityTransition = button
      .getAnimations()
      .find((animation) => 'transitionProperty' in animation && animation.transitionProperty === 'opacity');
    (window as any).manager.begin();
  });
  await expect(page.locator('img[data-native-ui-projection-image]')).toHaveCSS('opacity', '1');
  expect(await page.evaluate(() => (window as any).opacityTransition?.playState)).toBe('running');
  await page.evaluate(() => (window as any).manager.destroy());
  expect(await page.evaluate(() => (window as any).opacityTransition?.playState)).toBe('running');
});

test('renderer visibility ignores projection hiding across an open shadow boundary', async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => {
    const source = document.querySelector<HTMLElement>('#source')!;
    source.attachShadow({ mode: 'open' }).innerHTML = '<span id="fallback">Fallback</span>';
    (window as any).manager.begin();
  });
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-content', '');
  const read = () =>
    page.evaluate(() => {
      const source = document.querySelector<HTMLElement>('#source')!;
      const child = source.shadowRoot!.querySelector<HTMLElement>('#fallback')!;
      return {
        host: (window as any).engine.getUnprojectedVisibility(source),
        child: (window as any).engine.getUnprojectedVisibility(child),
        projected: getComputedStyle(child).visibility,
        marker: source.hasAttribute('data-native-ui-snapshot-content'),
      };
    });
  expect(await read()).toEqual({ host: 'visible', child: 'visible', projected: 'hidden', marker: true });
  await page.evaluate(() => (document.querySelector<HTMLElement>('#scroll')!.style.visibility = 'hidden'));
  expect(await read()).toEqual({ host: 'hidden', child: 'hidden', projected: 'hidden', marker: true });
});

test('an expired native entry retires the delayed Web image', async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const w = window as any;
    await w.manager.destroy();
    w.manager = await w.createProjection(document.querySelector('#source'), 'expired', async (request: any) => {
      if (request.action === 'prepare')
        return { token: 'expired', parts: [{ ids: ['counter'], url: 'file:///image.png', ...w.source.control }] };
      if (request.action === 'cover') return { shown: true };
      if (request.action === 'painted') return new Promise((resolve) => (w.painted = resolve));
      return {};
    });
    w.manager.consider(1, [w.source]);
  });
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.evaluate(() => (window as any).manager.begin());
  await expect.poll(() => page.evaluate(() => !!(window as any).painted)).toBe(true);
  await page.evaluate(() => (window as any).painted({ shown: false }));
  await expect(page.locator('#source')).not.toHaveAttribute('data-native-ui-snapshot-visible', '');
  await expect(page.locator('#source > button')).toBeVisible();
});

test('pause covers a standalone renderer and local end cannot release it', async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => {
    const w = window as any;
    w.blocked = true;
    w.engine.pause();
  });
  await expect.poll(() => page.evaluate(() => (window as any).manager.token)).toBe('image');
  await page.evaluate(() => (window as any).manager.end());
  expect(await page.evaluate(() => (window as any).manager.token)).toBe('image');
  const state = () =>
    page.evaluate(() => {
      const manager = (window as any).manager;
      return { token: manager.token, owners: manager.owners.length, visible: manager.visibleOwners.length, restoring: manager.restoring };
    });
  await page.evaluate(() => (window as any).engine.resume());
  await expect.poll(state).toEqual({ token: 'image', owners: 1, visible: 1, restoring: false });
  await page.evaluate(() => {
    const w = window as any;
    w.blocked = false;
    w.manager.end();
  });
  await expect.poll(state).toEqual({ token: undefined, owners: 0, visible: 1, restoring: true });
  await page.evaluate(() => (window as any).manager.updated(undefined, ['counter'], 2));
  expect(await page.evaluate(() => (window as any).manager.visibleOwners.length)).toBe(0);
});

test('pause preserves renderer intent and re-covers a native shown notification', async ({ page }) => {
  await prepare(page, { events: true });
  await page.evaluate(() => {
    const w = window as any;
    w.manager.begin();
    w.engine.pause();
  });
  await page.evaluate(() => (window as any).engine.resume());
  expect(await page.evaluate(() => (window as any).manager.token)).toBe('image');
  await page.evaluate(() => {
    const w = window as any;
    w.engine.pause();
    w.calls.length = 0;
    w.eventListeners.shown({ id: 'counter' });
  });
  await expect.poll(() => page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'cover').length)).toBe(1);
  await page.evaluate(() => {
    const w = window as any;
    w.eventListeners.hidden({ id: 'counter' });
    w.engine.resume();
    w.engine.pause();
  });
  expect(await page.evaluate(() => (window as any).manager.owners.length)).toBe(0);
  expect(await page.evaluate(() => (window as any).manager.visibleOwners.length)).toBe(0);
});

for (const request of ['pause', 'begin', 'cancel'] as const)
  test(`a lazy renderer preserves image intent until preparation (${request})`, async ({ page }) => {
    await boot(page);
    await page.evaluate(async (request) => {
      const w = window as any;
      if (request === 'pause') w.engine.pause();
      const source = document.querySelector<HTMLElement>('#source')!;
      const { x, y, width, height } = source.getBoundingClientRect();
      w.calls = [];
      w.surface = await w.engine.createWebProjectionSurface(
        {
          listen: async () => ({ remove() {} }),
          send: async (request: any) => {
            w.calls.push(request);
            if (request.action === 'prepare')
              return { token: 'late', parts: [{ ids: ['counter'], url: 'file:///image.png', x, y, width, height }] };
            if (request.action === 'cover') return { shown: true };
            return {};
          },
        },
        { namespace: 'late', target: () => source, wake() {}, blocked: () => false },
      );
      if (request !== 'pause') w.surface.begin();
      if (request === 'cancel') w.surface.end();
      if (w.surface.owners.length) throw new Error('A request cannot acquire pixels before preparation');
      w.surface.consider(1, [{ element: source, control: { id: 'counter', x, y, width, height } }]);
    }, request);
    await expect.poll(() => page.evaluate(() => (window as any).surface.preparedOwners.length)).toBe(1);
    if (request === 'cancel') {
      expect(await page.evaluate(() => (window as any).surface.token)).toBeUndefined();
      expect(await page.evaluate(() => (window as any).calls.some((call: any) => call.action === 'cover'))).toBe(false);
    } else await expect.poll(() => page.evaluate(() => (window as any).surface.token)).toBe('late');
    await page.evaluate(async () => {
      const w = window as any;
      await w.surface.destroy();
      w.calls.length = 0;
      w.engine.resume();
      w.engine.pause();
    });
    expect(await page.evaluate(() => (window as any).calls)).toEqual([]);
  });

test('reconciliation can repeat begin while paused without a cover loop', async ({ page }) => {
  await prepare(page);
  const count = await page.evaluate(async () => {
    const w = window as any;
    w.engine.pause();
    w.manager.begin();
    w.onWake = () => {
      if (w.calls.filter((call: any) => call.action === 'cover').length < 10) w.manager.begin();
    };
    await new Promise((resolve) => setTimeout(resolve, 50));
    return w.calls.filter((call: any) => call.action === 'cover').length;
  });
  expect(count).toBe(1);
});

for (const localFirst of [true, false]) {
  test(`local requests and pauses both retire regardless of release order (local first: ${localFirst})`, async ({ page }) => {
    await prepare(page, { events: true });
    await page.evaluate(() => {
      const w = window as any;
      w.eventListeners.transitionStarted({ id: 'counter' });
      w.engine.pause();
    });
    await expect.poll(() => page.evaluate(() => (window as any).manager.visibleOwners.length)).toBe(1);
    await page.evaluate((localFirst) => {
      const w = window as any;
      if (localFirst) w.manager.end();
      else w.engine.resume();
    }, localFirst);
    expect(await page.evaluate(() => (window as any).manager.token)).toBe('image');
    await page.evaluate((localFirst) => {
      const w = window as any;
      if (localFirst) w.engine.resume();
      else w.manager.end();
    }, localFirst);
    await expect.poll(() => page.evaluate(() => (window as any).manager.restoring)).toBe(true);
    await page.evaluate(() => (window as any).manager.updated(undefined, ['counter'], 2));
    expect(await page.evaluate(() => (window as any).manager.visibleOwners.length)).toBe(0);
  });
}

const beginDelayedReturn = async (page: Page) => {
  await prepare(page);
  await page.evaluate(() => (window as any).manager.begin());
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => {
    const w = window as any;
    w.holdRelease = true;
    w.manager.end();
    // A permanently missing ID cannot acknowledge the normal return.
    w.manager.updated(undefined, [], 2);
  });
  await expect.poll(() => page.evaluate(() => !!(window as any).releaseReply)).toBe(true);
};

test('a contact-capable host stays armed while a Web gesture and virtual changes continue', async ({ page }) => {
  await boot(page);
  await page.evaluate(async () => {
    const w = window as any;
    const source = document.querySelector<HTMLElement>('#source')!;
    const rect = source.getBoundingClientRect();
    w.calls = [];
    w.manager = await w.engine.createWebProjection(
      w.engine.createWebProjectionScope(source, 'test'),
      {
        listen: async (listener: any) => {
          w.interact = listener;
          return { remove() {} };
        },
        send: async (request: any) => {
          w.calls.push(request);
          if (request.action === 'prepare') {
            w.pending?.resolve({});
            return new Promise((resolve) => {
              w.pending = { request, resolve };
            });
          }
          return { shown: true };
        },
      },
      { wake() {}, blocked: () => !!w.blocked, captureDelayMs: 500 },
    );
    w.interact({ active: false, capturePolicy: 'preinteraction', prepareDuringInteraction: true });
    w.manager.consider(1, [{ element: source, control: { id: 'action', ...rect.toJSON() } }]);
  });
  await expect.poll(() => page.evaluate(() => !!(window as any).pending)).toBe(true);
  const initial = await page.evaluate(() => (window as any).pending.request.captureID);
  await page.evaluate(() => {
    const w = window as any;
    w.interact({ active: true });
    document.querySelector('#scroll')!.lastElementChild!.textContent = 'Recycled during Web drag';
    w.manager.changed();
  });
  await expect.poll(() => page.evaluate(() => (window as any).pending.request.captureID)).not.toBe(initial);
  await page.evaluate(() => {
    const w = window as any;
    const pending = w.pending;
    w.interact({ active: false });
    w.interact({
      active: true,
      captureID: pending.request.captureID,
      captureOwner: pending.request.captureOwner,
      captureState: 'processing',
    });
    const rect = document.querySelector('#source')!.getBoundingClientRect();
    pending.resolve({ token: 'contact', parts: [{ ids: ['action'], url: 'file:///image.png', ...rect.toJSON() }] });
    w.blocked = true;
    w.manager.begin();
  });
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await expect(page.locator('img[data-native-ui-projection-image]')).toHaveCSS('opacity', '1');
  await destroyProjection(page);
});

test('virtual list recycling during momentum preserves contact capture for an overlay', async ({ page }) => {
  await boot(page);
  await page.evaluate(async () => {
    const w = window as any;
    const source = document.querySelector<HTMLElement>('#source')!;
    // A fixed action bar is independent of the list recycled underneath it.
    document.body.append(source);
    const rect = source.getBoundingClientRect();
    w.pending = undefined;
    w.manager = await w.engine.createWebProjection(
      w.engine.createWebProjectionScope(source, 'test'),
      {
        listen: async (listener: any) => {
          w.interact = listener;
          return { remove() {} };
        },
        send: async (request: any) => {
          if (request.action === 'prepare')
            return new Promise((resolve) => {
              w.pending = { request, resolve };
            });
          if (request.action === 'change' && !request.retainPending) {
            w.pending?.resolve({});
            w.pending = undefined;
          }
          return { shown: true };
        },
      },
      { wake() {}, blocked: () => false, captureDelayMs: 500 },
    );
    w.interact({ active: false, capturePolicy: 'preinteraction' });
    w.manager.consider(1, [{ element: source, control: { id: 'action', x: rect.x, y: rect.y, width: rect.width, height: rect.height } }]);
  });
  await expect.poll(() => page.evaluate(() => !!(window as any).pending)).toBe(true);
  await page.evaluate(async () => {
    const w = window as any;
    const list = document.querySelector('#scroll')!;
    list.dispatchEvent(new Event('scroll', { bubbles: true }));
    // CDK virtual scrolling updates both the wrapper transform and recycled rows.
    list.firstElementChild!.setAttribute('style', 'height:100px;transform:translateY(200px)');
    list.lastElementChild!.textContent = 'New visible wine rows';
    await Promise.resolve();
    const pending = w.pending;
    if (pending) {
      w.interact({
        active: true,
        captureID: pending.request.captureID,
        captureOwner: pending.request.captureOwner,
        captureState: 'waiting',
      });
      const rect = document.querySelector('#source')!.getBoundingClientRect();
      pending.resolve({
        token: 'contact',
        parts: [{ ids: ['action'], url: 'file:///image.png', x: rect.x, y: rect.y, width: rect.width, height: rect.height }],
      });
    } else w.interact({ active: true });
    w.manager.begin();
  });
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await expect(page.locator('img[data-native-ui-projection-image]')).toHaveCSS('opacity', '1');
  await destroyProjection(page);
});

test('repeated changes retire completed pixels once, but source invalidation still cancels pending acquisition', async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => {
    const w = window as any;
    w.interact({ active: false, capturePolicy: 'preinteraction' });
    w.calls = [];
    const scroll = document.querySelector('#scroll')!;
    scroll.dispatchEvent(new Event('scroll', { bubbles: true }));
    scroll.dispatchEvent(new Event('scroll', { bubbles: true }));
  });
  const changes = await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'change'));
  expect(changes).toEqual([expect.objectContaining({ retainPending: true })]);
  await page.evaluate(() => (window as any).manager.invalidate());
  expect(
    await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'change').at(-1).retainPending),
  ).toBeUndefined();
  await destroyProjection(page);
});

test('destroying a projection leaves background observation active for its peers', async ({ page }) => {
  await boot(page);
  const counts = await page.evaluate(async () => {
    const w = window as any;
    const changes = [0, 0];
    const managers = await Promise.all(
      ['source', 'other'].map((id, index) =>
        w.engine.createWebProjection(
          w.engine.createWebProjectionScope(document.getElementById(id), id),
          {
            listen: async (listener: (event: unknown) => void) => {
              listener({ active: false, capturePolicy: 'preinteraction' });
              return { remove() {} };
            },
            send: async (request: any) => {
              if (request.retainPending) changes[index]++;
              return {};
            },
          },
          { wake() {}, blocked: () => true },
        ),
      ),
    );
    await managers[0].destroy();
    document.body.classList.add('changed');
    await Promise.resolve();
    await managers[1].destroy();
    return changes;
  });
  expect(counts).toEqual([0, 1]);
});

test('form controls cannot mask background changes for preinteraction peers', async ({ page }) => {
  await boot(page);
  const counts = await page.evaluate(async () => {
    const w = window as any;
    const form = document.createElement('form');
    form.innerHTML = '<input name="closest"><input name="matches">';
    document.body.append(form);
    const changes = [0, 0];
    const managers = await Promise.all(
      ['source', 'other'].map((id, index) =>
        w.engine.createWebProjection(
          w.engine.createWebProjectionScope(document.getElementById(id), id),
          {
            listen: async (listener: (event: unknown) => void) => {
              listener({ active: false, capturePolicy: 'preinteraction' });
              return { remove() {} };
            },
            send: async (request: any) => {
              if (request.retainPending) changes[index]++;
              return {};
            },
          },
          { wake() {}, blocked: () => true },
        ),
      ),
    );
    form.classList.add('active');
    document.body.classList.add('changed');
    await Promise.resolve();
    await Promise.all(managers.map((m) => m.destroy()));
    return changes;
  });
  expect(counts).toEqual([1, 1]);
});

test('scrolling followed by modal handoff covers with a decoded PNG instead of Web fallback', async ({ page }) => {
  await prepare(page);
  await page.evaluate((png) => {
    const w = window as any;
    w.Capacitor.convertFileSrc = () => 'data:image/png;base64,' + png;
    w.interact({ active: false, capturePolicy: 'preinteraction' });
    const scroll = document.querySelector('#scroll')!;
    scroll.scrollTop = 30;
    scroll.dispatchEvent(new Event('scroll', { bubbles: true }));
  }, 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAEklEQVR4nGP4z8DwHx9mGBkKAMLXf4EvceABAAAAAElFTkSuQmCC');
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as any).calls.filter((call: any) => call.action === 'prepare' && call.captureDelayMs !== undefined).length,
      ),
    )
    .toBeGreaterThan(0);
  await expect
    .poll(() =>
      page.evaluate(
        () => document.querySelector<HTMLImageElement>('[data-native-ui-projection-node][src^="data:image/png"]')?.naturalWidth,
      ),
    )
    .toBe(8);
  await page.evaluate(() => {
    const w = window as any;
    const capture = w.calls.filter((call: any) => call.action === 'prepare').at(-1);
    w.interact({ active: true, captureID: capture.captureID, captureOwner: capture.captureOwner, captureState: 'processing' });
    w.manager.begin();
  });
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  const image = page.locator('img[data-native-ui-projection-image]');
  await expect(image).toHaveCSS('opacity', '1');
  expect(await image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(8);
  expect(
    await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'cover').map((call: any) => call.token)),
  ).toEqual(['image']);
  await destroyProjection(page);
});

test('a missing native return acknowledgement retains pixels until ordered release completes', async ({ page }) => {
  await beginDelayedReturn(page);
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => {
    const w = window as any;
    w.holdRelease = false;
    w.releaseReply({});
  });
  await expect(page.locator('#source')).not.toHaveAttribute('data-native-ui-snapshot-visible', '');
  expect(await page.evaluate(() => (window as any).manager.restoring)).toBe(false);
  await destroyProjection(page);
});

test('a normal acknowledgement and reopen during recovery cannot reuse the retiring token', async ({ page }) => {
  await beginDelayedReturn(page);
  await page.evaluate(() => {
    const w = window as any;
    w.manager.updated(undefined, ['counter'], 2);
    w.manager.begin();
  });
  expect(await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'cover').length)).toBe(1);
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => {
    const w = window as any;
    w.holdRelease = false;
    w.nextToken = 'new-image';
    w.releaseReply({});
  });
  await expect.poll(() => page.evaluate(() => (window as any).manager.token)).toBe('new-image');
  expect(await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'cover' && c.token === 'image').length)).toBe(1);
  await destroyProjection(page);
});

test('a rejected recovery release leaves restoring and exposes the Web source', async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => (window as any).manager.begin());
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => {
    const w = window as any;
    w.failRelease = true;
    w.manager.end();
  });
  await expect.poll(() => page.evaluate(() => (window as any).manager.restoring)).toBe(false);
  await expect(page.locator('#source')).not.toHaveAttribute('data-native-ui-snapshot-source', '');
  await expect(page.locator('#source')).not.toHaveAttribute('data-native-ui-snapshot-prepared', '');
  await destroyProjection(page);
});

for (const retire of ['invalidate', 'destroy', 'timeout'] as const) {
  test(`a delayed recovery response after ${retire} cannot remove a newer presentation`, async ({ page }) => {
    await beginDelayedReturn(page);
    await page.evaluate((retire) => {
      const w = window as any;
      w.oldReply = w.releaseReply;
      w.nextToken = 'new-image';
      if (retire !== 'timeout') w.holdRelease = false;
    }, retire);
    if (retire === 'timeout')
      await expect.poll(() => page.evaluate(() => (window as any).manager.restoring), { timeout: 7000 }).toBe(false);
    await page.evaluate(async (retire) => {
      const w = window as any;
      w.holdRelease = false;
      if (retire === 'destroy') {
        await w.manager.destroy();
        w.manager = await w.createProjection(document.querySelector('#source'), 'new-owner', async (request: any) => {
          if (request.action === 'prepare')
            return { token: 'new-image', parts: [{ ids: ['counter'], url: 'file:///new.png', ...w.source.control }] };
          return { shown: true };
        });
      } else if (retire === 'invalidate') w.manager.invalidate(true);
      w.manager.consider(2, [w.source]);
    }, retire);
    await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot', /.+/);
    await page.evaluate(() => (window as any).manager.begin());
    await expect.poll(() => page.evaluate(() => (window as any).manager.token)).toBe('new-image');
    await page.evaluate(async () => {
      const w = window as any;
      w.oldReply({});
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
    expect(await page.evaluate(() => (window as any).manager.token)).toBe('new-image');
    await destroyProjection(page);
  });
}

test('moving DOM handoff ignores an old native acknowledgement after immediate reversal', async ({ page }) => {
  await prepare(page, { captureDelayMs: 50, transient: true, webSurface: true });
  await page.evaluate(() => {
    const w = window as any;
    w.interact({ active: true });
    w.manager.begin();
  });
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => {
    const w = window as any;
    w.manager.end();
    w.manager.begin();
  });
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => (window as any).manager.updated(undefined, ['counter'], 2));
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  expect(await page.evaluate(() => (window as any).manager.restoring)).toBe(false);
  await destroyProjection(page);
});

test('an acknowledgement from an earlier return cannot complete a later return', async ({ page }) => {
  await prepare(page, { captureDelayMs: 50, transient: true, webSurface: true });
  await page.evaluate(() => {
    const w = window as any;
    w.interact({ active: true });
    w.manager.begin();
  });
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => {
    const w = window as any;
    w.manager.end();
    w.revision = 3;
    w.manager.begin();
  });
  await expect.poll(() => page.evaluate(() => (window as any).manager.restoring)).toBe(false);
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => {
    const w = window as any;
    w.manager.end();
    w.manager.updated(undefined, ['counter'], 2);
  });
  expect(await page.evaluate(() => (window as any).manager.restoring)).toBe(true);
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => (window as any).manager.updated(undefined, ['counter'], 4));
  expect(await page.evaluate(() => (window as any).manager.restoring)).toBe(false);
  await expect(page.locator('#source')).not.toHaveAttribute('data-native-ui-snapshot-visible', '');
  await destroyProjection(page);
});

test('a resized active image survives immediate reversal after its reusable cache is invalidated', async ({ page }) => {
  await prepare(page, { captureDelayMs: 50, transient: true, webSurface: true });
  await page.evaluate(() => {
    const w = window as any;
    w.interact({ active: true });
    w.manager.begin();
  });
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await expect.poll(() => page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'cover').length)).toBe(1);
  await page.evaluate(() => {
    const w = window as any;
    document.getElementById('source')!.style.transform = 'scale(2)';
    w.activeImage = document.querySelector('[data-native-ui-projection-image]');
    w.manager.end();
    w.manager.begin();
  });
  await expect.poll(() => page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'cover').length)).toBe(2);
  expect(await page.evaluate(() => (window as any).manager.owners.length)).toBe(1);
  expect(await page.evaluate(() => (window as any).manager.restoring)).toBe(false);
  expect(await page.evaluate(() => document.querySelector('[data-native-ui-projection-image]') === (window as any).activeImage)).toBe(true);
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await page.evaluate(() => {
    const w = window as any;
    w.manager.end();
  });
  await page.evaluate(() => (window as any).manager.updated(undefined, ['counter'], 3));
  expect(await page.evaluate(() => (window as any).manager.owners.length)).toBe(0);
  await expect(page.locator('#source')).not.toHaveAttribute('data-native-ui-snapshot-visible', '');
  await expect.poll(() => page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'release').length)).toBe(1);
  await destroyProjection(page);
});

test('an invalid source ends both its visible image and pixel lease on immediate reversal', async ({ page }) => {
  await prepare(page, { captureDelayMs: 50, transient: true, webSurface: true });
  await page.evaluate(() => {
    const w = window as any;
    w.interact({ active: true });
    w.manager.begin();
  });
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  await expect.poll(() => page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'cover').length)).toBe(1);
  const result = await page.evaluate(() => {
    const w = window as any;
    const source = document.getElementById('source')!;
    const image = document.querySelector('[data-native-ui-projection-image]')!;
    w.manager.end();
    source.remove();
    w.manager.begin();
    return {
      owners: w.manager.owners.length,
      restoring: w.manager.restoring,
      visible: source.hasAttribute('data-native-ui-snapshot-visible'),
      opacity: (image as HTMLElement).style.opacity,
      covers: w.calls.filter((call: any) => call.action === 'cover').length,
      releases: w.calls.filter((call: any) => call.action === 'release').length,
    };
  });
  expect(result).toEqual({ owners: 0, restoring: false, visible: false, opacity: '0', covers: 1, releases: 1 });
  await destroyProjection(page);
});

for (const change of ['translation', 'subpixel-noise'] as const) {
  test(`a completed moving-surface return retains its cache through ${change} during the same gesture`, async ({ page }) => {
    await prepare(page, { captureDelayMs: 50, transient: true, webSurface: true });
    await page.evaluate(() => {
      const w = window as any;
      w.interact({ active: true });
      w.cachedImage = document.querySelector('[data-native-ui-projection-image]');
      w.manager.begin();
    });
    await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
    await page.evaluate(() => {
      const w = window as any;
      w.manager.end();
    });
    await page.evaluate((change) => {
      const w = window as any;
      w.manager.updated(undefined, ['counter'], 3);
      w.source.control = {
        ...w.source.control,
        ...(change === 'translation' ? { y: w.source.control.y + 2.3431243896484375 } : { height: 40.00000762939453 }),
      };
      w.manager.consider(4, [w.source]);
      w.manager.begin();
    }, change);
    await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
    expect(await page.evaluate(() => (window as any).manager.owners.length)).toBe(1);
    expect(await page.evaluate(() => document.querySelector('[data-native-ui-projection-image]') === (window as any).cachedImage)).toBe(
      true,
    );
    expect(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'prepare').length)).toBe(1);
    expect(await page.evaluate(() => (window as any).calls.some((call: any) => call.action === 'release'))).toBe(false);
    // A real raster size change still invalidates the idle cache.
    await page.evaluate(() => {
      const w = window as any;
      w.manager.end();
    });
    await page.evaluate(() => {
      const w = window as any;
      w.manager.updated(undefined, ['counter'], 6);
      w.source.control.width += 8;
      w.manager.consider(7, [w.source]);
      w.manager.begin();
    });
    expect(await page.evaluate(() => (window as any).manager.owners.length)).toBe(0);
    await expect(page.locator('#source')).not.toHaveAttribute('data-native-ui-snapshot-visible', '');
    await destroyProjection(page);
  });
}

for (const height of [40, 0]) {
  test(`capture padding stays relative to the moving target (target height: ${height})`, async ({ page }) => {
    await prepare(page);
    await page.evaluate(async (height) => {
      const w = window as any;
      await w.manager.destroy();
      const source = document.querySelector<HTMLElement>('#source')!;
      source.style.height = `${height}px`;
      w.manager = await w.createProjection(
        source,
        'padding',
        async (request: any) => {
          if (request.action === 'prepare')
            return {
              token: 'padding',
              parts: [
                {
                  ids: ['counter'],
                  url: 'file:///image.png',
                  x: 330,
                  y: 345,
                  width: 72,
                  height: 72,
                  anchorBounds: { x: 12, y: 12, width: 48, height: 48 },
                },
              ],
            };
          return { shown: true };
        },
        { transient: true, imageSurface: document.body },
      );
      w.manager.consider(2, [w.source]);
    }, height);
    await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot', /.+/);
    const offset = await page.evaluate(() => {
      const source = document.querySelector('#source')!;
      const image = source.querySelector('img')!;
      return {
        x: image.getBoundingClientRect().x - source.getBoundingClientRect().x,
        y: image.getBoundingClientRect().y - source.getBoundingClientRect().y,
      };
    });
    expect(offset).toEqual({ x: -12, y: -12 });
    await destroyProjection(page);
  });
}

test('layout placement freezes both return copies before the Native acknowledgement', async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const w = window as any;
    await w.manager.destroy();
    w.requests = [];
    const source = document.querySelector<HTMLElement>('#source')!;
    w.manager = await w.createProjection(
      source,
      'layout',
      async (request: any) => {
        w.requests.push(request);
        if (request.action === 'prepare')
          return {
            token: 'layout',
            parts: [
              {
                ids: ['counter'],
                url: 'file:///image.png',
                x: 330,
                y: 345,
                width: 72,
                height: 72,
                anchorBounds: { x: 12, y: 12, width: 48, height: 48 },
              },
            ],
          };
        return { shown: true };
      },
      {
        transient: true,
        imageSurface: document.body,
        layoutFrame: (_target: HTMLElement, part: any, parts: any[]) => ({
          x: 50,
          y: 174 + part.y - parts[0].y,
          width: 48,
          height: 48,
        }),
      },
    );
    w.manager.consider(2, [w.source]);
  });
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot', /.+/);
  await page.evaluate(() => (window as any).manager.begin());
  await expect(page.locator('#source')).toHaveAttribute('data-native-ui-snapshot-visible', '');
  const transfer = await page.evaluate(() => {
    const w = window as any;
    w.manager.end();
    document.querySelector<HTMLElement>('#source')!.style.transform = 'translateY(-100px)';
    const rect = document.querySelector('img[data-native-ui-projection-image]')!.getBoundingClientRect();
    const part = w.requests.find((request: any) => request.action === 'restore').parts[0];
    return {
      image: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      native: { x: part.x, y: part.y, width: part.width, height: part.height },
    };
  });
  expect(transfer.image).toEqual({ x: 38, y: 162, width: 72, height: 72 });
  expect(transfer.native).toEqual(transfer.image);
  await page.evaluate(() => (window as any).manager.updated(undefined, ['counter'], 3));
  await expect(page.locator('#source')).not.toHaveAttribute('data-native-ui-snapshot-visible');
  await destroyProjection(page);
});

for (const reused of [false, true])
  test(`same URL reuses a decoded image only with Native reuse acknowledgement (${reused})`, async ({ page }) => {
    await boot(page);
    await page.evaluate(async (reused) => {
      const w = window as any;
      const target = document.querySelector('#source') as HTMLElement;
      const rect = target.getBoundingClientRect();
      w.calls = [];
      w.captures = 0;
      w.adoptions = 0;
      window.addEventListener('reuse-png:sources-change', () => w.adoptions++);
      w.decodes = 0;
      w.url = 'file:///red.png';
      const decode = HTMLImageElement.prototype.decode;
      HTMLImageElement.prototype.decode = function () {
        w.decodes++;
        return decode.call(this);
      };
      w.manager = await w.createProjection(target, 'reuse-png', async (request: any) => {
        w.calls.push(request);
        if (request.action === 'prepare')
          return {
            token: `token-${++w.captures}`,
            reused,
            parts: [{ ids: ['one'], url: w.url, ...rect.toJSON() }],
          };
        return { shown: true };
      });
      w.manager.consider(1, [{ element: target, control: { id: 'one', ...rect.toJSON() } }]);
    }, reused);
    await expect.poll(() => page.evaluate(() => (window as any).adoptions)).toBe(1);
    await page.evaluate(() => {
      const w = window as any;
      w.firstImage = document.querySelector('img[data-native-ui-projection-image]');
      w.manager.changed();
    });
    await expect.poll(() => page.evaluate(() => (window as any).adoptions)).toBe(2);
    expect(
      await page.evaluate(() => {
        const w = window as any;
        return {
          decodes: w.decodes,
          same: w.firstImage === document.querySelector('img[data-native-ui-projection-image]'),
          retained: w.firstImage.hasAttribute('src'),
          released: w.calls.some((r: any) => r.action === 'release' && r.token === 'token-1'),
        };
      }),
    ).toEqual({ decodes: reused ? 1 : 2, same: reused, retained: reused, released: true });
    await page.evaluate(() => {
      const w = window as any;
      w.url = 'file:///ad.png';
      w.manager.changed();
    });
    await expect.poll(() => page.evaluate(() => (window as any).adoptions)).toBe(3);
    expect(await page.evaluate(() => (window as any).decodes)).toBe(reused ? 2 : 3);
    await expect(page.locator('img[data-native-ui-projection-image]')).toHaveAttribute('src', /blue/);
    await destroyProjection(page);
  });

test('a prepared snapshot reads its visible area only while shown', async ({ page }) => {
  await prepare(page);
  const idleReads = await page.evaluate(async () => {
    const w = window as any;
    w.reads = 0;
    w.engine.bindSnapshotVisibleArea(w.scope.element, () => {
      w.reads++;
      return { x: 0, y: 0, width: 0, height: 0 };
    });
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const idleReads = w.reads;
    w.manager.begin();
    return idleReads;
  });
  expect(idleReads).toBe(0);
  const image = page.locator('img[data-native-ui-projection-image]');
  await expect(image).toHaveCSS('opacity', '1');
  await expect(image).toHaveCSS('clip-path', 'inset(100%)');
  await page.evaluate(() => {
    const w = window as any;
    w.manager.end();
    w.manager.updated(undefined, ['counter'], 2);
  });
  await expect(image).toHaveCSS('opacity', '0');
  const idleReadDelta = await page.evaluate(async () => {
    const w = window as any;
    const before = w.reads;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return w.reads - before;
  });
  expect(idleReadDelta).toBe(0);
  await destroyProjection(page);
});

test('an opaque underlay follows scrolling, scale and visible area rebinding', async ({ page }) => {
  await prepare(page, { opaqueUnderlay: true });
  await page.evaluate(() => {
    const host = (window as any).scope.element as HTMLElement;
    host.style.transformOrigin = 'top left';
    host.style.transform = 'scale(.5)';
  });
  const image = page.locator('img[data-native-ui-projection-image]');
  await expect(image).toHaveCSS('opacity', '1');
  const box = (await image.boundingBox())!;
  const left = { x: Math.ceil(box.x + 2), y: Math.ceil(box.y + 2), width: 2, height: 2 };
  const red = await page.screenshot({ clip: left });
  await page.evaluate(() => {
    const w = window as any;
    const img = document.querySelector('img[data-native-ui-projection-image]')!;
    const box = img.getBoundingClientRect();
    w.area = { x: box.x + box.width / 2, y: box.y, width: box.width, height: box.height };
    w.releaseClip = w.engine.bindSnapshotVisibleArea(w.scope.element, () => w.area);
  });
  await expect(image).toHaveCSS('clip-path', 'inset(0% 0% 0% 50%)');
  expect(await page.screenshot({ clip: left })).not.toEqual(red);
  await expect(page.locator('#source')).toHaveCSS('clip-path', 'none');
  await page.evaluate(() => {
    document.querySelector('#scroll')!.scrollTop += 6;
  });
  await expect.poll(() => image.evaluate((img) => parseFloat(getComputedStyle(img).clipPath.slice(6)))).toBeGreaterThan(0);
  await page.evaluate(() => {
    const w = window as any;
    w.releaseNext = w.engine.bindSnapshotVisibleArea(w.scope.element, () => ({ x: 0, y: 0, width: 0, height: 0 }));
    w.releaseClip();
  });
  await expect(image).toHaveCSS('clip-path', 'inset(100%)');
  await page.evaluate(() => (window as any).releaseNext());
  await expect(image).toHaveCSS('clip-path', 'none');
  await page.evaluate(() => {
    const w = window as any;
    w.reads = 0;
    w.release = w.engine.bindSnapshotVisibleArea(w.scope.element, () => {
      ++w.reads;
      return undefined;
    });
  });
  await destroyProjection(page);
  const counts = await page.evaluate(async () => {
    const w = window as any;
    const atDestroy = w.reads;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    w.release();
    return [atDestroy, w.reads];
  });
  expect(counts[0]).toBeGreaterThan(0);
  expect(counts[1]).toBe(counts[0]);
});

test('a failing visible area callback hides the image and leaves the binding disposable', async ({ page }) => {
  await prepare(page, { opaqueUnderlay: true });
  await page.evaluate(() => {
    const w = window as any;
    w.releaseArea = w.engine.bindSnapshotVisibleArea(w.scope.element, () => {
      if (!w.areaReady) throw new Error('Header has not mounted');
    });
  });
  const image = page.locator('img[data-native-ui-projection-image]');
  await expect(image).toHaveCSS('clip-path', 'inset(100%)');
  await page.evaluate(() => ((window as any).areaReady = true));
  await expect(image).toHaveCSS('clip-path', 'none');
  await page.evaluate(() => (window as any).releaseArea());
  await destroyProjection(page);
});
