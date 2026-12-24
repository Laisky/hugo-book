import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, createReadStream, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('..', import.meta.url));
const tmp = mkdtempSync(resolve(tmpdir(), 'book-image-modal-'));
const source = resolve(tmp, 'site');
const output = resolve(tmp, 'public');
const require = createRequire(import.meta.url);
const dependencies = new Map([
  ['https://s2.laisky.com/static/jquery/3.5.1/jquery-3.5.1.slim.min.js', require.resolve('jquery/dist/jquery.slim.min.js')],
  ['https://s1.laisky.com/static/twitter-bootstrap/4.6.0/js/bootstrap.min.js', require.resolve('bootstrap/dist/js/bootstrap.min.js')],
  ['https://s3.laisky.com/static/twitter-bootstrap/4.6.0/css/bootstrap.min.css', require.resolve('bootstrap/dist/css/bootstrap.min.css')],
]);
let browser, server, origin;
const mime = {'.html':'text/html', '.css':'text/css', '.js':'application/javascript', '.svg':'image/svg+xml'};

before(async () => {
  cpSync(resolve(root, 'tests/fixtures/modal'), source, {recursive:true});
  server = createServer((req, res) => {
    try {
      let path = resolve(output, '.' + new URL(req.url, origin).pathname);
      if (path !== output && !path.startsWith(output + sep)) throw Error('invalid path');
      if (statSync(path).isDirectory()) path = resolve(path, 'index.html');
      res.setHeader('Content-Type', mime[extname(path)] || 'application/octet-stream');
      createReadStream(path).pipe(res);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${server.address().port}`;
  const build = spawnSync(process.env.HUGO || 'hugo', [
    '--source', source, '--themesDir', dirname(root.replace(/\/$/, '')), '--theme', basename(root.replace(/\/$/, '')),
    '--destination', output, '--baseURL', origin + '/', '--minify',
  ], {encoding:'utf8'});
  assert.equal(build.status, 0, build.stderr || build.stdout || build.error?.message);
  browser = await chromium.launch({executablePath:process.env.CHROME_BIN || undefined});
});

after(async () => {
  await browser?.close();
  await new Promise((done) => server?.close(done) || done());
  rmSync(tmp, {recursive:true, force:true});
});

async function pageFor(t, mobile) {
  const page = await browser.newPage(mobile ? {
    viewport:{width:390,height:844}, isMobile:true, hasTouch:true, deviceScaleFactor:2,
  } : {viewport:{width:1280,height:900}});
  t.after(() => page.close());
  await page.route('**/*', route => {
    const url = route.request().url();
    if (url.startsWith(origin + '/')) return route.continue();
    const path = dependencies.get(url);
    if (path) return route.fulfill({path, contentType:mime[extname(path)]});
    // Browser-native ES features suffice; unrelated CDN fonts/polyfill are not required.
    return route.abort();
  });
  await page.goto(origin, {waitUntil:'load'});
  assert.equal(await page.evaluate(() => typeof window.jQuery?.fn.modal), 'function');
  await page.evaluate(() => {
    window.modalShows = 0;
    window.jQuery('#img-modal').on('show.bs.modal', () => { window.modalShows++; });
  });
  return page;
}

for (const [name, control] of [['menu', 'menu-control'], ['table of contents', 'toc-control']]) {
  test(`mobile ${name} icon is a navigation control, not an article image`, async (t) => {
    const page = await pageFor(t, true);
    const input = page.locator(`#${control}`);
    const icon = page.locator(`.book-header label[for="${control}"] img`);
    assert.equal(await icon.isVisible(), true);
    await icon.tap();
    assert.equal(await input.isChecked(), true, 'navigation control should open');
    assert.equal(await page.evaluate(() => window.modalShows), 0, 'navigation icon must not trigger image viewer');
    assert.equal(await page.locator('#img-modal').isVisible(), false);
    assert.equal(await page.locator('.modal-backdrop').count(), 0);
    assert.equal(await page.locator('body').evaluate(e => e.classList.contains('modal-open')), false);
  });
}

for (const mobile of [true, false]) {
  test(`${mobile ? 'mobile' : 'desktop'} article-image viewer still opens and closes`, async (t) => {
    const page = await pageFor(t, mobile);
    const modal = page.locator('#img-modal');
    const plain = page.locator('article.markdown p').first();
    await plain.click();
    assert.equal(await modal.isVisible(), false);
    const image = page.locator('article.markdown img[alt="Article diagram"]');
    await (mobile ? image.tap() : image.click());
    await modal.waitFor({state:'visible'});
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#img-modal')).opacity === '1');
    assert.equal(await page.evaluate(() => window.modalShows), 1);
    assert.equal(await modal.locator('.modal-body img').getAttribute('src'), await image.evaluate(e => e.src));
    await modal.locator('.modal-body img').click();
    await modal.waitFor({state:'hidden'});
    await page.locator('.modal-backdrop').waitFor({state:'detached'});
    assert.equal(await page.locator('body').evaluate(e => e.classList.contains('modal-open')), false);
  });
}

test('desktop edit-link icon remains a link, not an article image', async (t) => {
  const page = await pageFor(t, false);
  const icon = page.locator('.book-footer a img[alt="Edit"]');
  assert.equal(await icon.isVisible(), true);
  // Observe the real anchor click without following an external repository URL.
  const anchor = icon.locator('..');
  assert.match(await anchor.getAttribute('href'), /^https:\/\//);
  await anchor.evaluate(e => {
    window.edits = 0;
    e.addEventListener('click', event => { window.edits++; event.preventDefault(); });
  });
  await icon.click();
  assert.equal(await page.evaluate(() => window.edits), 1);
  assert.equal(await page.evaluate(() => window.modalShows), 0);
  assert.equal(await page.locator('.modal-backdrop').count(), 0);
});
