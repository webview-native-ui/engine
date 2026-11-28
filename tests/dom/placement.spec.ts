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
    const { measureProjectionFrame, observeProjectionStyles } = (window as unknown as { placement: typeof placement }).placement;
    const shell = document.querySelector<HTMLElement>('#shell')!;
    const ad = document.querySelector<HTMLElement>('#ad')!;
    const root = shell.attachShadow({ mode: 'open' });
    root.innerHTML = '<div style="overflow:hidden; border:4px solid"><slot></slot></div>';
    const scroller = root.firstElementChild as HTMLElement;
    const initial = measureProjectionFrame(ad);
    const owned = measureProjectionFrame(ad, { scrollOwner: scroller });
    const area = measureProjectionFrame(ad, { visibleArea: { x: 3, y: 3, width: 10, height: 10 } });
    let changes = 0;
    const observer = observeProjectionStyles([ad], () => changes++);
    ad.setAttribute('data-native-ui-snapshot-source', '');
    await Promise.resolve();
    const internalChanges = changes;
    shell.setAttribute('data-closed', '');
    await Promise.resolve();
    const hidden = measureProjectionFrame(ad).visible;
    shell.removeAttribute('data-closed');
    await Promise.resolve();
    observer.disconnect();
    shell.style.opacity = '0';
    const transparent = measureProjectionFrame(ad, { scrollOwner: scroller }).visible;
    shell.style.removeProperty('opacity');
    return { initial, owned, area: area.clip, internalChanges, changes, hidden, transparent, restored: measureProjectionFrame(ad).visible };
  });
  const frame = { x: 2, y: 2, width: 200, height: 20 };
  expect(result).toEqual({
    initial: { frame, clip: { ...frame, width: 46 }, visible: true },
    owned: { frame, clip: frame, visible: true },
    area: { x: 3, y: 3, width: 10, height: 10 },
    internalChanges: 0,
    changes: 2,
    hidden: false,
    transparent: false,
    restored: true,
  });
});
