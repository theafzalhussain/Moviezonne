"""Repeatable local MovieZone timing check. Requires Python Playwright + Chromium.

Run python scripts/device-performance.py [--runs 20] [--cpu 1].
Each sample gets a fresh browser context. Public API data and images are
fixtures. Results measure this Chromium host, not live RUM or streaming speed.
"""
import argparse
import json
import math
import mimetypes
from datetime import date, timedelta
from functools import lru_cache
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
PHONE = 'Mozilla/5.0 (Linux; Android 13; Mobile) Chrome/126.0 Mobile Safari/537.36'
TV = 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/538.1 Version/6.0 TV Safari/538.1'
PROFILES = {
    'phone': (390, 844, PHONE),
    'tablet': (820, 1180, PHONE.replace('Mobile', 'Tablet')),
    'desktop': (1440, 900, None),
    'tv': (1920, 1080, TV),
}
ORIGIN = 'https://test.invalid'
OBSERVE = """
window.timings = {};
const observer = new MutationObserver(() => {
  const grid = document.getElementById('movieGrid');
  if (!grid || !grid.querySelector('.movie-card')) return;
  if (!timings.grid) timings.grid = performance.now();
  if (timings.clicked && grid.querySelector('.movie-card') !== timings.first) {
    timings.tollywood = performance.now() - timings.clicked;
    observer.disconnect();
  }
});
observer.observe(document, {subtree:true, childList:true});
"""


@lru_cache(maxsize=512)
def fixture(path, seed):
    if path.endswith('/release_dates'):
        return {'results': []}
    tv = '/tv' in path
    lang = parse_qs(urlsplit(path).query).get('with_original_language', ['en'])[0]
    rows = []
    for i in range(20):
        uid = seed * 1000 + i
        rows.append({
            'id': uid, 'name' if tv else 'title': 'Example ' + str(uid),
            'first_air_date' if tv else 'release_date': str(date.today() - timedelta(days=30+i)),
            'media_type': 'tv' if tv else 'movie', 'original_language': lang,
            'poster_path': f'/p{uid}.jpg', 'backdrop_path': f'/b{uid}.jpg',
            'vote_count': 2000, 'vote_average': 8, 'popularity': 500-i,
            'genre_ids': [28, 18], 'overview': 'Local performance sample. ' * 10,
        })
    return {'page': 1, 'total_pages': 30, 'results': rows}


@lru_cache(maxsize=128)
def asset(path):
    return path.read_bytes()


def sample(browser, device, cpu):
    width, height, ua = PROFILES[device]
    mobile = device in ('phone', 'tablet')
    page = browser.new_page(
        viewport={'width': width, 'height': height}, service_workers='block',
        has_touch=mobile, is_mobile=mobile, user_agent=ua,
    )
    errors, ids = [], {}

    def data(path):
        return fixture(path, ids.setdefault(path, len(ids)+1))

    def route(r):
        req = r.request
        url = urlsplit(req.url)
        if url.hostname == 'image.tmdb.org':
            return r.fulfill(body=asset(ROOT / 'icon-192.png'), content_type='image/png')
        if url.hostname != 'test.invalid':
            return r.fulfill(body='', content_type='text/javascript')
        if url.path == '/api/tmdb/batch':
            return r.fulfill(json={'results': [
                {'status': 'fulfilled', 'value': data(p)} for p in req.post_data_json['paths']
            ]})
        if url.path.startswith('/api/tmdb/'):
            return r.fulfill(json=data(req.url.split('/api/tmdb', 1)[1]))
        path = (ROOT / (url.path.lstrip('/') or 'index.html')).resolve()
        if ROOT in path.parents and path.is_file() and path.suffix in {
            '.js', '.html', '.css', '.svg', '.png', '.ico', '.webp', '.woff2', '.json'
        }:
            return r.fulfill(body=asset(path), content_type=mimetypes.guess_type(path)[0])
        return r.fulfill(json={})

    try:
        if cpu > 1:
            cdp = page.context.new_cdp_session(page)
            cdp.send('Emulation.setCPUThrottlingRate', {'rate': cpu})
        page.route('**/*', route)
        page.route_web_socket('**/*', lambda ws: None)
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.add_init_script(OBSERVE)
        page.goto(ORIGIN + '/', wait_until='load', timeout=20000)
        page.wait_for_function("timings.grid && document.querySelector('.carousel-slide.active')", timeout=15000)
        page.evaluate("""() => {
          timings.first = document.querySelector('#movieGrid .movie-card');
          timings.clicked = performance.now();
          document.querySelector(".cat-tab[onclick*='tollywood']").click();
        }""")
        page.wait_for_function("timings.tollywood && document.querySelector('.cat-tab.active[onclick*=tollywood]')", timeout=15000)
        result = page.evaluate("""() => ({
          load: performance.getEntriesByType('navigation')[0].loadEventEnd,
          grid: timings.grid, tollywood: timings.tollywood,
          overflow: document.documentElement.scrollWidth > window.innerWidth + 1
        })""")
        if result.pop('overflow') or errors or not all(result.values()):
            raise RuntimeError(f'{device}: invalid layout, timings or errors: {result} {errors}')
        return result
    finally:
        page.context.close()


def percentiles(values):
    ordered = sorted(values)
    return {f'p{p}': round(ordered[math.ceil(p * len(values) / 100)-1]) for p in (50, 75, 95)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--runs', type=int, default=20)
    parser.add_argument('--cpu', type=int, default=1)
    args = parser.parse_args()
    if args.runs < 1 or args.cpu < 1:
        parser.error('runs and cpu must be positive')
    samples = {device: [] for device in PROFILES}
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel='chromium', headless=True)
        for i in range(args.runs):
            for device, rows in samples.items():
                rows.append(sample(browser, device, args.cpu))
            print(f'Local fixture round {i+1}/{args.runs} complete', flush=True)
        browser.close()
    print(f'Chromium, {args.cpu}x CPU slowdown, nearest rank, milliseconds')
    for device, rows in samples.items():
        summary = {key: percentiles([row[key] for row in rows]) for key in rows[0]}
        print(device, json.dumps(summary))


if __name__ == '__main__':
    main()
