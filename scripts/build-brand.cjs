'use strict';
// Generate the web, search and app icon sizes from the loader's inline mark.
// Run with node scripts/build-brand.cjs after changing the mark.
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const match = source.match(/<svg class="mz-monogram"[^>]*viewBox="0 0 40 34"[^>]*>([\s\S]*?)<\/svg>/);
if (!match) throw Error('Missing MovieZone monogram');
const mark = match[1].trim();
const svg = (w,h,body) => '<svg xmlns="http://www.w3.org/2000/svg" width="'+w+'" height="'+h+'" viewBox="0 0 '+w+' '+h+'">'+body+'</svg>';
const tile = size => {
  // Fit the corners of the M inside the maskable icon's central safe circle.
  const scale = size / (size >= 180 ? 62 : 50);
  return svg(size,size,'<rect width="100%" height="100%" fill="#090a11"/><g transform="translate('+
    size/2+' '+size/2+') scale('+scale+') translate(-20 -17)">'+mark+'</g>');
};
async function build() {
  const write = (art,name) => sharp(Buffer.from(art)).toFile(path.join(root,name));
  const icon = tile(192);
  fs.writeFileSync(path.join(root,'icon-192.svg'),icon+'\n');
  for (const [name,size] of [['icon-192',192],['icon-512',512],['apple-touch-icon',180],['favicon-32',32]]) {
    await write(tile(size), name+'.png');
    if (size > 32) await write(tile(size), name+'.webp');
  }
  const clear = svg(200,170,'<g transform="scale(5)">'+mark+'</g>');
  await sharp(Buffer.from(clear)).webp({lossless:true}).toFile(path.join(root,'moviezone-logo.webp'));
  for (const name of ['moviezone-logo.png','moviezone-logo.jpeg','moviezone-logo-sm.webp']) {
    await write(tile(1024),name);
  }
  const share = svg(1200,630,`
    <defs>
      <radialGradient id="a"><stop stop-color="#29221c"/><stop offset="1" stop-color="#070810"/></radialGradient>
      <linearGradient id="line"><stop stop-color="#14131a"/><stop offset=".5" stop-color="#d5af70"/><stop offset="1" stop-color="#14131a"/></linearGradient>
    </defs>
    <rect width="1200" height="630" fill="url(#a)"/>
    <rect x="34" y="34" width="1132" height="562" rx="24" fill="none" stroke="url(#line)"/>
    <g transform="translate(490 102) scale(5.5)">${mark}</g>
    <text x="600" y="411" fill="#fff9ec" text-anchor="middle" font-family="Arial, sans-serif" font-size="108" font-weight="bold" letter-spacing="10">MOVIEZONE</text>
    <text x="600" y="488" fill="#ebc373" text-anchor="middle" font-family="Arial, sans-serif" font-size="25" letter-spacing="9">PREMIUM CINEMA</text>`);
  await sharp(Buffer.from(share)).jpeg({quality:93}).toFile(path.join(root,'og-image.jpg'));
}
build().catch(err => { console.error(err); process.exitCode = 1; });
