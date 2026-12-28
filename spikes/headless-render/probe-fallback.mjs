// Probe: what happens with --disable-gpu but without --enable-unsafe-swiftshader?
import { chromium } from 'playwright';
import { startServer } from './server.mjs';
import { openScenePage } from './launch-config.mjs';

const { server, url } = await startServer(0);
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--disable-gpu'] });
try {
  try {
    const { page, context } = await openScenePage(browser, url);
    console.log('READY', await page.evaluate(() => window.rendererInfo));
    await context.close();
  } catch (err) {
    console.log('ERROR:', String(err));
  }
  // Also grab the page's own console/page errors.
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await ctx.newPage();
  const logs = [];
  page.on('console', (m) => logs.push(`${m.type()}: ${m.text()}`));
  page.on('pageerror', (e) => logs.push(`pageerror: ${e}`));
  try {
    await page.goto(`${url}/scene.html`, { waitUntil: 'load', timeout: 15000 });
    await page.waitForTimeout(3000);
    console.log('window.__ready =', await page.evaluate(() => window.__ready));
  } catch (e) {
    console.log('goto failed:', String(e));
  }
  console.log('LOGS:', JSON.stringify(logs, null, 2));
  await ctx.close();
} finally {
  await browser.close();
  server.close();
}
