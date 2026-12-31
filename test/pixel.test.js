// Builds the pixel, loads it in headless Chromium and checks the beacons it sends.
// It checks what the beacons carry, not the bytes of the built file, because a Babel update legitimately changes those.
// A real browser is needed: a simulated one never leaves a page, so it cannot show that the last beacon still goes out.
const { test, describe, before, mock } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { PassThrough } = require('node:stream');
const { setTimeout: sleep } = require('node:timers/promises');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');

const BUILDS = [
  { name: 'default settings', func: 'opix', endpoint: '/pixel.gif', script: '/openpixel.js', env: {} },
  {
    name: "platform's settings",
    func: 'ppxd',
    endpoint: 'https://app.uptick.test/e/pixel.gif',
    script: 'https://app.uptick.test/openpixel/openpixel.js',
    env: {
      OPIX_PIXEL_FUNC_NAME: 'ppxd',
      OPIX_PIXEL_ENDPOINT: 'https://app.uptick.test/e/pixel.gif',
      OPIX_JS_ENDPOINT: 'https://app.uptick.test/openpixel/openpixel.js',
    },
  },
];

const PAGE = 'https://shop.test/thank-you?utm_source=newsletter&utm_campaign=spring%20sale';
const REFERRER = 'https://search.test/';
const OUTSIDE_LINK = 'https://elsewhere.test/next';
const EVENT_ID = '3f1c9a52-7d0e-4b8a-9c56-2e8f0a1b7d44';
const PURCHASE = { conversion_value: '25.00', conversion_value_currency: 'USD' };
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const SCREEN = { viewport: { width: 1200, height: 800 }, screen: { width: 1600, height: 900 } };

// A throwaway certificate, because platform's build uses https addresses and the pixel's cookies are https-only.
const CERTIFICATE = makeCertificate();
function makeCertificate() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'openpixel-'));
  const [keyFile, certFile] = [path.join(folder, 'key.pem'), path.join(folder, 'cert.pem')];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=shop.test', '-keyout', keyFile, '-out', certFile], { stdio: 'pipe' });
  const made = { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
  fs.rmSync(folder, { recursive: true });
  return made;
}

function build(env) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'openpixel-'));
  // Leaves out any pixel settings already in the shell, so each build gets only its own.
  const shell = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('OPIX_')));
  execFileSync('npm', ['run', 'dist'], { cwd: ROOT, env: { ...shell, ...env, OPIX_DESTINATION_FOLDER: folder }, stdio: 'pipe' });
  const read = (file) => fs.readFileSync(path.join(folder, file), 'utf8');
  const built = { pixel: read('openpixel.js'), snippet: read('snippet.html') };
  fs.rmSync(folder, { recursive: true });
  return built;
}

for (const { name, func, endpoint, script, env } of BUILDS) {
  describe(`the pixel built with ${name}`, () => {
    let built;
    before(() => { built = build(env); });

    // Opens a page that has the snippet the way a partner installs it, with the purchase called before the pixel has loaded.
    async function visit(t) {
      const beacons = [];
      const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Thank you & goodbye</title></head><body>
        ${built.snippet}
        <script>${func}('event', 'purchase', ${JSON.stringify(PURCHASE)})</script>
        <button data-${func}-event="coupon_copied" data-${func}-data="SAVE10">Copy</button>
        <a href="${OUTSIDE_LINK}">Leave</a>
      </body></html>`;
      // Platform puts the visitor's ids in front of the pixel like this, for browsers that block its cookies.
      const js = `window.uptick_cookies = [" __${func}_eid=${EVENT_ID}"];\nwindow.ppxdigital_cookies = window.uptick_cookies;\n${built.pixel}`;

      const server = https.createServer(CERTIFICATE, (request, response) => {
        const url = new URL(request.url, `https://${request.headers.host}`);
        const address = url.origin + url.pathname;
        const send = (status, type, body) => response.writeHead(status, { 'Content-Type': type }).end(body);
        if (address === new URL(endpoint, PAGE).href) {
          beacons.push({ method: request.method, params: Object.fromEntries(url.searchParams) });
          return send(204, 'text/plain');
        }
        if (address === new URL(script, PAGE).href) return send(200, 'text/javascript', js);
        if (url.href === PAGE) return send(200, 'text/html', html);
        if (url.href === OUTSIDE_LINK) return send(200, 'text/html', 'Somewhere else');
        return send(404, 'text/plain');
      });
      t.after(() => server.close());
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

      // Every host name leads to the local server, so nothing reaches the real network.
      // Playwright can also answer requests itself, but it never sees a beacon sent while the page is closing.
      // The user agent and time zone are set for the whole browser, because a page that is closing loses the ones set on it alone.
      const browser = await chromium.launch({
        args: [`--host-resolver-rules=MAP * 127.0.0.1:${server.address().port}`, '--ignore-certificate-errors', `--user-agent=${USER_AGENT}`],
        env: { ...process.env, TZ: 'Asia/Tokyo' }, // no daylight saving, so always -540 minutes
      });
      t.after(() => browser.close());
      const context = await browser.newContext(SCREEN);

      const startedAt = Date.now();
      const page = await context.newPage();
      await page.goto(PAGE, { referer: REFERRER });

      // Waits for the one beacon for this event, then checks everything it carries.
      async function assertBeacon(ev, ed) {
        const matching = () => beacons.filter((beacon) => beacon.params.ev === ev);
        for (let waited = 0; !matching().length && waited < 5000; waited += 20) await sleep(20);
        assert.equal(matching().length, 1, `expected one ${ev} beacon, got: ${JSON.stringify(beacons)}`);

        const [{ method, params }] = matching();
        const uid = (await context.cookies(PAGE)).find((cookie) => cookie.name === `__${func}_uid`)?.value;
        assert.equal(method, 'POST');
        assert.match(params.uid, /^1-[0-9a-z]{8}-[0-9a-z]+$/);
        assert.ok(params.ts >= startedAt && params.ts <= Date.now(), `ts is not the time of the event: ${params.ts}`);
        assert.deepEqual(params, {
          id: 'ID-XXXXXXXX',
          uid,
          eid: EVENT_ID,
          ev,
          ed,
          v: '1',
          dl: PAGE,
          rl: REFERRER,
          ts: params.ts,
          de: 'UTF-8',
          sr: '1600x900',
          vp: '1200x800',
          cd: '24',
          dt: 'Thank you & goodbye',
          bn: 'Chrome 140',
          md: 'false',
          ua: USER_AGENT,
          tz: '-540',
          utm_source: 'newsletter',
          utm_medium: '',
          utm_term: '',
          utm_content: '',
          utm_campaign: 'spring sale',
          utm_source_platform: '',
          utm_creative_format: '',
          utm_marketing_tactic: '',
        });
      }

      return { page, beacons, assertBeacon };
    }

    test('sends a page view when the page loads', async (t) => {
      const { assertBeacon } = await visit(t);
      await assertBeacon('pageload', '');
    });

    test('sends a purchase with its amount', async (t) => {
      const { assertBeacon } = await visit(t);
      await assertBeacon('purchase', JSON.stringify(PURCHASE));
    });

    test('sends a custom event', async (t) => {
      const { page, assertBeacon } = await visit(t);
      await page.evaluate((name) => window[name]('event', 'reservation_requested', 'table for two'), func);
      await assertBeacon('reservation_requested', 'table for two');
    });

    test('sends an event when a marked element is clicked', async (t) => {
      const { page, assertBeacon } = await visit(t);
      await page.click('button');
      await assertBeacon('coupon_copied', 'SAVE10');
    });

    test('sends where the visitor went when they leave by an outside link', async (t) => {
      const { page, beacons, assertBeacon } = await visit(t);
      await page.click('a');
      await page.waitForURL(OUTSIDE_LINK);
      await assertBeacon('pageclose', OUTSIDE_LINK);
      // The visit is over, so this is everything it sent, each once.
      assert.deepEqual(beacons.map((beacon) => beacon.params.ev).sort(), ['pageclose', 'pageload', 'purchase']);
    });
  });
}

describe('the source files', () => {
  // Something each file puts in the built pixel that a Babel update would not rename, in the order they have to appear.
  const PIECES = [
    ['config.js', /\b(var|let|const) Config\b/],
    ['helper.js', /\b(var|let|const|class) Helper\b/],
    ['browser.js', /\b(var|let|const|class) Browser\b/],
    ['cookie.js', /\b(var|let|const|class) Cookie\b/],
    ['url.js', /\b(var|let|const|class) Url\b/],
    ['pixel.js', /\b(var|let|const|class) Pixel\b/],
    ['setup.js', /\bpixelFunc\.process = /],
  ];

  test('are joined in the right order', () => {
    const { pixel } = build({});
    const found = PIECES.map(([file, marker]) => ({ file, at: pixel.search(marker) }));
    assert.deepEqual(found.filter(({ at }) => at === -1), [], 'missing from the built pixel');
    assert.deepEqual(found.toSorted((a, b) => a.at - b.at).map(({ file }) => file), PIECES.map(([file]) => file));
  });

  // gulp 5 does not keep the files a wildcard matches in order, so one could build correctly here and wrongly elsewhere.
  test('are each named exactly in the gulpfile, with no wildcards', () => {
    const src = mock.method(require('gulp'), 'src', () => new PassThrough({ objectMode: true }));
    require('../gulpfile').openpixel();
    const named = [src.mock.calls[0].arguments[0]].flat();
    assert.deepEqual(named.map((file) => path.resolve(ROOT, file)), PIECES.map(([file]) => path.join(ROOT, 'src', file)));
  });
});
