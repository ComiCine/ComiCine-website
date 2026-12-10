const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');

async function run(mode, code) {
  const rateDates = { BTC: '2026-09-01', USD: '2026-09-02' };
  const cache = { date: '2026-09-02', savedAt: Date.now() - 7 * 60 * 60 * 1000, rates: { CNY: 1, BTC: 0.0000015, USD: 0.14 }, rateDates, currencies: {} };
  const store = new Map([['comicine-services-currency', code]]);
  if (mode === 'cached') store.set('comicine-services-fx-v2', JSON.stringify(cache));
  const handlers = {};
  const status = { textContent: '', removeAttribute() {} };
  const picker = { hidden: false, addEventListener(type, fn) { handlers[type] = fn; }, querySelector() { return {}; } };
  const search = { value: '', addEventListener() {} };
  const options = { querySelector() { return null; } };
  const refs = [100, 150, 120, 180].map(() => ({ textContent: '', attrs: {}, matches() { return true; }, setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; }, hasAttribute(k) { return k in this.attrs; }, removeAttribute(k) { delete this.attrs[k]; } }));
  const boxes = refs.map((ref, i) => ({ dataset: { cnyPrice: [100, 150, 120, 180][i] }, nextElementSibling: ref }));
  const document = {
    documentElement: { lang: 'en' }, body: { getAttribute() { return ''; } },
    getElementById(id) { return ({ 'currency-picker': picker, 'currency-search': search, 'currency-options': options, 'currency-picker-status': status })[id] || null; },
    querySelectorAll(selector) { return selector === '[data-price-box]' ? boxes : []; },
    addEventListener() {},
  };
  const window = { addEventListener() {}, setTimeout() {}, requestAnimationFrame() {}, comicineTranslate(key, p) { return `${key}:${p && p.date || ''}:${p && p.amount || ''}`; } };
  const context = { window, document, Intl, Number, Date, Math, Promise, Object, String, Array, RegExp, AbortController,
    location: { hostname: 'localhost', pathname: '/', hash: '', search: '' }, history: {},
    localStorage: { getItem(k) { return store.get(k) || null; }, setItem(k,v) { store.set(k,v); }, removeItem(k) { store.delete(k); } },
    fetch: () => mode === 'cached' ? Promise.reject(Error('offline')) : Promise.resolve({ ok: true, json: () => Promise.resolve([{ base:'CNY', quote:'BTC', rate:0.0000015, date:rateDates.BTC }, { base:'CNY', quote:'USD', rate:0.14, date:rateDates.USD }]) }),
    setTimeout() { return 1; }, clearTimeout() {},
  };
  vm.runInNewContext(fs.readFileSync('src/static/js/services.js', 'utf8'), context);
  await new Promise(resolve => setImmediate(resolve));
  if (code === 'BTC') {
    assert.deepEqual(refs.map(r => r.textContent), ['≈ BTC 0.00015','≈ BTC 0.000225','≈ BTC 0.00018','≈ BTC 0.00027']);
    refs.forEach(r => assert.match(r.attrs['aria-label'], /2026-09-01/));
    assert.match(status.textContent, /2026-09-01/);
    if (mode === 'cached') assert.match(status.textContent, /currency_cached_rates/);
  } else {
    assert.equal(refs[0].textContent, '≈ USD 14.00');
    assert.match(status.textContent, /2026-09-02/);
  }
}
(async () => { await run('live', 'BTC'); await run('cached', 'BTC'); await run('live', 'USD'); })().catch(e => { console.error(e); process.exitCode = 1; });
