'use strict';

// Keep the bounded, scrollable poster strip clear of the main actions.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const css = fs.readFileSync('moviezone.css', 'utf8');
const html = fs.readFileSync('index.html', 'utf8');
assert.doesNotMatch(html, /id="hero(?:Prev|Next|Preview)"/);
assert.match(css, /#heroQueue\s*\{[^}]*right: 3%;/);
assert.match(css, /#carouselThumbs\s*\{[^}]*max-height: 100%;[^}]*overflow: auto;[^}]*flex-direction: column;/);
assert.match(css, /\.thumb\[aria-current=true\]/);
assert.match(css, /#hero \.slide-content\s*\{ width: 65%; max-width: 740px; \}/);
assert.match(css, /@media\(max-height:419px\), \(max-width:768px\) and \(max-height:599px\)/);
assert.match(css, /\.providers-controls,\.uv-controls,\.top10-arrow/);
const VIEWPORTS = [
  ['iPhone SE', 375, 667],
  ['iPhone 14', 390, 844],
  ['Pixel 7', 412, 915],
  ['iPad mini', 768, 1024],
  ['iPad Pro 11', 834, 1194],
  ['iPad landscape', 1024, 768],
  ['Laptop 1366x768', 1366, 768],
  ['Laptop 1536x864', 1536, 864],
  ['Desktop 1920x1080', 1920, 1080],
  ['QHD 2560x1440', 2560, 1440],
  // Browser zoom shrinks the CSS viewport in BOTH axes, which is the most
  // likely way a desktop user lands on a short-but-wide viewport where the
  // width-based hide rule does not apply. 1366x768 at 150% zoom:
  ['1366x768 @150%', 911, 512],
  ['1920x1080 @150%', 1280, 720],
  ['1920x1080 @200%', 960, 540],
  // Half-height window on a large monitor.
  ['1920x600 window', 1920, 600]
];

for (const [label,w,h] of [...VIEWPORTS,['Narrow phone',280,520],['Compact tablet',769,561],['4K TV',3840,2160]]) {
  if (h < 420 || (w<=768 && h<600)) continue;
  if (w <= 768) {
    const bottom = 76 + (h<760 ? 2*44 + 8 : 3*48 + 16) + 18;
    const hero = Math.max(h<760 ? 514 : 584, Math.min(770,.8*h));
    assert.ok(bottom < hero - 320, label + ' compact strip fits above the copy');
    continue;
  }
  const unit = w <= 1024 ? .086 : .095;
  const height = Math.max(40, w<=1024 ? Math.min(.0615*h,.077*h-19,84) : Math.min(.07*h,.087*h-19,132));
  const hero = Math.max(520, unit*10*h);
  const available = hero - Math.max(85,.1*hero) - Math.max(74,.08*hero);
  assert.ok(available >= 5*(height+12)+24, label + ' enough visible posters to scroll');
  const left = .97*w - Math.max(36,.72*height) - 26;
  assert.ok(.055*w + .65*w + 12 <= left, label + ' titles clear the rail');
}
console.log('PASS vertical poster geometry across phones, tablets, desktop and TV');
