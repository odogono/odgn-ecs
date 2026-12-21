/// <reference lib="dom" />
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, expect, onTestFinished, test } from 'bun:test';
import { chromium, type Browser } from 'playwright';

import { bundle } from '../scripts/bundle';

const OUT = mkdtempSync(join(tmpdir(), 'arcade-e2e-'));

let server: ReturnType<typeof Bun.serve>;
let browser: Browser;

beforeAll(async () => {
  await bundle(OUT, true);
  server = Bun.serve({
    fetch: req => {
      const path = new URL(req.url).pathname;
      const file = Bun.file(join(OUT, path === '/' ? 'index.html' : path));
      return new Response(file);
    },
    port: 0
  });
  browser = await chromium.launch({ args: ['--use-angle=swiftshader'] });
}, 120_000);

afterAll(async () => {
  await browser?.close();
  server?.stop(true);
}, 30_000);

// A missed assertion must not leave a live Worker and WebGL renderer
// competing with the next test for CPU on the software-rendered CI runner.
const openPage = async (options?: Parameters<Browser['newPage']>[0]) => {
  const page = await browser.newPage(options);
  onTestFinished(() => page.close());
  return page;
};

test('the playable Worker includes private memory and no SQLite code or assets', async () => {
  const { sources }: { sources: string[] } = await Bun.file(
    join(OUT, 'worker.js.map')
  ).json();
  expect(sources.some(path => path.endsWith('/store/memory/index.ts'))).toBe(
    true
  );
  expect(
    sources.filter(path => /\/(ecs-sqlite|sqlite-wasm)\//.test(path))
  ).toEqual([]);

  for (const asset of ['sqlite3.wasm', 'sqlite3-opfs-async-proxy.js']) {
    expect(await Bun.file(join(OUT, asset)).exists()).toBe(false);
  }
});

test('the ship breaches the shields and destroys the castle in the Worker', async () => {
  const page = await openPage({
    viewport: { height: 720, width: 1280 }
  });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') {
      errors.push(message.text());
    }
  });

  await page.goto(server.url.href);
  expect(
    await page.getByRole('heading', { name: 'Afterglow' }).isVisible()
  ).toBe(true);
  await page.keyboard.press('d');
  await page.locator('#demo-label').waitFor();
  await page.waitForFunction(
    () => Number(document.querySelector('#score')!.textContent) > 0
  );
  await page.waitForFunction(
    () =>
      document.querySelector('#power')!.textContent!.includes('Twin shot') &&
      document.querySelector('#combo')!.textContent!.startsWith('×')
  );
  await page.keyboard.press('Space');
  await page.locator('body[data-mode="play"]').waitFor();
  await page.waitForFunction(() => {
    const plates = Number(document.querySelector('#shields')!.textContent);
    return plates > 0 && plates < 42;
  });
  await page.waitForFunction(
    () => document.querySelector('#shields')!.textContent === '42'
  );
  expect(await page.textContent('#castle-name')).toBe('Citadel');
  const sound = page.locator('#sound');
  expect(await sound.textContent()).toBe('M mute');
  await sound.click();
  expect(await sound.textContent()).toBe('M unmute');
  await page.keyboard.press('m');
  expect(await sound.textContent()).toBe('M mute');
  expect(await page.textContent('#score')).toBe('00000');
  expect(await page.textContent('#combo')).toBe('');
  expect(await page.locator('#power').isVisible()).toBe(false);
  expect(await page.getAttribute('#lives', 'aria-label')).toBe('3 lives');
  // The fly-in heads up the left side. Let the first mine hit so the
  // ship respawns at rest facing the castle for the sustained-fire test.
  await page.waitForFunction(
    () =>
      document.querySelector('#lives')!.getAttribute('aria-label') === '2 lives'
  );
  await page.keyboard.down('Space');
  await page.waitForFunction(
    () => Number(document.querySelector('#score')!.textContent) > 0
  );
  expect(Number(await page.textContent('#shields'))).toBeLessThan(42);
  // Watch the 600 ms banner before releasing fire. On a busy runner the
  // key-up round trip can outlast the entire announcement.
  await Promise.all([
    page.waitForFunction(() => {
      const banner = document.querySelector('#banner')!;
      return (
        banner.textContent === 'Castle destroyed' && banner.checkVisibility()
      );
    }),
    page
      .waitForFunction(
        () =>
          document.querySelector('#shields')!.textContent === '0' &&
          !document.querySelector('#banner')!.textContent
      )
      .then(() => page.keyboard.up('Space'))
  ]);
  await page.waitForFunction(
    () => document.querySelector('#wave')!.textContent === '02'
  );
  expect(await page.textContent('#castle-name')).toBe('Vortex');
  expect(Number(await page.textContent('#score'))).toBeGreaterThanOrEqual(530);
  expect(Number(await page.textContent('#shields'))).toBeLessThan(42);
  await page.waitForFunction(
    () => document.querySelector('#shields')!.textContent === '42'
  );
  expect(await page.textContent('#banner')).toBe('');
  expect(errors).toEqual([]);

  if (process.env.ARCADE_SCREENSHOT) {
    await page.screenshot({ path: process.env.ARCADE_SCREENSHOT });
  }
  await page.keyboard.press('Escape');
  await page.keyboard.press('h');
  expect(
    await page.locator('#records tr:first-child td:last-child').textContent()
  ).toBe('-----');
}, 90_000);

test('a completed run saves initials and score across reloads', async () => {
  const page = await openPage();
  await page.goto(server.url.href);
  await page.locator('#start').click();
  await page.locator('[aria-label="2 lives"]').waitFor();
  // Score on the first respawn, then let the remaining mines catch the ship.
  await page.keyboard.down('Space');
  await page.waitForFunction(
    () => Number(document.querySelector('#score')!.textContent) > 0
  );
  await page.keyboard.up('Space');
  await page.locator('#initials').waitFor({ timeout: 60_000 });
  const score = await page.textContent('#score');
  // These letters are also controls. They should go to the form.
  await page.keyboard.type('mrd');
  await page.keyboard.press('Enter');
  await page.locator('#records .latest').waitFor();
  await page.reload();
  expect(await page.textContent('#best')).toBe(score);
  await page.keyboard.press('h');
  expect(
    await page.locator('#records tr:first-child td').allTextContents()
  ).toEqual(['01', 'MRD', '01', score!]);
}, 90_000);

test('Sector patrol keeps flying after the first core falls and restarts in the same mode', async () => {
  const page = await openPage();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(server.url.href);
  await page.getByRole('button', { name: /Sector patrol/ }).click();
  await page.locator('#radar').waitFor();
  await page.waitForFunction(
    () => document.querySelector('#shields')!.textContent === '84'
  );
  expect(await page.textContent('#stage-label')).toBe('SECTOR');
  expect(await page.textContent('#castle-name')).toBe('2 castles');
  await page.locator('[aria-label="2 lives"]').waitFor({ timeout: 45_000 });
  await page.keyboard.down('Space');
  await page.waitForFunction(() =>
    document.querySelector('#castle-name')!.textContent!.includes('1 left')
  );
  await page.keyboard.up('Space');
  expect(await page.textContent('#wave')).toBe('01');
  expect(await page.textContent('#shields')).toBe('42');
  expect(await page.textContent('#castle-name')).toContain('Vortex');
  await page.keyboard.press('r');
  await page.waitForFunction(
    () => document.querySelector('#shields')!.textContent === '84'
  );
  await page.keyboard.press('Escape');
  expect(await page.locator('#radar').isVisible()).toBe(false);
  await page.keyboard.press('h');
  await page.keyboard.press('h');
  expect(await page.textContent('#board h2')).toBe('Sector scores');
  await page.keyboard.press('Escape');
  await page.keyboard.press('s');
  await page.locator('#radar').waitFor();
  expect(await page.textContent('#castle-name')).toBe('2 castles');
  expect(errors).toEqual([]);
}, 100_000);

test('linked practice starts at the fortress and leaves classic play unchanged', async () => {
  const page = await openPage();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(server.url.href);
  await page.keyboard.press('l');
  await page.locator('#links').waitFor();
  expect(await page.textContent('#stage-label')).toBe('PRACTICE');
  expect(await page.textContent('#wave')).toBe('02');
  expect(await page.textContent('#castle-name')).toBe('Fortress · 2 links');
  expect(await page.textContent('#core-health')).toBe('Core ◆◆◆');
  expect(
    await page.locator('#links span:not(.offline)').allTextContents()
  ).toEqual(['Repairs', 'Mines']);
  await page.waitForFunction(
    () => document.querySelector('#shields')!.textContent === '90'
  );
  await page.keyboard.press('r');
  await page.locator('#links').waitFor();
  expect(await page.textContent('#stage-label')).toBe('PRACTICE');
  await page.locator('body[data-mode="over"]').waitFor({ timeout: 60_000 });
  expect(await page.textContent('#summary')).toContain('Practice');
  // A late thrust tap must not launch a different practice run.
  await page.keyboard.press('w');
  expect(await page.getAttribute('body', 'data-mode')).toBe('over');
  await page.keyboard.press('r');
  await page.locator('#links').waitFor();
  expect(await page.textContent('#stage-label')).toBe('PRACTICE');
  expect(await page.textContent('#wave')).toBe('02');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Space');
  await page.locator('#hud').waitFor();
  expect(await page.textContent('#stage-label')).toBe('WAVE');
  expect(await page.locator('#links').isVisible()).toBe(false);
  expect(errors).toEqual([]);
}, 100_000);

test('swarm practice launches Hive in classic space and restarts there', async () => {
  const page = await openPage();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(server.url.href);
  await page.locator('#swarm').click();
  await page.locator('#hud').waitFor();
  expect(await page.textContent('#stage-label')).toBe('PRACTICE');
  expect(await page.textContent('#wave')).toBe('03');
  expect(await page.textContent('#castle-name')).toBe('Hive');
  await page.locator('[aria-label="2 lives"]').waitFor({ timeout: 45_000 });
  await page.keyboard.press('Escape');
  await page.keyboard.press('w');
  await page.locator('#hud').waitFor();
  expect(await page.textContent('#castle-name')).toBe('Hive');
  await page.keyboard.press('r');
  await page.locator('#hud').waitFor();
  expect(await page.textContent('#stage-label')).toBe('PRACTICE');
  expect(await page.locator('#radar').isVisible()).toBe(false);
  expect(errors).toEqual([]);
}, 60_000);
