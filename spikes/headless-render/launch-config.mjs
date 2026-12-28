// Canonical Chrome launch configuration for frame-by-frame headless rendering.
// Copy this file (or its exports) into the real implementation.
import { chromium } from 'playwright';

export const VIEWPORT = { width: 1920, height: 1080 };
export const FPS = 30;

// Flags that gave real hardware GPU acceleration in headless Chrome on Windows.
export const GPU_ARGS = [
  '--use-angle=d3d11',
  '--ignore-gpu-blocklist',
  '--enable-gpu',
  '--disable-gpu-sandbox',
];

// Playwright options: use installed Chrome via channel (do not download Chromium).
export const GPU_LAUNCH_OPTIONS = {
  channel: 'chrome',
  headless: true,
  args: GPU_ARGS,
};

// Playwright default launch (no GPU flags). On Chrome 159 this already uses
// hardware ANGLE/D3D11, so there is no fallback penalty by default.
export const DEFAULT_LAUNCH_OPTIONS = {
  channel: 'chrome',
  headless: true,
  args: [],
};

// Forced software fallback (SwiftShader), to quantify the GPU-less penalty.
export const SOFTWARE_LAUNCH_OPTIONS = {
  channel: 'chrome',
  headless: true,
  args: ['--disable-gpu', '--enable-unsafe-swiftshader'],
};

export function launchOptionsFor(mode) {
  if (mode === 'gpu') return GPU_LAUNCH_OPTIONS;
  if (mode === 'software') return SOFTWARE_LAUNCH_OPTIONS;
  return DEFAULT_LAUNCH_OPTIONS;
}

export async function launchBrowser(mode = 'gpu') {
  return chromium.launch(launchOptionsFor(mode));
}

export async function openScenePage(browser, url) {
  const context = await browser.newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: 1,
    offline: false,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(180000);
  const consoleErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => consoleErrors.push(String(err)));
  await page.goto(`${url}/scene.html`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__ready === true, null, { timeout: 120000 });
  return { context, page, consoleErrors };
}
