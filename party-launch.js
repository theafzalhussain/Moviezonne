(() => {
  const link = document.getElementById('partyLaunch');
  if (!link) return;
  const style = document.createElement('style');
  style.textContent = `
/* Keep the lobby shortcut outside the carousel and the player's stacking contexts. */
#partyLaunch {
  position:fixed; z-index:980; left:max(24px,env(safe-area-inset-left)); bottom:calc(24px + env(safe-area-inset-bottom));
  border-radius:999px; text-decoration:none; isolation:isolate; touch-action:manipulation;
}
#partyLaunch[hidden], #modal-overlay.open ~ #partyLaunch, #mobileNavOverlay.open ~ #partyLaunch,
#pwa-install-overlay.open ~ #partyLaunch, #pwa-install-tv-overlay.open ~ #partyLaunch,
#collections-hub-overlay.open ~ #partyLaunch, #upcoming-detail-overlay.open ~ #partyLaunch {display:none}
body:has(.cat-group.is-open,#searchDropdown.open,#navbar.mz-msearch-open,dialog[open]) #partyLaunch {display:none}
#partyLaunch .party-chip {
  position:relative; display:flex; align-items:center; gap:10px; padding:6px 21px 6px 6px;
  background:linear-gradient(112deg,#fff3cf 0%,#ffe0a1 42%,#eab363 100%); color:#231607;
  border:1px solid #ffebbd; border-radius:inherit; font:750 16px/1.1 Outfit,sans-serif;
  box-shadow:inset 0 1px 1px #fff8,0 0 0 3px #100e19c9,0 8px 24px #0009,0 0 30px #ffbd552b;
}
#partyLaunch svg {display:block; width:40px; height:40px; background:linear-gradient(145deg,#332734,#0c0b15);
  border-radius:50%; color:#ffd78d; box-shadow:0 1px 2px #43270655}
#partyLaunch .party-chip::after {
  content:""; position:absolute; width:14px; height:14px; top:-5px; right:11px; background:#fff8de;
  clip-path:polygon(50% 0,62% 37%,100% 50%,62% 63%,50% 100%,38% 63%,0 50%,38% 37%);
}
#partyLaunch:focus-visible {outline:3px solid #fff3ce; outline-offset:6px}
#partyLaunch:is(:hover,:focus-visible) .party-chip {background:linear-gradient(115deg,#fff7dd,#ffca76); box-shadow:0 0 0 3px #211821,0 8px 32px #ffb54252}
@media (prefers-reduced-motion:no-preference) {
  #partyLaunch .party-chip {animation:partyHover 3.6s ease-in-out infinite !important}
  #partyLaunch:is(:hover,:focus-visible) .party-chip {animation-play-state:paused !important}
  @keyframes partyHover {50%{transform:translateY(-5px)}}
}
#partyLaunch.is-launching .party-label {opacity:0; transition:opacity .15s}

/* The blast layer covers the page on every screen size while the lobby loads. */
.party-blast {position:fixed; inset:0; z-index:10050; overflow:hidden; pointer-events:none; contain:strict}
.party-blast > * {position:absolute; left:0; top:0; opacity:0}
.party-blast .pb-cover {inset:0; opacity:1; clip-path:circle(0 at 50% 50%)}
.party-blast .pb-msg {left:50%; top:50%; transform:translate(-50%,-50%); font:700 19px/1.2 Outfit,sans-serif; letter-spacing:.04em; color:#ffd78d; white-space:nowrap}

/* Desktop: a round button, the size of the WhatsApp one, that bounces and opens into a pill on hover. */
@property --party-spin {syntax:'<angle>'; inherits:false; initial-value:0deg}
@media (min-width:769px) {
  #partyLaunch {left:max(28px,env(safe-area-inset-left)); bottom:calc(28px + env(safe-area-inset-bottom)); transform-origin:28px 100%}
  #partyLaunch .party-chip {
    box-sizing:border-box; height:56px; padding:4px; gap:0; border:0; color:#2a1906;
    background:linear-gradient(135deg,#fff7dc 0%,#ffdc8f 36%,#f3ac48 70%,#cf7f2d 100%);
    font:800 15px/1 Outfit,sans-serif; letter-spacing:.01em; transform-origin:28px 50%;
    box-shadow:inset 0 2px 2px #fffb,inset 0 -3px 6px #9a540f59,0 0 0 3px #0d0b14,0 12px 28px #000b,0 0 38px #ffb44740;
    transition:box-shadow .35s ease,filter .35s ease;
  }
  #partyLaunch svg {
    flex:none; width:48px; height:48px; background:radial-gradient(circle at 34% 28%,#43323f,#0c0b15 72%);
    box-shadow:inset 0 0 0 1px #ffe3a338,0 2px 5px #4a2a0880; transition:transform .45s cubic-bezier(.34,1.56,.64,1);
  }
  #partyLaunch .party-label {
    display:block; box-sizing:border-box; width:0; padding:0; opacity:0; overflow:hidden; white-space:nowrap;
    transition:width .55s cubic-bezier(.34,1.45,.5,1),padding .55s cubic-bezier(.34,1.45,.5,1),opacity .2s ease;
  }
  #partyLaunch .party-chip::before {
    content:""; position:absolute; inset:-6px; z-index:-1; border-radius:inherit; padding:2px; pointer-events:none;
    background:conic-gradient(from var(--party-spin),#ffd78d00 0deg,#ffe3a3 70deg,#e7a6ff 130deg,#ffd78d00 190deg,#ffb347 280deg,#ffd78d00 360deg);
    -webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0); -webkit-mask-composite:xor; mask-composite:exclude;
  }
  #partyLaunch .party-chip::after {width:12px; height:12px; top:-3px; right:3px; filter:drop-shadow(0 0 4px #ffe7a8)}
  #partyLaunch::before, #partyLaunch::after {
    content:""; position:absolute; left:0; bottom:0; z-index:-2; width:56px; height:56px; box-sizing:border-box;
    border:2px solid #ffcf7a; border-radius:50%; opacity:0; pointer-events:none;
  }
  /* Opens only for a real mouse hover or keyboard focus; a tap on a touch laptop must not leave it stuck open. */
  #partyLaunch:focus-visible .party-chip {
    background:linear-gradient(135deg,#fffbe9 0%,#ffe2a0 36%,#f7b552 70%,#d8873a 100%); filter:saturate(1.1);
    box-shadow:inset 0 2px 2px #fffc,inset 0 -3px 6px #9a540f59,0 0 0 3px #0d0b14,0 16px 36px #000c,0 0 56px #ffb4477a;
  }
  #partyLaunch:focus-visible svg {transform:rotate(-10deg) scale(1.06)}
  #partyLaunch:focus-visible .party-label {width:calc(var(--party-w,92px) + 30px); padding:0 0 0 10px; opacity:1; transition-delay:0s,0s,.08s}
  @media (hover:hover) {
    #partyLaunch:hover .party-chip {
      background:linear-gradient(135deg,#fffbe9 0%,#ffe2a0 36%,#f7b552 70%,#d8873a 100%); filter:saturate(1.1);
      box-shadow:inset 0 2px 2px #fffc,inset 0 -3px 6px #9a540f59,0 0 0 3px #0d0b14,0 16px 36px #000c,0 0 56px #ffb4477a;
    }
    #partyLaunch:hover svg {transform:rotate(-10deg) scale(1.06)}
    #partyLaunch:hover .party-label {width:calc(var(--party-w,92px) + 30px); padding:0 0 0 10px; opacity:1; transition-delay:0s,0s,.08s}
  }
  #partyLaunch.is-launching .party-label {width:0; padding:0; opacity:0; transition:width .18s ease-in,padding .18s ease-in,opacity .1s}
  #partyLaunch.is-launching::before, #partyLaunch.is-launching::after, #partyLaunch.is-launching .party-chip::before {display:none}
}
@media (min-width:769px) and (prefers-reduced-motion:no-preference) {
  #partyLaunch .party-chip {animation:none !important}
  #partyLaunch {animation:partyBounce 3.4s infinite}
  #partyLaunch:is(:hover,:focus-visible) {animation-play-state:paused}
  #partyLaunch:is(:hover,:focus-visible) .party-chip::before {animation:partySpin 3s linear infinite}
  #partyLaunch .party-chip::after {animation:partyTwinkle 1.8s ease-in-out infinite}
  #partyLaunch::before {animation:partyRipple 2.8s cubic-bezier(.2,.6,.3,1) infinite}
  #partyLaunch::after {animation:partyRipple 2.8s cubic-bezier(.2,.6,.3,1) 1.4s infinite}
  #partyLaunch:is(:hover,:focus-visible)::before, #partyLaunch:is(:hover,:focus-visible)::after {animation:none}
  #partyLaunch.is-launching {animation:none}
  @keyframes partySpin {to {--party-spin:360deg}}
  @keyframes partyRipple {0% {opacity:.75; transform:scale(1)} 100% {opacity:0; transform:scale(1.9)}}
  @keyframes partyTwinkle {0%,100% {opacity:.65; transform:scale(.6) rotate(0)} 50% {opacity:1; transform:scale(1.2) rotate(90deg)}}
  @keyframes partyBounce {
    0% {transform:translateY(0) scale(1); animation-timing-function:cubic-bezier(.3,.7,.4,1)}
    22% {transform:translateY(-14px) scale(.97,1.03); animation-timing-function:cubic-bezier(.6,0,.8,.4)}
    38% {transform:translateY(0) scale(1.07,.93); animation-timing-function:ease-out}
    46% {transform:translateY(-5px) scale(.99,1.01); animation-timing-function:ease-in}
    54% {transform:translateY(0) scale(1.03,.97); animation-timing-function:ease-out}
    62% {transform:translateY(0) scale(1); animation-timing-function:ease-in-out}
    81% {transform:translateY(-4px) scale(1); animation-timing-function:ease-in-out}
    100% {transform:translateY(0) scale(1)}
  }
}

@media (max-width:768px) {
  #partyLaunch {left:auto; right:max(14px,env(safe-area-inset-right)); bottom:calc(76px + env(safe-area-inset-bottom))}
  #partyLaunch .party-chip {padding:5px 15px 5px 5px; font-size:14px; gap:7px}
  #partyLaunch svg {width:34px; height:34px}
  .mz-has-tabbar #partyLaunch {
    left:50%; right:auto; bottom:calc(9px + env(safe-area-inset-bottom)); transform:translateX(-50%);
    z-index:991; border-radius:14px;
  }
  .mz-has-tabbar #partyLaunch .party-chip {
    width:70px; padding:0; flex-direction:column; gap:4px; font-size:11px; font-weight:650;
    color:#ffda98; background:transparent; border:0; box-shadow:none; animation:none !important;
  }
  .mz-has-tabbar #partyLaunch svg {
    width:44px; height:44px; border:2px solid #ffda98; background:linear-gradient(135deg,#473329,#17121a);
    box-shadow:0 0 0 4px #0a0b11,0 -3px 16px #ffbf563d;
  }
  .mz-has-tabbar #partyLaunch .party-chip::after {right:10px; top:-2px; width:12px; height:12px}
  .mz-has-tabbar #partyLaunch.is-launching .party-chip::after {opacity:0}
}
@media (max-width:768px) and (prefers-reduced-motion:no-preference) {
  .mz-has-tabbar #partyLaunch svg, .mz-has-tabbar #partyLaunch .party-chip::after {animation:partyHover 3.6s ease-in-out infinite !important}
  .mz-has-tabbar #partyLaunch.is-launching svg {animation:none !important}
}
@media (max-width:345px) {
  .mz-has-tabbar #partyLaunch .party-chip {font-size:10px}
}
`;
  document.head.appendChild(style);

  const chip = link.firstElementChild;
  const icon = link.querySelector('svg');
  // A service worker can still serve last week's homepage, where the label was a bare
  // text node. Wrap it so the circle never shows up stuck in its open state.
  let label = link.querySelector('.party-label');
  if (!label) {
    label = document.createElement('span');
    label.className = 'party-label';
    [...chip.childNodes].forEach(n => { if (n.nodeType === 3 && n.textContent.trim()) label.append(n.textContent.trim()), n.remove(); });
    chip.append(label);
  }
  link.hidden = false;

  const desktop = matchMedia('(min-width:769px)');
  // The hover pill opens to the label's real width so the spring lands on the text edge.
  function measure() {
    if (!desktop.matches || (document.fonts && document.fonts.status === 'loading')) return;
    const width = label.scrollWidth;
    if (width) link.style.setProperty('--party-w', width + 'px');
  }
  // The width is only used when the desktop button expands. Avoid measuring
  // the entire page synchronously just after inserting the new stylesheet.
  link.addEventListener('pointerenter', measure);
  link.addEventListener('focus', measure);
  if (document.fonts?.addEventListener) document.fonts.addEventListener('loadingdone', () => {
    if (link.matches(':hover,:focus')) measure();
  });

  let timer, flight, layer;
  function reset() {
    clearTimeout(timer);
    if (flight) flight.cancel();
    flight = null;
    if (layer) layer.remove();
    layer = null;
    link.classList.remove('is-launching');
    link.blur();
  }
  // Coming back through the back/forward cache must show the idle circle, not the cover.
  window.addEventListener('pageshow', event => { if (event.persisted) reset(); });

  const COLORS = ['#fff6d8','#ffd27a','#ffb347','#ff8a3d','#e7a6ff','#b98cff','#ffe3a3'];
  const EMOJI = ['\u{1F37F}','\u{1F3AC}','\u{1F389}','\u2B50','\u{1F37F}','\u{1F39F}\uFE0F','\u{1F389}','\u2728'];
  const rand = (a, b) => a + Math.random() * (b - a);

  function piece(css, keyframes, timing) {
    const el = document.createElement('div');
    el.style.cssText = css;
    layer.append(el);
    el.animate(keyframes, Object.assign({fill:'forwards'}, timing));
    return el;
  }

  function launch() {
    // Phones also get low-end-mode, including wide phones in landscape.
    // Reserve the short pulse for TVs and resource-constrained desktops.
    const mobile = !desktop.matches || matchMedia('(hover:none) and (pointer:coarse)').matches;
    const root = document.documentElement;
    if (root.matches('[data-mz-tv="true"]') || (!mobile && root.classList.contains('low-end-mode'))) {
      timer = setTimeout(() => location.assign(link.href), 440);
      flight = chip.animate([
        {transform:'translateY(0)'},
        {transform:'translateY(-38px) scale(1.1)',offset:.65},
        {transform:'translateY(-38px) scale(1.6)',opacity:0}
      ], {duration:420, easing:'ease-out', fill:'forwards'});
      return;
    }
    const NAV = 1200, BLAST = 540;
    // Navigation also works if the browser suspends the animation mid-flight.
    timer = setTimeout(() => location.assign(link.href), NAV);
    const hint = document.createElement('link');
    hint.rel = 'prefetch';
    hint.href = link.href;
    document.head.append(hint);

    link.classList.add('is-launching');
    link.blur();
    // In the phone tab bar only the round icon flies; its caption fades in place.
    const inTabbar = !desktop.matches && document.documentElement.classList.contains('mz-has-tabbar');
    const flyer = inTabbar ? icon : chip;
    const box = icon.getBoundingClientRect();
    let x = box.left + box.width / 2;
    const y0 = box.top + box.height / 2;
    const rise = Math.max(60, Math.min(240, y0 - 120));
    // Drift toward the middle while rising so a blast from a corner stays on screen.
    const drift = Math.max(-150, Math.min(150, innerWidth / 2 - x));
    const y = y0 - rise, x0 = x;
    x += drift;
    const reach = Math.max(.6, Math.min(1, innerWidth / 900));
    const len = Math.hypot(drift, rise), tilt = Math.atan2(drift, rise) * 180 / Math.PI;
    const up = (k, extra) => 'translate('+drift * k+'px,'+(-rise * k)+'px) '+(extra || '');
    const at = (w, h) => 'left:'+(x - w/2)+'px;top:'+(y - h/2)+'px;width:'+w+'px;height:'+h+'px;';

    // 1. Squash, lift off and charge up above the launch point.
    flight = flyer.animate([
      {transform:'none'},
      {transform:'translateY(6px) scale(1.16,.82)', offset:.16, easing:'cubic-bezier(.15,.75,.3,1)'},
      {transform:up(1, 'scale(.9,1.12) rotate('+(drift < 0 ? -8 : 8)+'deg)'), offset:.7, easing:'ease-out'},
      {transform:up(1, 'scale(.74) rotate(-4deg)'), offset:.86, easing:'ease-in'},
      {transform:up(1, 'scale(1.8)'), opacity:0}
    ], {duration:630, fill:'forwards'});

    layer = document.createElement('div');
    layer.className = 'party-blast';
    layer.setAttribute('aria-hidden', 'true');
    document.body.append(layer);

    // 2. Rocket trail and embers between the button and the blast point.
    piece('left:'+(x0 - 4)+'px;top:'+(y0 - len)+'px;width:8px;height:'+len+'px;border-radius:8px;transform-origin:50% 100%;'+
      'background:linear-gradient(to top,#ffd27a00,#ffd27acc 45%,#fff6d8);filter:blur(1px);box-shadow:0 0 14px #ffb347', [
      {opacity:.95, transform:'rotate('+tilt+'deg) scaleY(0)'},
      {opacity:.95, transform:'rotate('+tilt+'deg) scaleY(1)', offset:.6},
      {opacity:0, transform:'rotate('+tilt+'deg) scaleY(1) scaleX(.3)'}
    ], {delay:100, duration:560, easing:'ease-out'});
    for (let i = 0; i < 9; i++) {
      const f = i / 9;
      piece('left:'+(x0 + drift * f + rand(-7, 7) - 3)+'px;top:'+(y0 - rise * f - 3)+'px;width:6px;height:6px;border-radius:50%;'+
        'background:'+COLORS[i % 4]+';box-shadow:0 0 8px #ffb347', [
        {opacity:1, transform:'scale(1)'},
        {opacity:0, transform:'translate('+rand(-16, 16)+'px,'+rand(28, 60)+'px) scale(.2)'}
      ], {delay:100 + 340 * f, duration:520, easing:'ease-in'});
    }

    // 3. The blast: flash, shockwaves, rays, confetti and popcorn.
    piece(at(110, 110)+'border-radius:50%;background:radial-gradient(circle,#fff 0,#fff3c4 22%,#ffc46b 48%,#ff8a3d00 70%)', [
      {opacity:1, transform:'scale(.2)'},
      {opacity:1, transform:'scale(2.6)', offset:.25},
      {opacity:0, transform:'scale(5)'}
    ], {delay:BLAST, duration:520, easing:'ease-out'});
    ['#ffe3a3','#e7a6ff','#ff9f43'].forEach((c, i) => {
      piece(at(80, 80)+'box-sizing:border-box;border-radius:50%;border:3px solid '+c+';box-shadow:0 0 18px '+c+',inset 0 0 12px '+c, [
        {opacity:1, transform:'scale(.3)'},
        {opacity:0, transform:'scale('+(8 + i * 3)+')'}
      ], {delay:BLAST + i * 80, duration:820, easing:'cubic-bezier(.1,.7,.3,1)'});
    });
    for (let i = 0; i < 14; i++) {
      const a = i * (360 / 14) + rand(-6, 6);
      piece(at(4, 90)+'border-radius:4px;background:linear-gradient(#fff6d800,#fff6d8,#ffb347);transform-origin:50% 100%', [
        {opacity:1, transform:'rotate('+a+'deg) translateY(-30px) scaleY(.2)'},
        {opacity:1, transform:'rotate('+a+'deg) translateY(-110px) scaleY(1)', offset:.4},
        {opacity:0, transform:'rotate('+a+'deg) translateY('+(-rand(200, 280) * reach)+'px) scaleY(.4)'}
      ], {delay:BLAST, duration:620, easing:'cubic-bezier(.15,.8,.3,1)'});
    }
    // Keep every effect and the desktop timing with fewer layers on phones.
    const particleCount = mobile ? 32 : 52;
    for (let i = 0; i < particleCount; i++) {
      const kind = i < 8 ? 'emoji' : ['dot','confetti','streak','star'][i % 4];
      const ang = rand(0, Math.PI * 2), dist = rand(150, kind === 'emoji' ? 300 : 440) * reach;
      const dx = Math.cos(ang) * dist, dy = Math.sin(ang) * dist, fall = rand(50, 130);
      const c = COLORS[i % COLORS.length];
      let css, spin = rand(-540, 540), lead = '';
      if (kind === 'emoji') { css = at(34, 34)+'font-size:'+rand(22, 32)+'px;line-height:34px;text-align:center'; spin = rand(-90, 90); }
      else if (kind === 'dot') { const s = rand(6, 12); css = at(s, s)+'border-radius:50%;background:'+c+';box-shadow:0 0 10px '+c; }
      else if (kind === 'confetti') css = at(11, 6)+'border-radius:2px;background:'+c;
      else if (kind === 'streak') { css = at(3, 20)+'border-radius:3px;background:'+c+';box-shadow:0 0 8px '+c; lead = 'rotate('+(ang * 180 / Math.PI + 90)+'deg) '; spin = 0; }
      else css = at(14, 14)+'background:'+c+';clip-path:polygon(50% 0,62% 37%,100% 50%,62% 63%,50% 100%,38% 63%,0 50%,38% 37%)';
      const el = piece(css, [
        {opacity:1, transform:'translate(0,0) '+lead+'rotate(0deg) scale(.3)'},
        {opacity:1, transform:'translate('+dx * .78+'px,'+dy * .78+'px) '+lead+'rotate('+spin * .6+'deg) scale(1)', offset:.42},
        {opacity:0, transform:'translate('+dx+'px,'+(dy + fall)+'px) '+lead+'rotate('+spin+'deg) scale(.6)'}
      ], {delay:BLAST + rand(0, 60), duration:rand(820, 1150), easing:'cubic-bezier(.12,.75,.3,1)'});
      if (kind === 'emoji') el.textContent = EMOJI[i];
    }

    // 4. A gold-rimmed portal swallows the page and hands over to the party lobby.
    const R = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y)) + 40;
    const portal = r => [{clipPath:'circle(0px at '+x+'px '+y+'px)'}, {clipPath:'circle('+r+'px at '+x+'px '+y+'px)'}];
    const rim = piece('background:radial-gradient(circle at '+x+'px '+y+'px,#fff1c9,#ffb347 35%,#d9742a)', [], {});
    rim.className = 'pb-cover';
    rim.animate(portal(R + 60), {delay:BLAST + 160, duration:460, easing:'cubic-bezier(.7,0,.3,1)', fill:'forwards'});
    const cover = piece('background:radial-gradient(circle at '+x+'px '+y+'px,#2b1e14,#06060d 60%)', [], {});
    cover.className = 'pb-cover';
    cover.animate(portal(R), {delay:BLAST + 220, duration:440, easing:'cubic-bezier(.7,0,.3,1)', fill:'forwards'});
    const msg = piece('', [], {});
    msg.className = 'pb-msg';
    msg.textContent = 'Starting your Watch Party\u2026';
    msg.animate([{opacity:0, transform:'translate(-50%,-30%)'}, {opacity:1, transform:'translate(-50%,-50%)'}],
      {delay:BLAST + 500, duration:260, easing:'ease-out', fill:'forwards'});
  }

  link.addEventListener('click', event => {
    if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (!link.animate || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    event.preventDefault();
    if (flight) return;
    launch();
  });
})();
