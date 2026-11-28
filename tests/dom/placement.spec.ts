import { expect, test } from '@playwright/test';
import { buildSync } from 'esbuild';
import type * as placement from '../../src/dom/placement';

test('scaled overflow, native scrolling and visibility follow a slotted host', async ({ page }) => {
  await page.setContent(`
    <style>
      body { margin: 0 }
      #shell { display: block; width: 100px; transform: scale(.5); transform-origin: top left }
      #ad { display: block; width: 400px; height: 40px }
      #shell[data-closed] #ad { visibility: hidden }
    </style>
    <div id="shell"><div id="ad"></div></div>`);
  await page.addScriptTag({
    content: buildSync({ entryPoints: ['src/dom/placement.ts'], bundle: true, format: 'iife', globalName: 'placement', write: false })
      .outputFiles[0].text,
  });
  const result = await page.evaluate(async () => {
    const { measureProjectionFrame, observeProjectionLayout } = (window as unknown as { placement: typeof placement }).placement;
    const shell = document.querySelector<HTMLElement>('#shell')!;
    const ad = document.querySelector<HTMLElement>('#ad')!;
    const root = shell.attachShadow({ mode: 'open' });
    root.innerHTML = '<div style="overflow:hidden; border:4px solid"><slot></slot></div>';
    const scroller = root.firstElementChild as HTMLElement;
    const initial = measureProjectionFrame(ad);
    const owned = measureProjectionFrame(ad, { scrollOwner: scroller });
    const area = measureProjectionFrame(ad, { visibleArea: { x: 3, y: 3, width: 10, height: 10 } });
    let changes = 0;
    let scrolls = 0;
    const stop = observeProjectionLayout(window, [ad], (event) => {
      if (event?.target === scroller) scrolls++;
      else changes++;
    });
    scroller.dispatchEvent(new Event('scroll'));
    ad.setAttribute('data-native-ui-snapshot-source', '');
    await Promise.resolve();
    const internalChanges = changes;
    shell.setAttribute('data-closed', '');
    await Promise.resolve();
    const hidden = measureProjectionFrame(ad).visible;
    shell.removeAttribute('data-closed');
    await Promise.resolve();
    stop();
    scroller.dispatchEvent(new Event('scroll'));
    shell.style.opacity = '0';
    const transparent = measureProjectionFrame(ad, { scrollOwner: scroller }).visible;
    shell.style.removeProperty('opacity');
    return {
      initial,
      owned,
      area: area.clip,
      scrolls,
      internalChanges,
      changes,
      hidden,
      transparent,
      restored: measureProjectionFrame(ad).visible,
    };
  });
  const frame = { x: 2, y: 2, width: 200, height: 20 };
  expect(result).toEqual({
    initial: { frame, clip: { ...frame, width: 46 }, visible: true },
    owned: { frame, clip: frame, visible: true },
    area: { x: 3, y: 3, width: 10, height: 10 },
    scrolls: 1,
    internalChanges: 0,
    changes: 2,
    hidden: false,
    transparent: false,
    restored: true,
  });
});

test('pinch zoom remeasures an unchanged host and teardown releases viewport listeners', async ({ page, context }) => {
  await page.setViewportSize({ width: 800, height: 600 });
  await page.setContent(
    '<meta name="viewport" content="width=device-width"><style>* { margin: 0 }</style><div style="width:800px;height:600px"></div>',
  );
  await page.addScriptTag({
    content: buildSync({ entryPoints: ['src/dom/placement.ts'], bundle: true, format: 'iife', globalName: 'placement', write: false })
      .outputFiles[0].text,
  });
  await page.evaluate(() => {
    const { measureProjectionFrame, observeProjectionLayout } = (window as unknown as { placement: typeof placement }).placement;
    const host = document.querySelector('div')!;
    const stop = observeProjectionLayout(window, [host], () => {
      host.textContent = String(measureProjectionFrame(host).clip.width);
    });
    host.addEventListener('stop', stop, { once: true });
  });
  const session = await context.newCDPSession(page);
  await session.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 });
  await expect(page.locator('div')).toHaveText('400');
  const widths = await page.evaluate(() => {
    const host = document.querySelector('div')!;
    host.textContent = '';
    window.visualViewport!.dispatchEvent(new Event('scroll'));
    const pan = host.textContent;
    host.dispatchEvent(new Event('stop'));
    host.textContent = '';
    window.visualViewport!.dispatchEvent(new Event('scroll'));
    window.visualViewport!.dispatchEvent(new Event('resize'));
    window.dispatchEvent(new Event('resize'));
    return [pan, host.textContent];
  });
  expect(widths).toEqual(['400', '']);
});

test('viewport overflow stays fixed during document scroll and an independently scrolling body still clips', async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 500 });
  await page.setContent(`<!doctype html><style>
    html, body { height: 100%; margin: 0 }
    #slot { width: 100px; height: 80px }
    .spacer { height: 1000px }
  </style><div class="spacer"></div><div id="slot"></div><div class="spacer"></div>`);
  await page.addScriptTag({
    content: buildSync({ entryPoints: ['src/dom/placement.ts'], bundle: true, format: 'iife', globalName: 'placement', write: false })
      .outputFiles[0].text,
  });
  const results = await page.evaluate(() => {
    const { measureProjectionFrame } = (window as unknown as { placement: typeof placement }).placement;
    const host = document.getElementById('slot')!;
    const root = document.documentElement;
    const body = document.body;
    root.style.overflowY = 'auto';
    window.scrollTo(0, 800);
    const htmlOverflow = measureProjectionFrame(host);
    root.style.overflowY = 'visible';
    body.style.overflowY = 'auto';
    window.scrollTo(0, 800);
    const bodyOverflow = measureProjectionFrame(host);
    window.scrollTo(0, 0);
    root.style.overflowY = 'auto';
    body.style.height = '240px';
    body.scrollTop = 800;
    return [htmlOverflow, bodyOverflow, measureProjectionFrame(host)];
  });
  const frame = { x: 0, y: 200, width: 100, height: 80 };
  expect(results).toEqual([
    { frame, clip: frame, visible: true },
    { frame, clip: frame, visible: true },
    { frame, clip: { ...frame, height: 40 }, visible: true },
  ]);
});
