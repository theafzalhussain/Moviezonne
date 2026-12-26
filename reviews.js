/*  reviews.js: viewer reviews on the title page, above "More Like This".
 *
 *  Loaded at idle after `load` like mz-extras.js, so it costs the first paint
 *  nothing. Its CSS is injected from here for the same reason.
 *
 *  - GET  /api/reviews?type=movie&id=<id>   a title's reviews + rating summary
 *  - POST /api/reviews                      stores one in MongoDB and emails it
 *                                           to the site owner (Brevo)
 *  - POST /api/reviews/helpful  { id }      one "helpful" vote
 *  - POST /api/reviews/report   { id, reason, note }
 *  - WS   /api/reviews/live?type=&id=       new reviews, helpful counts and the
 *                                           number of people on the page, live
 *  Only 4 and 5 star reviews are shown. The server already returns only those,
 *  and this file filters again so nothing lower can ever render.
 *
 *  Plain ES5 like the other idle-loaded files, for older TV browsers. Reads
 *  `currentModalMovie` from moviezone.js, defensively, as mz-extras.js does.
 */
(function () {
  'use strict';
  if (window.__mzReviews) return;
  window.__mzReviews = true;

  /* ── Settings: copy, limits and the lists below are safe to change here ── */
  var CONFIG = {
    minShown: 4,
    pageSize: 6,
    maxTags: 4,
    limits: { name: 40, headline: 100, comment: 2000, note: 300 },
    ratingLabels: ['', 'Poor', 'Fair', 'Good', 'Great', 'Masterpiece'],
    // Keys must match TAGS in review-core.js (reviews.test.js checks).
    tags: [['story', 'Story'], ['acting', 'Acting'], ['direction', 'Direction'], ['music', 'Music'],
      ['visuals', 'Visuals'], ['action', 'Action'], ['emotional', 'Emotional'], ['rewatch', 'Rewatchable']],
    // Keys must match REPORT_REASONS in review-core.js.
    reasons: [['spoiler', 'Unmarked spoilers'], ['offensive', 'Offensive or hateful'], ['spam', 'Spam or advertising'], ['other', 'Something else']],
    sorts: [['newest', 'Newest first'], ['helpful', 'Most helpful'], ['rating', 'Highest rated']]
  };
  var KEYS = { name: 'mz-review-name', voted: 'mz-review-voted', reported: 'mz-review-reported', mine: 'mz-review-mine', draft: 'mz-review-draft:' };
  var TAG_LABEL = {};
  CONFIG.tags.forEach(function (t) { TAG_LABEL[t[0]] = t[1]; });

  var css = [
    '.mz-rev{--rv-gold:var(--gold,#ecc57f);--rv-line:rgba(255,255,255,.08);--rv-text:var(--text,#f0f0fc);--rv-muted:var(--text2,#a0a0c0);--rv-dim:#8a8aa6;',
    'margin-top:3.5rem;padding-top:2.5rem;border-top:1px solid rgba(255,255,255,.07);position:relative;color:var(--rv-text);font-family:Outfit,system-ui,sans-serif}',
    // The display rules below would otherwise beat the hidden attribute.
    '.mz-rev [hidden]{display:none!important}',
    '.mz-rev button,.mz-rev input,.mz-rev select,.mz-rev textarea{font-family:inherit}',
    '.mz-rev button:focus-visible,.mz-rev select:focus-visible,.mz-rev a:focus-visible{outline:2px solid var(--rv-gold);outline-offset:2px}',
    '.mz-rev svg{display:block}',
    '.mz-rev-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}',

    /* header */
    '.mz-rev-head{display:flex;align-items:flex-end;justify-content:space-between;gap:16px 24px;flex-wrap:wrap;margin-bottom:1.6rem}',
    '.mz-rev-head .related-title{display:flex;align-items:center;gap:12px}',
    '.mz-rev-total{display:inline-grid;place-items:center;min-width:30px;height:30px;padding:0 10px;border-radius:999px;background:rgba(236,197,127,.12);border:1px solid rgba(236,197,127,.28);color:var(--rv-gold);font:700 14px/1 Outfit,sans-serif;letter-spacing:0}',
    '.mz-rev-sub{display:flex;align-items:center;flex-wrap:wrap;gap:8px 12px;margin:.55rem 0 0;color:var(--rv-muted);font-size:.92rem}',
    '.mz-rev-live{display:inline-flex;align-items:center;gap:6px;height:24px;padding:0 10px;border-radius:999px;background:rgba(107,227,180,.08);border:1px solid rgba(107,227,180,.3);color:#7be8bd;font-size:.72rem;font-weight:700;letter-spacing:.08em;text-transform:uppercase}',
    '.mz-rev-live i{width:7px;height:7px;border-radius:50%;background:#6be3b4;animation:mzRevPulse 2s infinite}',
    '.mz-rev-viewers{display:inline-flex;align-items:center;gap:6px;color:#bfe9d8;font-size:.86rem;font-weight:500}',
    '.mz-rev-viewers svg{width:15px;height:15px}',

    /* buttons */
    '.mz-rev-btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:44px;padding:0 22px;border-radius:999px;font-size:.95rem;font-weight:700;cursor:pointer;white-space:nowrap;transition:transform .15s,box-shadow .2s,background .2s,border-color .2s}',
    '.mz-rev-btn svg{width:18px;height:18px;flex:none}',
    '.mz-rev-btn.gold{border:0;background:linear-gradient(110deg,#fff1ce,var(--rv-gold));color:#1f1507}',
    '.mz-rev-btn.gold:hover{box-shadow:0 8px 26px rgba(236,197,127,.3);transform:translateY(-1px)}',
    '.mz-rev-btn.ghost{border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.02);color:var(--rv-text)}',
    '.mz-rev-btn.ghost:hover{border-color:rgba(236,197,127,.45);background:rgba(236,197,127,.06)}',
    '.mz-rev-btn.sm{min-height:36px;padding:0 16px;font-size:.86rem}',
    '.mz-rev-btn[disabled]{opacity:.6;cursor:wait;transform:none;box-shadow:none}',
    '.mz-rev-cta[aria-expanded=true]{background:rgba(255,255,255,.06);color:var(--rv-text);box-shadow:inset 0 0 0 1px rgba(255,255,255,.16)}',
    '.mz-rev-icon{display:grid;place-items:center;width:36px;height:36px;padding:0;border-radius:50%;border:0;background:transparent;color:var(--rv-dim);cursor:pointer;transition:background .2s,color .2s}',
    '.mz-rev-icon:hover{background:rgba(255,255,255,.07);color:var(--rv-text)}',
    '.mz-rev-icon svg{width:18px;height:18px}',
    '.mz-rev-icon[disabled]{opacity:.4;cursor:default;background:transparent}',
    '.mz-rev-chip{flex:none;display:inline-flex;align-items:center;gap:6px;height:38px;padding:0 15px;border-radius:999px;border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.03);color:#d8d6e4;font-size:.88rem;font-weight:600;cursor:pointer;transition:background .2s,border-color .2s,color .2s}',
    '.mz-rev-chip:hover{border-color:rgba(236,197,127,.4)}',
    '.mz-rev-chip b{font-weight:600;color:var(--rv-dim)}',
    '.mz-rev-chip svg{width:14px;height:14px;color:var(--rv-gold)}',
    '.mz-rev-chip[aria-pressed=true]{background:#f3dcae;border-color:#f3dcae;color:#1d1406}',
    '.mz-rev-chip[aria-pressed=true] b,.mz-rev-chip[aria-pressed=true] svg{color:rgba(29,20,6,.6)}',
    '.mz-rev-chip.sm{height:32px;padding:0 12px;font-size:.82rem}',

    /* layout */
    '.mz-rev-layout{display:grid;grid-template-columns:minmax(0,1fr);gap:20px}',
    '@media(min-width:1024px){.mz-rev-layout{grid-template-columns:300px minmax(0,1fr);gap:28px;align-items:start}}',

    /* summary */
    '.mz-rev-summary{padding:24px;border-radius:20px;border:1px solid var(--rv-line);background:radial-gradient(120% 80% at 0 0,rgba(236,197,127,.11),transparent 55%),linear-gradient(180deg,#10101e,#0a0a15)}',
    '.mz-rev-summary.is-loading{min-height:250px;background:linear-gradient(100deg,#0d0d1a 30%,#161628 50%,#0d0d1a 70%);background-size:300% 100%;animation:mzRevSk 1.3s linear infinite}',
    '.mz-rev-scorebox{display:flex;align-items:center;gap:18px}',
    '.mz-rev-big{display:flex;align-items:baseline;font:700 3.5rem/1 Outfit,sans-serif;letter-spacing:-.02em;color:#fff}',
    '.mz-rev-big small{margin-left:3px;font-size:1rem;font-weight:600;color:var(--rv-dim);letter-spacing:0}',
    '.mz-rev-meter{position:relative;display:inline-flex;color:rgba(255,255,255,.14)}',
    '.mz-rev-meter .on{position:absolute;top:0;left:0;bottom:0;display:flex;overflow:hidden;color:var(--rv-gold)}',
    '.mz-rev-meter svg{width:20px;height:20px;flex:none}',
    '.mz-rev-basis{margin-top:7px;color:var(--rv-muted);font-size:.85rem;line-height:1.4}',
    '.mz-rev-bars{display:grid;gap:4px;margin-top:20px}',
    '.mz-rev-bar{display:grid;grid-template-columns:46px 1fr 34px;align-items:center;gap:12px;width:calc(100% + 16px);margin:0 -8px;padding:8px;border:0;border-radius:10px;background:transparent;color:var(--rv-muted);font-size:.86rem;font-weight:600;cursor:pointer;text-align:left}',
    '.mz-rev-bar:hover,.mz-rev-bar[aria-pressed=true]{background:rgba(255,255,255,.05);color:var(--rv-text)}',
    '.mz-rev-bar span:first-child{display:inline-flex;align-items:center;gap:4px}',
    '.mz-rev-bar span:first-child svg{width:13px;height:13px;color:var(--rv-gold)}',
    '.mz-rev-track{display:block;height:8px;border-radius:99px;background:rgba(255,255,255,.07);overflow:hidden}',
    '.mz-rev-fill{display:block;height:100%;border-radius:inherit;background:linear-gradient(90deg,#f6d79a,#e0a84d);transition:width .7s cubic-bezier(.2,.8,.2,1)}',
    '.mz-rev-bar b{text-align:right;font-variant-numeric:tabular-nums}',
    '.mz-rev-hl{margin-top:20px;padding-top:18px;border-top:1px solid var(--rv-line)}',
    '.mz-rev-kicker{margin:0 0 10px;font-size:.74rem;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:var(--rv-dim)}',
    '.mz-rev-hlchips{display:flex;flex-wrap:wrap;gap:8px}',
    '.mz-rev-policy{display:flex;gap:9px;margin:18px 0 0;color:var(--rv-dim);font-size:.8rem;line-height:1.55}',
    '.mz-rev-policy svg{flex:none;width:16px;height:16px;margin-top:2px}',
    '.mz-rev-first{display:flex;flex-direction:column;align-items:flex-start;gap:6px}',
    '.mz-rev-first b{font-size:1.15rem}',
    '.mz-rev-first p{margin:0 0 10px;color:var(--rv-muted);font-size:.92rem;line-height:1.5}',
    '.mz-rev-first .mz-rev-meter svg{width:26px;height:26px}',
    '@media(min-width:640px) and (max-width:1023px){.mz-rev-summary.has-data{display:grid;grid-template-columns:minmax(210px,250px) 1fr;gap:6px 36px;align-items:center}',
    '.mz-rev-summary.has-data .mz-rev-bars{margin-top:0}.mz-rev-summary.has-data .mz-rev-hl,.mz-rev-summary.has-data .mz-rev-policy{grid-column:1/-1}}',

    /* toolbar */
    '.mz-rev-toolbar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:16px}',
    '.mz-rev-chips{display:flex;gap:8px;min-width:0;max-width:100%;overflow-x:auto;scrollbar-width:none;-webkit-overflow-scrolling:touch;padding:3px;margin:-3px}',
    '.mz-rev-chips::-webkit-scrollbar{display:none}',
    '.mz-rev-sort{display:inline-flex;align-items:center;gap:10px;color:var(--rv-dim);font-size:.86rem;font-weight:500}',
    '.mz-rev-sort select{-webkit-appearance:none;appearance:none;height:38px;padding:0 38px 0 15px;border-radius:999px;border:1px solid rgba(255,255,255,.12);cursor:pointer;color:var(--rv-text);font-size:.88rem;font-weight:600;',
    'background:#0b0b16 url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 24 24%27 fill=%27none%27 stroke=%27%23ecc57f%27 stroke-width=%272.5%27%3E%3Cpath d=%27m6 9 6 6 6-6%27/%3E%3C/svg%3E") no-repeat right 13px center/14px}',
    '.mz-rev-sort select option{background:#0b0b16;color:#f0f0fc}',

    /* cards */
    '.mz-rev-list{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,330px),1fr));gap:14px}',
    '.mz-rev-card{position:relative;display:flex;flex-direction:column;gap:12px;min-width:0;padding:20px;border-radius:18px;border:1px solid var(--rv-line);',
    'background:linear-gradient(165deg,rgba(255,255,255,.045),rgba(255,255,255,0) 45%),#0d0d1a;transition:border-color .25s,box-shadow .25s}',
    '.mz-rev-card:hover{border-color:rgba(236,197,127,.24);box-shadow:0 18px 44px rgba(0,0,0,.35)}',
    '.mz-rev-card.is-new{border-color:rgba(236,197,127,.55);box-shadow:0 0 0 1px rgba(236,197,127,.2),0 14px 44px rgba(236,197,127,.12);animation:mzRevNew .6s cubic-bezier(.2,.9,.3,1.2)}',
    '.mz-rev-ctop{display:flex;align-items:center;gap:12px;min-width:0}',
    '.mz-rev-av{flex:none;display:grid;place-items:center;width:42px;height:42px;border-radius:50%;color:#140d03;font:700 15px/1 Outfit,sans-serif;letter-spacing:.02em;',
    'background:linear-gradient(135deg,hsl(var(--h,40) 80% 74%),hsl(calc(var(--h,40) + 35) 62% 50%));box-shadow:inset 0 0 0 2px rgba(255,255,255,.2)}',
    '.mz-rev-who{flex:1;min-width:0}',
    '.mz-rev-who b{display:block;font-size:1rem;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.mz-rev-who time{display:block;margin-top:2px;color:var(--rv-dim);font-size:.8rem}',
    '.mz-rev-pill{flex:none;display:inline-flex;align-items:center;gap:5px;height:30px;padding:0 11px;border-radius:999px;background:rgba(236,197,127,.12);border:1px solid rgba(236,197,127,.3);color:#f6dca6;font-size:.95rem;font-weight:700}',
    '.mz-rev-pill svg{width:14px;height:14px;color:var(--rv-gold)}',
    '.mz-rev-pill small{color:rgba(246,220,166,.6);font-size:.75rem;font-weight:600}',
    '.mz-rev-badges{display:flex;flex-wrap:wrap;gap:6px}',
    '.mz-rev-badges:empty{display:none}',
    '.mz-rev-badge{display:inline-flex;align-items:center;gap:5px;height:22px;padding:0 9px;border-radius:6px;font-size:.68rem;font-weight:700;letter-spacing:.06em;text-transform:uppercase}',
    '.mz-rev-badge svg{width:12px;height:12px}',
    '.mz-rev-badge.top{background:rgba(168,85,247,.16);color:#d8c0ff}',
    '.mz-rev-badge.mine{background:rgba(6,182,212,.14);color:#8be6f5}',
    '.mz-rev-badge.new{background:rgba(107,227,180,.12);color:#7be8bd}',
    '.mz-rev-badge.spoil{background:rgba(255,143,130,.12);color:#ffb8ad}',
    '.mz-rev-headline{margin:0;color:#fff;font-size:1.08rem;font-weight:600;line-height:1.4;overflow-wrap:anywhere}',
    '.mz-rev-body{position:relative}',
    '.mz-rev-text{margin:0;color:#d8d6e4;font-size:.97rem;line-height:1.65;white-space:pre-line;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:6;-webkit-box-orient:vertical;overflow:hidden}',
    '.mz-rev-text.open{display:block;-webkit-line-clamp:unset}',
    '.mz-rev-body.is-spoiler{min-height:88px}',
    '.mz-rev-body.is-spoiler .mz-rev-text{filter:blur(7px);-webkit-user-select:none;user-select:none;pointer-events:none}',
    '.mz-rev-reveal{position:absolute;top:0;left:0;right:0;bottom:0;display:flex;align-items:center;justify-content:center;gap:9px;width:100%;border:1px dashed rgba(255,184,173,.4);border-radius:12px;background:rgba(9,9,18,.62);color:#ffd2cb;font-size:.9rem;font-weight:600;cursor:pointer}',
    '.mz-rev-reveal svg{width:18px;height:18px}',
    '.mz-rev-expand{align-self:flex-start;padding:0;border:0;background:none;color:var(--rv-gold);font-size:.88rem;font-weight:600;cursor:pointer}',
    '.mz-rev-tags{display:flex;flex-wrap:wrap;gap:6px;margin:0;padding:0;list-style:none}',
    '.mz-rev-tags li{display:inline-flex;align-items:center;height:26px;padding:0 10px;border-radius:999px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.09);color:#cbc9d8;font-size:.78rem;font-weight:500}',
    '.mz-rev-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:auto;padding-top:12px;border-top:1px solid var(--rv-line)}',
    '.mz-rev-helpful{display:inline-flex;align-items:center;gap:7px;height:36px;padding:0 13px;border-radius:999px;border:1px solid rgba(255,255,255,.12);background:transparent;color:#d8d6e4;font-size:.85rem;font-weight:600;cursor:pointer;transition:background .2s,border-color .2s,color .2s}',
    '.mz-rev-helpful:hover{border-color:rgba(236,197,127,.4)}',
    '.mz-rev-helpful svg{width:16px;height:16px}',
    '.mz-rev-helpful b{font-variant-numeric:tabular-nums}',
    '.mz-rev-helpful[aria-pressed=true]{background:rgba(236,197,127,.13);border-color:rgba(236,197,127,.45);color:#f6dca6}',
    '.mz-rev-helpful[disabled]{cursor:default;opacity:.55}',
    '.mz-rev-helpful.pop svg{animation:mzRevPop .4s ease-out}',
    '.mz-rev-tools{display:flex;gap:2px}',

    /* report */
    '.mz-rev-report{padding:14px;border-radius:14px;background:#08080f;border:1px solid rgba(255,255,255,.09);animation:mzRevIn .2s ease-out}',
    '.mz-rev-report p{margin:0 0 10px;color:#e4e2ee;font-size:.88rem;font-weight:600}',
    '.mz-rev-reasons{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px}',
    '.mz-rev-report textarea{min-height:64px}',
    '.mz-rev-report .mz-rev-btns{justify-content:flex-end;margin-top:10px}',
    '.mz-rev-report .mz-rev-msg{margin:8px 0 0}',
    '.mz-rev-reported{margin:0;color:#7be8bd;font-size:.88rem;font-weight:600}',

    /* composer */
    '.mz-rev-form{margin-bottom:18px;padding:clamp(18px,2.6vw,28px);border-radius:20px;border:1px solid rgba(236,197,127,.26);',
    'background:radial-gradient(100% 70% at 100% 0,rgba(236,197,127,.1),transparent 60%),#0c0c18;animation:mzRevIn .25s ease-out}',
    '.mz-rev-fhead{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:20px}',
    '.mz-rev-fhead h4{margin:0;font-size:1.3rem;font-weight:700}',
    '.mz-rev-fhead p{margin:4px 0 0;color:var(--rv-muted);font-size:.9rem}',
    '.mz-rev-step{position:relative;margin:0 0 18px;padding:0;border:0;min-width:0}',
    '.mz-rev-step legend,.mz-rev-label{display:block;margin:0 0 8px;padding:0;color:#e6e4f0;font-size:.9rem;font-weight:600}',
    '.mz-rev-step legend em,.mz-rev-label em{font-style:normal;font-weight:500;color:var(--rv-dim)}',
    '.mz-rev-pick{display:flex;align-items:center;gap:8px 18px;flex-wrap:wrap}',
    '.mz-rev-stars{display:flex;gap:2px}',
    '.mz-rev-stars label{position:relative;display:grid;place-items:center;width:48px;height:48px;border-radius:12px;cursor:pointer;color:rgba(255,255,255,.17);transition:color .12s,transform .12s;-webkit-tap-highlight-color:transparent}',
    '.mz-rev-stars label svg{width:38px;height:38px}',
    '.mz-rev-stars label.on{color:var(--rv-gold);filter:drop-shadow(0 0 10px rgba(236,197,127,.35))}',
    '.mz-rev-stars label:hover{transform:scale(1.1)}',
    '.mz-rev-stars input{position:absolute;opacity:0;width:1px;height:1px;margin:0}',
    '.mz-rev-stars label:has(input:focus-visible){outline:2px solid var(--rv-gold);outline-offset:1px}',
    '.mz-rev-hint{display:flex;flex-direction:column;gap:2px;color:var(--rv-gold);font-size:1.02rem;font-weight:700}',
    '.mz-rev-hint small{color:var(--rv-dim);font-size:.8rem;font-weight:500}',
    '.mz-rev-hint.idle{color:var(--rv-muted);font-weight:500}',
    '.mz-rev-grid{display:grid;grid-template-columns:1fr 1fr;gap:0 16px}',
    '.mz-rev-field{display:block;margin-bottom:18px;min-width:0}',
    '.mz-rev-input{display:block;width:100%;box-sizing:border-box;padding:12px 14px;border-radius:12px;border:1px solid rgba(255,255,255,.14);background:#06060d;color:#fff;font-size:1rem;line-height:1.5;transition:border-color .2s,box-shadow .2s}',
    '.mz-rev-input::placeholder{color:#62627c}',
    'textarea.mz-rev-input{min-height:140px;resize:vertical}',
    '.mz-rev-input:focus{outline:none;border-color:var(--rv-gold);box-shadow:0 0 0 3px rgba(236,197,127,.15)}',
    '.mz-rev-input[aria-invalid=true]{border-color:#ff8f82;box-shadow:0 0 0 3px rgba(255,143,130,.12)}',
    '.mz-rev-fmeta{display:flex;justify-content:space-between;gap:10px;margin-top:6px;color:var(--rv-dim);font-size:.78rem;font-variant-numeric:tabular-nums}',
    '.mz-rev-fmeta .warn{color:#ffcf8a}',
    '.mz-rev-err{margin:6px 0 0;color:#ffb3a8;font-size:.83rem}',
    '.mz-rev-tagpick{display:flex;flex-wrap:wrap;gap:8px}',
    '.mz-rev-switch{position:relative;display:inline-flex;align-items:center;gap:12px;margin-bottom:20px;color:#e6e4f0;font-size:.92rem;cursor:pointer}',
    '.mz-rev-switch input{position:absolute;opacity:0;width:1px;height:1px;margin:0}',
    '.mz-rev-track2{position:relative;flex:none;width:44px;height:26px;border-radius:99px;background:rgba(255,255,255,.15);transition:background .2s}',
    '.mz-rev-track2:after{content:"";position:absolute;top:3px;left:3px;width:20px;height:20px;border-radius:50%;background:#fff;transition:transform .2s}',
    '.mz-rev-switch input:checked+.mz-rev-track2{background:#e0a84d}',
    '.mz-rev-switch input:checked+.mz-rev-track2:after{transform:translateX(18px)}',
    '.mz-rev-switch input:focus-visible+.mz-rev-track2{outline:2px solid var(--rv-gold);outline-offset:2px}',
    '.mz-rev-hp{position:absolute!important;left:-9999px!important;width:1px;height:1px;opacity:0}',
    '.mz-rev-msg{margin:0 0 14px;color:#ffb3a8;font-size:.9rem}',
    '.mz-rev-msg:empty{display:none}',
    '.mz-rev-ffoot{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;padding-top:18px;border-top:1px solid var(--rv-line)}',
    '.mz-rev-note{display:flex;gap:8px;max-width:460px;margin:0;color:var(--rv-dim);font-size:.8rem;line-height:1.5}',
    '.mz-rev-note svg{flex:none;width:16px;height:16px;margin-top:1px}',
    '.mz-rev-btns{display:flex;gap:10px}',

    /* success */
    '.mz-rev-done{display:flex;align-items:center;gap:16px;margin-bottom:18px;padding:18px 20px;border-radius:18px;border:1px solid rgba(107,227,180,.3);background:linear-gradient(120deg,rgba(107,227,180,.11),rgba(107,227,180,.02));animation:mzRevIn .3s ease-out}',
    '.mz-rev-done .ok{flex:none;display:grid;place-items:center;width:44px;height:44px;border-radius:50%;background:#6be3b4;color:#05140d}',
    '.mz-rev-done .ok svg{width:22px;height:22px}',
    '.mz-rev-done div{flex:1;min-width:0}',
    '.mz-rev-done b{display:block;font-size:1.02rem}',
    '.mz-rev-done p{margin:3px 0 0;color:var(--rv-muted);font-size:.9rem;line-height:1.45}',

    /* states */
    '.mz-rev-empty{grid-column:1/-1;display:flex;flex-direction:column;align-items:center;gap:10px;padding:44px 20px;border-radius:18px;border:1px dashed rgba(255,255,255,.13);background:rgba(255,255,255,.015);text-align:center}',
    '.mz-rev-empty .art{display:flex;gap:4px;color:rgba(236,197,127,.55)}',
    '.mz-rev-empty .art svg{width:26px;height:26px}',
    '.mz-rev-empty b{font-size:1.12rem}',
    '.mz-rev-empty p{max-width:400px;margin:0 0 6px;color:var(--rv-muted);line-height:1.5}',
    '.mz-rev-skel{height:200px;border-radius:18px;background:linear-gradient(100deg,#0d0d1a 30%,#161628 50%,#0d0d1a 70%);background-size:300% 100%;animation:mzRevSk 1.3s linear infinite}',
    '.mz-rev-showmore{display:flex;margin:20px auto 0}',
    '.mz-rev-cap{margin:12px 0 0;text-align:center;color:var(--rv-dim);font-size:.82rem}',

    '@keyframes mzRevPulse{0%{box-shadow:0 0 0 0 rgba(107,227,180,.6)}70%{box-shadow:0 0 0 6px rgba(107,227,180,0)}100%{box-shadow:0 0 0 0 rgba(107,227,180,0)}}',
    '@keyframes mzRevNew{from{opacity:0;transform:translateY(-10px) scale(.97)}}',
    '@keyframes mzRevIn{from{opacity:0;transform:translateY(6px)}}',
    '@keyframes mzRevSk{to{background-position:-150% 0}}',
    '@keyframes mzRevPop{50%{transform:scale(1.35) rotate(-12deg)}}',

    '@media(max-width:639px){.mz-rev{margin-top:2.4rem;padding-top:1.8rem}.mz-rev-head{flex-direction:column;align-items:stretch;margin-bottom:1.2rem}',
    '.mz-rev-cta{width:100%}.mz-rev-summary{padding:18px}.mz-rev-big{font-size:2.9rem}.mz-rev-card{padding:16px}',
    '.mz-rev-toolbar{flex-direction:column;align-items:stretch}.mz-rev-sort{justify-content:space-between}.mz-rev-sort select{flex:1;max-width:220px}',
    '.mz-rev-grid{grid-template-columns:1fr}.mz-rev-pick{flex-direction:column;align-items:flex-start}',
    '.mz-rev-stars{width:100%;max-width:300px}.mz-rev-stars label{flex:1 1 0;min-width:0;width:auto;max-width:58px;height:52px}.mz-rev-stars label svg{width:min(40px,100%);height:auto}',
    '.mz-rev-input{font-size:16px}.mz-rev-ffoot .mz-rev-btns{flex-direction:column-reverse;width:100%}.mz-rev-ffoot .mz-rev-btns .mz-rev-btn{width:100%}',
    '.mz-rev-done{flex-wrap:wrap}.mz-rev-done .mz-rev-btn{width:100%}}',
    '@media(max-width:380px){.mz-rev-helpful span{display:none}.mz-rev-av{width:38px;height:38px;font-size:14px}.mz-rev-pill{padding:0 9px}}',
    '@media(prefers-reduced-motion:reduce){.mz-rev *,.mz-rev{animation:none!important;transition:none!important}}'
  ].join('');
  var style = document.createElement('style');
  style.id = 'mz-reviews-css';
  style.textContent = css;
  document.head.appendChild(style);

  /* ── Icons (static markup only; user text is always set with textContent) ── */
  var STAR_PATH = 'M12 2.6l2.9 6 6.5.9-4.7 4.6 1.1 6.5L12 17.5l-5.8 3.1 1.1-6.5-4.7-4.6 6.5-.9z';
  function star() { return '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" d="' + STAR_PATH + '"/></svg>'; }
  function stroke(paths, width) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="' + (width || 2) +
      '" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + paths + '</svg>';
  }
  var ICON = {
    pen: stroke('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>'),
    thumb: stroke('<path d="M7 10v11"/><path d="M15 5.9 14 10h5.8a2 2 0 0 1 2 2.3l-1.4 7A2 2 0 0 1 18.4 21H7V10l4-8a3 3 0 0 1 3 3.9z"/>'),
    share: stroke('<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.6 13.5 6.8 4M15.4 6.5l-6.8 4"/>'),
    flag: stroke('<path d="M4 22V4"/><path d="M4 4h13l-2.5 4.5L17 13H4"/>'),
    check: stroke('<path d="M20 6 9 17l-5-5"/>', 3),
    close: stroke('<path d="M18 6 6 18M6 6l12 12"/>'),
    eye: stroke('<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>'),
    info: stroke('<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>'),
    users: stroke('<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/>'),
    award: stroke('<circle cx="12" cy="8" r="6"/><path d="M15.5 13 17 22l-5-3-5 3 1.5-9"/>'),
    alert: stroke('<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>')
  };
  function stars(n) { var s = ''; for (var i = 0; i < n; i++) s += star(); return s; }

  /* ── Small helpers ── */
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function chars(s) { return Array.from(s).length; }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }
  function readList(key) {
    try { var v = JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; }
  }
  function inList(key, id) { return readList(key).indexOf(id) !== -1; }
  function addToList(key, id) {
    var list = readList(key).filter(function (x) { return x !== id; });
    list.push(id);
    try { localStorage.setItem(key, JSON.stringify(list.slice(-400))); } catch (e) {}
  }
  function dropFromList(key, id) {
    try { localStorage.setItem(key, JSON.stringify(readList(key).filter(function (x) { return x !== id; }))); } catch (e) {}
  }
  function ago(iso) {
    var t = Date.parse(iso);
    if (!t) return '';
    var s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return 'Just now';
    if (s < 3600) return Math.floor(s / 60) + ' min ago';
    if (s < 86400) return plural(Math.floor(s / 3600), 'hour', 'hours') + ' ago';
    if (s < 86400 * 7) return plural(Math.floor(s / 86400), 'day', 'days') + ' ago';
    return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  }
  function fullDate(iso) {
    var d = new Date(iso);
    if (isNaN(d)) return '';
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' }) + ', ' +
      d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }
  function hue(text) {
    var h = 0;
    for (var i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) % 360;
    return h;
  }
  function initials(name) {
    var parts = String(name || '').trim().split(/\s+/);
    var a = Array.from(parts[0] || '?')[0] || '?';
    var b = parts.length > 1 ? Array.from(parts[parts.length - 1])[0] : '';
    return (a + (b || '')).toUpperCase();
  }
  function round1(n) { return Math.round(n * 10) / 10; }
  function announce(text) {
    if (!dom.sr) return;
    dom.sr.textContent = '';
    setTimeout(function () { dom.sr.textContent = text; }, 30);
  }
  function toast(text) {
    if (typeof showToast === 'function') showToast(text); // eslint-disable-line no-undef
    announce(text);
  }
  function post(path, body) {
    return fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body)
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) { return { ok: res.ok, status: res.status, data: data }; });
    });
  }

  /* ── State ── */
  var state = {
    key: '', title: null, reviews: [], stats: null, status: 'idle',
    filter: 'all', sort: 'newest', shown: CONFIG.pageSize,
    ws: null, retry: 0, timer: 0, ping: 0, viewers: 0,
    rating: 0, tags: [], busy: false, fresh: {}, draftTimer: 0, doneTimer: 0
  };
  var cards = {};
  var dom = {};
  var section = null;

  function openTitle() {
    var overlay = document.getElementById('modal-overlay');
    if (!overlay || !overlay.classList.contains('open')) return null;
    var m = (typeof currentModalMovie !== 'undefined') ? currentModalMovie : null; // eslint-disable-line no-undef
    if (!m || !m.id) return null;
    var id = parseInt(m.id, 10);
    if (!(id > 0)) return null;
    var type = (m.media_type === 'tv' || (!m.title && m.name)) ? 'tv' : 'movie';
    return { id: id, type: type, name: m.title || m.name || '' };
  }

  /* ── Build ── */
  function build() {
    section = el('section', 'mz-rev');
    section.id = 'mzReviews';
    section.setAttribute('aria-labelledby', 'mzRevTitle');
    var starInputs = [1, 2, 3, 4, 5].map(function (n) {
      var label = CONFIG.ratingLabels[n];
      return '<label title="' + label + '"><input type="radio" name="rating" value="' + n + '" aria-label="' +
        n + ' star' + (n > 1 ? 's' : '') + ', ' + label + '">' + star() + '</label>';
    }).join('');
    var tagButtons = CONFIG.tags.map(function (t) {
      return '<button type="button" class="mz-rev-chip sm" data-tag="' + t[0] + '" aria-pressed="false">' + t[1] + '</button>';
    }).join('');
    var sortOptions = CONFIG.sorts.map(function (s) { return '<option value="' + s[0] + '">' + s[1] + '</option>'; }).join('');
    var L = CONFIG.limits;
    section.innerHTML =
      '<header class="mz-rev-head"><div>' +
        '<h3 class="related-title" id="mzRevTitle">User Reviews <span class="mz-rev-total" hidden></span></h3>' +
        '<p class="mz-rev-sub"><span class="mz-rev-live" hidden><i aria-hidden="true"></i>Live</span>' +
        '<span class="mz-rev-viewers" hidden></span><span>Top-rated reviews from MovieZone viewers</span></p>' +
      '</div><button type="button" class="mz-rev-btn gold mz-rev-cta" data-act="compose" aria-expanded="false" aria-controls="mzRevForm">' +
        ICON.pen + '<span>Write a review</span></button></header>' +
      '<div class="mz-rev-layout">' +
        '<aside class="mz-rev-summary" aria-label="Rating summary"></aside>' +
        '<div class="mz-rev-main">' +
          '<div class="mz-rev-done" role="status" hidden><span class="ok">' + ICON.check + '</span><div><b></b><p></p></div>' +
            '<button type="button" class="mz-rev-btn ghost sm" data-act="done">Done</button></div>' +
          '<form class="mz-rev-form" id="mzRevForm" hidden novalidate>' +
            '<div class="mz-rev-fhead"><div><h4>Rate &amp; review</h4><p class="mz-rev-ftitle"></p></div>' +
              '<button type="button" class="mz-rev-icon" data-act="close" aria-label="Close the review form">' + ICON.close + '</button></div>' +
            '<fieldset class="mz-rev-step"><legend>Your rating <em>(required)</em></legend>' +
              '<div class="mz-rev-pick"><div class="mz-rev-stars">' + starInputs + '</div>' +
              '<span class="mz-rev-hint idle" aria-live="polite"><span>Select a rating</span><small></small></span></div>' +
              '<p class="mz-rev-err" data-err="rating" hidden></p></fieldset>' +
            '<div class="mz-rev-grid">' +
              '<div class="mz-rev-field"><label class="mz-rev-label" for="mzRevName">Your name</label>' +
                '<input class="mz-rev-input" id="mzRevName" name="name" maxlength="' + L.name + '" autocomplete="nickname" placeholder="Shown with your review">' +
                '<p class="mz-rev-err" data-err="name" hidden></p></div>' +
              '<div class="mz-rev-field"><label class="mz-rev-label" for="mzRevHeadline">Headline <em>(optional)</em></label>' +
                '<input class="mz-rev-input" id="mzRevHeadline" name="headline" maxlength="' + L.headline + '" placeholder="Sum it up in one line">' +
                '<p class="mz-rev-err" data-err="headline" hidden></p></div>' +
            '</div>' +
            '<div class="mz-rev-field"><label class="mz-rev-label" for="mzRevComment">Your review</label>' +
              '<textarea class="mz-rev-input" id="mzRevComment" name="comment" maxlength="' + L.comment + '" rows="5" placeholder="What worked for you? The story, the performances, the music..."></textarea>' +
              '<div class="mz-rev-fmeta"><span class="mz-rev-draft"></span><span class="mz-rev-chars">0 / ' + L.comment + '</span></div>' +
              '<p class="mz-rev-err" data-err="comment" hidden></p></div>' +
            '<fieldset class="mz-rev-step"><legend>What stood out? <em>(up to ' + CONFIG.maxTags + ')</em></legend>' +
              '<div class="mz-rev-tagpick">' + tagButtons + '</div></fieldset>' +
            '<label class="mz-rev-switch"><input type="checkbox" name="spoiler"><span class="mz-rev-track2" aria-hidden="true"></span><span>My review contains spoilers</span></label>' +
            '<input class="mz-rev-hp" name="website" tabindex="-1" autocomplete="off" aria-hidden="true">' +
            '<p class="mz-rev-msg" role="alert"></p>' +
            '<div class="mz-rev-ffoot"><p class="mz-rev-note">' + ICON.info +
              '<span>4★ and 5★ reviews are published on this page. Every review is read by the MovieZone team.</span></p>' +
              '<div class="mz-rev-btns"><button type="button" class="mz-rev-btn ghost" data-act="close">Cancel</button>' +
              '<button type="submit" class="mz-rev-btn gold mz-rev-submit">Post review</button></div></div>' +
          '</form>' +
          '<div class="mz-rev-toolbar" hidden><div class="mz-rev-chips" role="group" aria-label="Filter reviews"></div>' +
            '<label class="mz-rev-sort"><span>Sort by</span><select>' + sortOptions + '</select></label></div>' +
          '<div class="mz-rev-list"></div>' +
          '<button type="button" class="mz-rev-btn ghost mz-rev-showmore" data-act="more" hidden></button>' +
          '<p class="mz-rev-cap" hidden></p>' +
        '</div>' +
      '</div>' +
      '<div class="mz-rev-sr" aria-live="polite"></div>';

    function q(s) { return section.querySelector(s); }
    dom = {
      total: q('.mz-rev-total'), live: q('.mz-rev-live'), viewers: q('.mz-rev-viewers'), cta: q('.mz-rev-cta'),
      summary: q('.mz-rev-summary'), done: q('.mz-rev-done'), form: q('form'), ftitle: q('.mz-rev-ftitle'),
      hint: q('.mz-rev-hint'), chars: q('.mz-rev-chars'), draft: q('.mz-rev-draft'), msg: q('.mz-rev-msg'),
      submit: q('.mz-rev-submit'), toolbar: q('.mz-rev-toolbar'), chips: q('.mz-rev-chips'), sort: q('select'),
      list: q('.mz-rev-list'), more: q('.mz-rev-showmore'), cap: q('.mz-rev-cap'), sr: q('.mz-rev-sr'),
      starLabels: Array.prototype.slice.call(section.querySelectorAll('.mz-rev-stars label'))
    };

    section.addEventListener('click', onClick);
    dom.sort.addEventListener('change', function () { state.sort = dom.sort.value; state.shown = CONFIG.pageSize; render(); });
    dom.starLabels.forEach(function (label, i) {
      label.addEventListener('mouseenter', function () { paintStars(i + 1); });
      label.addEventListener('mouseleave', function () { paintStars(state.rating); });
    });
    var form = dom.form;
    form.addEventListener('change', function (e) {
      if (e.target.name === 'rating') {
        setRating(Number(e.target.value));
        saveDraft();
      } else if (e.target.name === 'spoiler') saveDraft();
    });
    form.addEventListener('input', function (e) {
      var name = e.target.name;
      if (name === 'comment') updateCount();
      if (name === 'name' || name === 'comment' || name === 'headline') {
        e.target.removeAttribute('aria-invalid');
        fieldError(name, '');
      }
      if (name === 'comment' || name === 'headline') saveDraft();
    });
    form.addEventListener('submit', submit);
    // Escape or a TV Back press inside the form closes the form, not the whole title.
    form.addEventListener('keydown', function (e) {
      var k = e.key, code = e.keyCode || e.which;
      if (k === 'Escape' || k === 'BrowserBack' || k === 'GoBack' || k === 'XF86Back' || code === 27 || code === 4 || code === 10009 || code === 461) {
        e.preventDefault();
        e.stopPropagation();
        toggleForm(false);
        try { dom.cta.focus({ preventScroll: true }); } catch (err) {}
      }
    });
    try { form.elements.name.value = localStorage.getItem(KEYS.name) || ''; } catch (e) {}
  }

  function place() {
    var related = document.getElementById('relatedMoviesSection');
    var parent = related && related.parentNode;
    if (!parent) return false;
    if (!section) build();
    if (section.nextSibling !== related) parent.insertBefore(section, related);
    return true;
  }

  /* ── Clicks ── */
  function onClick(e) {
    var target = e.target.closest ? e.target.closest('[data-act],[data-filter],[data-tag],[data-reason]') : null;
    if (!target || !section.contains(target)) return;
    if (target.hasAttribute('data-filter')) return setFilter(target.getAttribute('data-filter'));
    if (target.hasAttribute('data-tag')) return toggleTag(target);
    var card = target.closest('.mz-rev-card');
    var review = card ? find(card.__rid) : null;
    if (target.hasAttribute('data-reason')) return pickReason(card, target);
    switch (target.getAttribute('data-act')) {
      case 'compose': return toggleForm(target === dom.cta ? dom.form.hidden : true);
      case 'close': return toggleForm(false);
      case 'done': return hideDone();
      case 'more': state.shown += CONFIG.pageSize; return render();
      case 'retry': return state.title && load(state.title, state.key);
      case 'helpful': return review && helpful(review, card);
      case 'share': return review && share(review);
      case 'report': return review && openReport(review, card);
      case 'report-cancel': return closeReport(card);
      case 'report-send': return review && sendReport(review, card);
      case 'reveal': return reveal(card);
      case 'expand': return expand(card, target);
    }
  }

  function find(id) {
    for (var i = 0; i < state.reviews.length; i++) if (state.reviews[i].id === id) return state.reviews[i];
    return null;
  }

  function setFilter(value) {
    state.filter = state.filter === value && value !== 'all' ? 'all' : value;
    state.shown = CONFIG.pageSize;
    render();
    if (dom.toolbar && !dom.toolbar.hidden && window.innerWidth < 1024) {
      try { dom.toolbar.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (err) {}
    }
  }

  /* ── Stats ── */
  function computeStats(list) {
    var s = { count: 0, average: 0, breakdown: { 5: 0, 4: 0 }, tags: [] };
    var tagCount = {};
    list.forEach(function (r) {
      if (r.rating !== 5 && r.rating !== 4) return;
      s.breakdown[r.rating]++;
      (r.tags || []).forEach(function (t) { tagCount[t] = (tagCount[t] || 0) + 1; });
    });
    s.count = s.breakdown[5] + s.breakdown[4];
    s.average = s.count ? round1((5 * s.breakdown[5] + 4 * s.breakdown[4]) / s.count) : 0;
    s.tags = Object.keys(tagCount).map(function (t) { return { tag: t, count: tagCount[t] }; })
      .sort(function (a, b) { return b.count - a.count || (a.tag < b.tag ? -1 : 1); });
    return s;
  }
  function bumpStats(r) {
    var s = state.stats;
    if (!s) return;
    s.breakdown[r.rating] = (s.breakdown[r.rating] || 0) + 1;
    s.count = (s.breakdown[5] || 0) + (s.breakdown[4] || 0);
    s.average = round1((5 * (s.breakdown[5] || 0) + 4 * (s.breakdown[4] || 0)) / s.count);
    (r.tags || []).forEach(function (t) {
      var hit = null;
      s.tags.forEach(function (x) { if (x.tag === t) hit = x; });
      if (hit) hit.count++;
      else s.tags.push({ tag: t, count: 1 });
    });
    s.tags.sort(function (a, b) { return b.count - a.count; });
  }

  /* ── Rendering ── */
  function publicReviews() {
    return state.reviews.filter(function (r) { return r.rating >= CONFIG.minShown; });
  }

  function visibleReviews() {
    var f = state.filter;
    var list = publicReviews().filter(function (r) {
      if (f === '5' || f === '4') return String(r.rating) === f;
      if (f === 'nospoiler') return !r.spoiler;
      if (f.indexOf('tag:') === 0) return (r.tags || []).indexOf(f.slice(4)) !== -1;
      return true;
    });
    var newest = function (a, b) { return Date.parse(b.createdAt) - Date.parse(a.createdAt); };
    var by = {
      newest: newest,
      helpful: function (a, b) { return (b.helpful || 0) - (a.helpful || 0) || newest(a, b); },
      rating: function (a, b) { return b.rating - a.rating || (b.helpful || 0) - (a.helpful || 0) || newest(a, b); }
    };
    return list.sort(by[state.sort] || newest);
  }

  // The single most helpful review gets a badge, once it has at least two votes.
  function topReviewId() {
    var top = null;
    publicReviews().forEach(function (r) { if ((r.helpful || 0) >= 2 && (!top || r.helpful > top.helpful)) top = r; });
    return top ? top.id : '';
  }

  function render() {
    if (!section) return;
    var stats = state.stats || computeStats(state.reviews);
    dom.total.hidden = !stats.count;
    dom.total.textContent = stats.count;
    renderSummary(stats);
    renderChips(stats);

    var all = publicReviews();
    dom.toolbar.hidden = !all.length;
    dom.cap.hidden = true;
    if (!all.length) {
      dom.more.hidden = true;
      if (state.status === 'loading') return showSkeleton();
      if (state.status === 'error') return showMessage('Reviews could not load right now.', 'Check your connection, or write one anyway.', 'Try again', 'retry');
      var name = state.title && state.title.name;
      return showMessage('No reviews yet', 'Be the first to share what you thought' + (name ? ' of ' + name : '') + '.', 'Write the first review', 'compose');
    }
    var visible = visibleReviews();
    if (!visible.length) {
      dom.more.hidden = true;
      return showMessage('No reviews match this filter', 'Try another filter, or see every review.', 'Show all reviews', 'all');
    }
    var top = topReviewId();
    var nodes = visible.slice(0, state.shown).map(function (r) { return cardFor(r, top); });
    syncList(nodes);
    var rest = visible.length - state.shown;
    dom.more.hidden = rest <= 0;
    dom.more.textContent = 'Show more reviews (' + Math.max(rest, 0) + ')';
    if (stats.count > state.reviews.length && state.filter === 'all') {
      dom.cap.hidden = false;
      dom.cap.textContent = 'Showing the latest ' + state.reviews.length + ' of ' + stats.count + ' reviews.';
    }
  }

  function renderSummary(s) {
    var box = dom.summary;
    clear(box);
    box.className = 'mz-rev-summary';
    if (state.status === 'loading' && !s.count) {
      box.className += ' is-loading';
      box.setAttribute('aria-busy', 'true');
      return;
    }
    box.removeAttribute('aria-busy');
    if (!s.count) {
      var first = el('div', 'mz-rev-first');
      var meter = el('span', 'mz-rev-meter');
      meter.innerHTML = stars(5);
      first.appendChild(meter);
      first.appendChild(el('b', '', 'No ratings yet'));
      first.appendChild(el('p', '', 'Reviews from MovieZone viewers appear here, with the rating breakdown and what people loved.'));
      var go = el('button', 'mz-rev-btn ghost sm');
      go.type = 'button';
      go.setAttribute('data-act', 'compose');
      go.innerHTML = ICON.pen;
      go.appendChild(el('span', '', 'Rate this title'));
      first.appendChild(go);
      box.appendChild(first);
      return;
    }
    box.className += ' has-data';
    var head = el('div');
    var score = el('div', 'mz-rev-scorebox');
    var big = el('div', 'mz-rev-big', s.average.toFixed(1));
    big.appendChild(el('small', '', '/5'));
    var side = el('div');
    var meterOn = el('span', 'mz-rev-meter');
    meterOn.setAttribute('role', 'img');
    meterOn.setAttribute('aria-label', 'Average ' + s.average.toFixed(1) + ' out of 5 stars');
    meterOn.innerHTML = stars(5) + '<span class="on" style="width:' + Math.round((s.average / 5) * 100) + '%">' + stars(5) + '</span>';
    side.appendChild(meterOn);
    side.appendChild(el('div', 'mz-rev-basis', 'Average of ' + plural(s.count, 'published review', 'published reviews')));
    score.appendChild(big);
    score.appendChild(side);
    head.appendChild(score);
    box.appendChild(head);

    var bars = el('div', 'mz-rev-bars');
    [5, 4].forEach(function (n) {
      var count = s.breakdown[n] || 0;
      var pct = s.count ? Math.round((count / s.count) * 100) : 0;
      var bar = el('button', 'mz-rev-bar');
      bar.type = 'button';
      bar.setAttribute('data-filter', String(n));
      bar.setAttribute('aria-pressed', String(state.filter === String(n)));
      bar.setAttribute('aria-label', n + ' stars: ' + plural(count, 'review', 'reviews') + ', ' + pct + '%. Show only these.');
      bar.innerHTML = '<span>' + n + star() + '</span><span class="mz-rev-track"><span class="mz-rev-fill" style="width:' + pct + '%"></span></span>';
      bar.appendChild(el('b', '', count));
      bars.appendChild(bar);
    });
    box.appendChild(bars);

    if (s.tags && s.tags.length) {
      var hl = el('div', 'mz-rev-hl');
      hl.appendChild(el('p', 'mz-rev-kicker', 'Viewers highlight'));
      var chips = el('div', 'mz-rev-hlchips');
      s.tags.slice(0, 6).forEach(function (t) {
        if (!TAG_LABEL[t.tag]) return;
        var chip = el('button', 'mz-rev-chip sm', TAG_LABEL[t.tag] + ' ');
        chip.type = 'button';
        chip.setAttribute('data-filter', 'tag:' + t.tag);
        chip.setAttribute('aria-pressed', String(state.filter === 'tag:' + t.tag));
        chip.appendChild(el('b', '', t.count));
        chips.appendChild(chip);
      });
      hl.appendChild(chips);
      box.appendChild(hl);
    }
    var policy = el('p', 'mz-rev-policy');
    policy.innerHTML = ICON.info;
    policy.appendChild(el('span', '', 'Only 4★ and 5★ reviews are published. Every review is read by the MovieZone team.'));
    box.appendChild(policy);
  }

  function renderChips(s) {
    var list = publicReviews();
    var spoilerFree = list.filter(function (r) { return !r.spoiler; }).length;
    var defs = [['all', 'All', s.count], ['5', '5', s.breakdown[5] || 0], ['4', '4', s.breakdown[4] || 0]];
    if (spoilerFree && spoilerFree < list.length) defs.push(['nospoiler', 'Spoiler-free', spoilerFree]);
    if (state.filter.indexOf('tag:') === 0) defs.push([state.filter, TAG_LABEL[state.filter.slice(4)] || 'Tag', null]);
    clear(dom.chips);
    defs.forEach(function (d) {
      var chip = el('button', 'mz-rev-chip');
      chip.type = 'button';
      chip.setAttribute('data-filter', d[0]);
      chip.setAttribute('aria-pressed', String(state.filter === d[0]));
      if (d[0] === '5' || d[0] === '4') {
        chip.appendChild(document.createTextNode(d[1]));
        chip.insertAdjacentHTML('beforeend', star());
        chip.setAttribute('aria-label', d[1] + ' star reviews, ' + d[2]);
      } else {
        chip.appendChild(document.createTextNode(d[1]));
      }
      if (d[2] !== null) chip.appendChild(el('b', '', d[2]));
      else chip.insertAdjacentHTML('beforeend', ICON.close);
      dom.chips.appendChild(chip);
    });
  }

  function showSkeleton() {
    clear(dom.list);
    for (var i = 0; i < 2; i++) dom.list.appendChild(el('div', 'mz-rev-skel'));
  }

  function showMessage(title, text, action, act) {
    clear(dom.list);
    var box = el('div', 'mz-rev-empty');
    var art = el('span', 'art');
    art.innerHTML = stars(act === 'retry' ? 0 : 5) || ICON.alert;
    box.appendChild(art);
    box.appendChild(el('b', '', title));
    box.appendChild(el('p', '', text));
    var btn = el('button', 'mz-rev-btn ' + (act === 'compose' ? 'gold' : 'ghost') + ' sm');
    btn.type = 'button';
    if (act === 'all') btn.setAttribute('data-filter', 'all');
    else btn.setAttribute('data-act', act);
    if (act === 'compose') btn.innerHTML = ICON.pen;
    btn.appendChild(el('span', '', action));
    box.appendChild(btn);
    dom.list.appendChild(box);
  }

  // Moves only what changed, so an open report form or a revealed spoiler
  // survives a live update.
  function syncList(nodes) {
    var list = dom.list;
    Array.prototype.slice.call(list.children).forEach(function (child) {
      if (nodes.indexOf(child) === -1) list.removeChild(child);
    });
    for (var i = 0; i < nodes.length; i++) {
      if (list.children[i] !== nodes[i]) list.insertBefore(nodes[i], list.children[i] || null);
    }
    nodes.forEach(measure);
  }

  /* ── Cards ── */
  function cardFor(r, topId) {
    var c = cards[r.id];
    if (!c) {
      c = createCard(r);
      cards[r.id] = c;
    }
    updateCard(c, r, topId);
    return c;
  }

  function createCard(r) {
    var c = el('article', 'mz-rev-card');
    c.__rid = r.id;
    c.setAttribute('aria-label', 'Review by ' + r.name + ', ' + r.rating + ' out of 5 stars');

    var top = el('div', 'mz-rev-ctop');
    var av = el('span', 'mz-rev-av', initials(r.name));
    av.style.setProperty('--h', hue(r.name));
    av.setAttribute('aria-hidden', 'true');
    var who = el('div', 'mz-rev-who');
    who.appendChild(el('b', '', r.name));
    var time = el('time');
    time.dateTime = r.createdAt;
    time.title = fullDate(r.createdAt);
    time.textContent = ago(r.createdAt);
    who.appendChild(time);
    var pill = el('span', 'mz-rev-pill');
    pill.setAttribute('role', 'img');
    pill.setAttribute('aria-label', r.rating + ' out of 5 stars, ' + CONFIG.ratingLabels[r.rating]);
    pill.title = CONFIG.ratingLabels[r.rating];
    pill.innerHTML = star();
    pill.appendChild(document.createTextNode(String(r.rating)));
    pill.appendChild(el('small', '', '/5'));
    top.appendChild(av);
    top.appendChild(who);
    top.appendChild(pill);
    c.appendChild(top);

    c.__badges = el('div', 'mz-rev-badges');
    c.appendChild(c.__badges);
    if (r.headline) c.appendChild(el('h4', 'mz-rev-headline', r.headline));

    var body = el('div', 'mz-rev-body');
    var text = el('p', 'mz-rev-text', r.comment);
    body.appendChild(text);
    if (r.spoiler) {
      body.className += ' is-spoiler';
      text.setAttribute('aria-hidden', 'true');
      var veil = el('button', 'mz-rev-reveal');
      veil.type = 'button';
      veil.setAttribute('data-act', 'reveal');
      veil.innerHTML = ICON.eye;
      veil.appendChild(el('span', '', 'Contains spoilers. Show review'));
      body.appendChild(veil);
    }
    c.appendChild(body);
    c.__text = text;
    var more = el('button', 'mz-rev-expand', 'Read more');
    more.type = 'button';
    more.hidden = true;
    more.setAttribute('data-act', 'expand');
    c.appendChild(more);
    c.__expand = more;

    if (r.tags && r.tags.length) {
      var tags = el('ul', 'mz-rev-tags');
      tags.setAttribute('aria-label', 'Highlights');
      r.tags.forEach(function (t) { if (TAG_LABEL[t]) tags.appendChild(el('li', '', TAG_LABEL[t])); });
      c.appendChild(tags);
    }

    var foot = el('footer', 'mz-rev-foot');
    var vote = el('button', 'mz-rev-helpful');
    vote.type = 'button';
    vote.setAttribute('data-act', 'helpful');
    vote.innerHTML = ICON.thumb;
    vote.appendChild(el('span', '', 'Helpful'));
    c.__count = el('b');
    vote.appendChild(c.__count);
    c.__vote = vote;
    var tools = el('div', 'mz-rev-tools');
    var shareBtn = el('button', 'mz-rev-icon');
    shareBtn.type = 'button';
    shareBtn.setAttribute('data-act', 'share');
    shareBtn.setAttribute('aria-label', 'Share this review');
    shareBtn.title = 'Share';
    shareBtn.innerHTML = ICON.share;
    var flag = el('button', 'mz-rev-icon');
    flag.type = 'button';
    flag.setAttribute('data-act', 'report');
    flag.innerHTML = ICON.flag;
    c.__flag = flag;
    tools.appendChild(shareBtn);
    tools.appendChild(flag);
    foot.appendChild(vote);
    foot.appendChild(tools);
    c.appendChild(foot);
    return c;
  }

  function badge(cls, icon, text) {
    var b = el('span', 'mz-rev-badge ' + cls);
    if (icon) b.innerHTML = icon;
    b.appendChild(document.createTextNode(text));
    return b;
  }

  function updateCard(c, r, topId) {
    var mine = inList(KEYS.mine, r.id);
    var voted = inList(KEYS.voted, r.id);
    clear(c.__badges);
    if (r.id === topId) c.__badges.appendChild(badge('top', ICON.award, 'Most helpful'));
    if (mine) c.__badges.appendChild(badge('mine', '', 'Your review'));
    if (state.fresh[r.id]) c.__badges.appendChild(badge('new', '', 'New'));
    if (r.spoiler) c.__badges.appendChild(badge('spoil', '', 'Spoilers'));
    var n = r.helpful || 0;
    c.__count.textContent = n ? n : '';
    c.__vote.setAttribute('aria-pressed', String(voted));
    c.__vote.disabled = mine;
    c.__vote.title = mine ? 'This is your review' : voted ? 'You found this helpful' : 'Mark as helpful';
    c.__vote.setAttribute('aria-label', (voted ? 'You found this helpful' : 'Helpful') + (n ? ', ' + plural(n, 'vote', 'votes') : ''));
    var reported = inList(KEYS.reported, r.id);
    c.__flag.disabled = reported || mine;
    c.__flag.title = reported ? 'Reported' : 'Report';
    c.__flag.setAttribute('aria-label', reported ? 'You reported this review' : 'Report this review');
  }

  // "Read more" only for text that is actually clipped. Needs layout, so it
  // runs after the card is on the page.
  function measure(c) {
    if (c.__measured || !c.isConnected || c.querySelector('.mz-rev-body.is-spoiler')) return;
    c.__measured = true;
    requestAnimationFrame(function () {
      var t = c.__text;
      if (t.scrollHeight - t.clientHeight > 4) c.__expand.hidden = false;
    });
  }

  function reveal(c) {
    var body = c.querySelector('.mz-rev-body');
    body.classList.remove('is-spoiler');
    c.__text.removeAttribute('aria-hidden');
    var veil = body.querySelector('.mz-rev-reveal');
    if (veil) body.removeChild(veil);
    c.__measured = false;
    measure(c);
    try { c.__text.setAttribute('tabindex', '-1'); c.__text.focus({ preventScroll: true }); } catch (e) {}
  }

  function expand(c, btn) {
    var open = c.__text.classList.toggle('open');
    btn.textContent = open ? 'Show less' : 'Read more';
  }

  /* ── Helpful, share, report ── */
  function helpful(r, c) {
    if (inList(KEYS.voted, r.id) || inList(KEYS.mine, r.id)) return;
    addToList(KEYS.voted, r.id);
    r.helpful = (r.helpful || 0) + 1;
    c.__vote.classList.remove('pop');
    void c.__vote.offsetWidth;
    c.__vote.classList.add('pop');
    render();
    post('/api/reviews/helpful', { id: r.id }).then(function (out) {
      if (out.ok) {
        r.helpful = out.data.helpful;
        return render();
      }
      if (out.status === 409) {
        // This address already voted (another browser on the same network).
        r.helpful = Math.max(0, (r.helpful || 1) - 1);
        return render();
      }
      undo(out.data.error || 'Could not save your vote. Please try again.');
    }, function () { undo('You seem to be offline. Your vote was not saved.'); });
    function undo(text) {
      dropFromList(KEYS.voted, r.id);
      r.helpful = Math.max(0, (r.helpful || 1) - 1);
      render();
      toast(text);
    }
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
    return new Promise(function (resolve, reject) {
      var area = el('textarea');
      area.value = text;
      area.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
      document.body.appendChild(area);
      area.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) {}
      document.body.removeChild(area);
      if (ok) resolve(); else reject(new Error('copy'));
    });
  }

  function share(r) {
    var name = state.title ? state.title.name : '';
    var url = location.origin + '/' + r.mediaType + '/' + r.movieId;
    var text = (r.headline ? '"' + r.headline + '" ' : '') + r.rating + '/5 from ' + r.name +
      (name ? ' on ' + name : '') + ' at MovieZone';
    if (navigator.share) {
      navigator.share({ title: name ? name + ' review' : 'MovieZone review', text: text, url: url }).catch(function () {});
      return;
    }
    copyText(text + ' ' + url).then(function () { toast('Review link copied'); }, function () { toast(url); });
  }

  function openReport(r, c) {
    if (c.__report) return closeReport(c);
    var panel = el('div', 'mz-rev-report');
    panel.setAttribute('role', 'group');
    panel.setAttribute('aria-label', 'Report this review');
    panel.appendChild(el('p', '', 'Why are you reporting this review?'));
    var reasons = el('div', 'mz-rev-reasons');
    CONFIG.reasons.forEach(function (x) {
      var chip = el('button', 'mz-rev-chip sm', x[1]);
      chip.type = 'button';
      chip.setAttribute('data-reason', x[0]);
      chip.setAttribute('aria-pressed', 'false');
      reasons.appendChild(chip);
    });
    panel.appendChild(reasons);
    var note = el('textarea', 'mz-rev-input');
    note.maxLength = CONFIG.limits.note;
    note.rows = 2;
    note.placeholder = 'Add details (optional)';
    note.setAttribute('aria-label', 'Details for the MovieZone team (optional)');
    panel.appendChild(note);
    var msg = el('p', 'mz-rev-msg');
    msg.setAttribute('role', 'alert');
    panel.appendChild(msg);
    var btns = el('div', 'mz-rev-btns');
    var cancel = el('button', 'mz-rev-btn ghost sm', 'Cancel');
    cancel.type = 'button';
    cancel.setAttribute('data-act', 'report-cancel');
    var send = el('button', 'mz-rev-btn gold sm', 'Send report');
    send.type = 'button';
    send.setAttribute('data-act', 'report-send');
    btns.appendChild(cancel);
    btns.appendChild(send);
    panel.appendChild(btns);
    c.appendChild(panel);
    c.__report = { panel: panel, note: note, msg: msg, send: send, reason: '' };
    try { reasons.firstChild.focus({ preventScroll: true }); } catch (e) {}
  }

  function pickReason(c, chip) {
    if (!c || !c.__report) return;
    c.__report.reason = chip.getAttribute('data-reason');
    Array.prototype.forEach.call(c.__report.panel.querySelectorAll('[data-reason]'), function (b) {
      b.setAttribute('aria-pressed', String(b === chip));
    });
    c.__report.msg.textContent = '';
  }

  function closeReport(c) {
    if (!c.__report) return;
    c.removeChild(c.__report.panel);
    c.__report = null;
    try { c.__flag.focus({ preventScroll: true }); } catch (e) {}
  }

  function sendReport(r, c) {
    var rep = c.__report;
    if (!rep) return;
    if (!rep.reason) { rep.msg.textContent = 'Choose a reason first.'; return; }
    rep.send.disabled = true;
    rep.send.textContent = 'Sending…';
    post('/api/reviews/report', { id: r.id, reason: rep.reason, note: rep.note.value }).then(function (out) {
      if (!out.ok) {
        rep.send.disabled = false;
        rep.send.textContent = 'Send report';
        rep.msg.textContent = out.data.error || 'Could not send the report. Please try again.';
        return;
      }
      addToList(KEYS.reported, r.id);
      clear(rep.panel);
      rep.panel.appendChild(el('p', 'mz-rev-reported', 'Thanks. The MovieZone team will take a look.'));
      updateCard(c, r, topReviewId());
      setTimeout(function () { if (c.__report === rep) closeReport(c); }, 4000);
    }, function () {
      rep.send.disabled = false;
      rep.send.textContent = 'Send report';
      rep.msg.textContent = 'You seem to be offline. Try again in a moment.';
    });
  }

  /* ── Composer ── */
  function toggleForm(open) {
    var form = dom.form;
    form.hidden = !open;
    dom.cta.setAttribute('aria-expanded', String(open));
    dom.cta.querySelector('span').textContent = open ? 'Close' : hasDraft() ? 'Continue your review' : 'Write a review';
    if (!open) return;
    hideDone();
    dom.ftitle.textContent = state.title && state.title.name ? 'Reviewing ' + state.title.name : '';
    var first = state.rating ? form.elements.comment : form.querySelector('.mz-rev-stars input');
    setTimeout(function () {
      try { first.focus({ preventScroll: true }); } catch (e) {}
      try { form.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (e) {}
    }, 30);
  }

  function paintStars(n) {
    dom.starLabels.forEach(function (s, i) { s.classList.toggle('on', i < n); });
  }

  function setRating(n) {
    state.rating = n;
    paintStars(n);
    var label = dom.hint.firstChild;
    var note = dom.hint.lastChild;
    dom.hint.classList.toggle('idle', !n);
    label.textContent = n ? CONFIG.ratingLabels[n] : 'Select a rating';
    note.textContent = !n ? '' : n >= CONFIG.minShown ? 'Will be published on this page' : 'Shared privately with the MovieZone team';
    var input = dom.form.querySelector('.mz-rev-stars input[value="' + n + '"]');
    if (input) input.checked = true;
    if (n) fieldError('rating', '');
  }

  function toggleTag(btn) {
    var tag = btn.getAttribute('data-tag');
    var at = state.tags.indexOf(tag);
    if (at !== -1) state.tags.splice(at, 1);
    else if (state.tags.length >= CONFIG.maxTags) { announce('You can pick up to ' + CONFIG.maxTags + ' highlights.'); return; }
    else state.tags.push(tag);
    paintTags();
    saveDraft();
  }

  function paintTags() {
    Array.prototype.forEach.call(dom.form.querySelectorAll('[data-tag]'), function (b) {
      b.setAttribute('aria-pressed', String(state.tags.indexOf(b.getAttribute('data-tag')) !== -1));
    });
  }

  function updateCount() {
    var n = chars(dom.form.elements.comment.value);
    dom.chars.textContent = n + ' / ' + CONFIG.limits.comment;
    dom.chars.classList.toggle('warn', n > CONFIG.limits.comment * 0.9);
  }

  function fieldError(name, text) {
    var box = dom.form.querySelector('[data-err="' + name + '"]');
    if (!box) return;
    box.textContent = text;
    box.hidden = !text;
  }

  function resetForm() {
    var f = dom.form.elements;
    setRating(0);
    Array.prototype.forEach.call(dom.form.querySelectorAll('.mz-rev-stars input'), function (i) { i.checked = false; });
    state.tags = [];
    paintTags();
    f.headline.value = '';
    f.comment.value = '';
    f.spoiler.checked = false;
    ['name', 'headline', 'comment', 'rating'].forEach(function (n) { fieldError(n, ''); });
    Array.prototype.forEach.call(dom.form.querySelectorAll('[aria-invalid]'), function (n) { n.removeAttribute('aria-invalid'); });
    dom.msg.textContent = '';
    dom.draft.textContent = '';
    updateCount();
  }

  /* Drafts: an accidental close of the title keeps what was typed. */
  function draftKey() { return KEYS.draft + state.key; }
  function hasDraft() { try { return !!localStorage.getItem(draftKey()); } catch (e) { return false; } }
  function saveDraft() {
    clearTimeout(state.draftTimer);
    state.draftTimer = setTimeout(function () {
      var f = dom.form.elements;
      var draft = { rating: state.rating, headline: f.headline.value, comment: f.comment.value, tags: state.tags, spoiler: f.spoiler.checked };
      var empty = !draft.rating && !draft.headline.trim() && !draft.comment.trim() && !draft.tags.length;
      try {
        if (empty) localStorage.removeItem(draftKey());
        else localStorage.setItem(draftKey(), JSON.stringify(draft));
      } catch (e) { return; }
      dom.draft.textContent = empty ? '' : 'Draft saved on this device';
    }, 400);
  }
  function restoreDraft() {
    var draft = null;
    try { draft = JSON.parse(localStorage.getItem(draftKey()) || 'null'); } catch (e) {}
    if (!draft || typeof draft !== 'object') return;
    var f = dom.form.elements;
    if (draft.rating >= 1 && draft.rating <= 5) setRating(draft.rating);
    f.headline.value = typeof draft.headline === 'string' ? draft.headline.slice(0, CONFIG.limits.headline) : '';
    f.comment.value = typeof draft.comment === 'string' ? draft.comment.slice(0, CONFIG.limits.comment) : '';
    f.spoiler.checked = draft.spoiler === true;
    state.tags = Array.isArray(draft.tags) ? draft.tags.filter(function (t) { return TAG_LABEL[t]; }).slice(0, CONFIG.maxTags) : [];
    paintTags();
    updateCount();
    dom.draft.textContent = 'Draft restored';
  }
  function dropDraft() { try { localStorage.removeItem(draftKey()); } catch (e) {} }

  function invalid(name, text) {
    var input = dom.form.elements[name];
    if (input && input.setAttribute) input.setAttribute('aria-invalid', 'true');
    fieldError(name, text);
    return input;
  }

  function submit(e) {
    e.preventDefault();
    if (state.busy || !state.title) return;
    var t = state.title;
    var f = dom.form.elements;
    var name = f.name.value.trim();
    var headline = f.headline.value.trim();
    var comment = f.comment.value.trim();
    var focus = null;
    dom.msg.textContent = '';
    if (!state.rating) { fieldError('rating', 'Choose a star rating.'); focus = dom.form.querySelector('.mz-rev-stars input'); }
    if (chars(name) < 2) { var badName = invalid('name', 'Enter your name (at least 2 characters).'); focus = focus || badName; }
    if (chars(comment) < 3) { var badText = invalid('comment', 'Write a few words about the title.'); focus = focus || badText; }
    if (focus) { try { focus.focus(); } catch (err) {} return; }
    state.busy = true;
    dom.submit.disabled = true;
    dom.submit.textContent = 'Posting…';
    try { localStorage.setItem(KEYS.name, name); } catch (err) {}
    post('/api/reviews', {
      movieId: t.id, mediaType: t.type, title: t.name, name: name, rating: state.rating,
      headline: headline, comment: comment, tags: state.tags.slice(), spoiler: f.spoiler.checked, website: f.website.value
    }).then(function (out) {
      if (!out.ok) {
        var field = out.data.field;
        if (field === 'name' || field === 'comment' || field === 'headline') {
          var input = invalid(field, out.data.error || '');
          try { input.focus(); } catch (err) {}
        } else if (field === 'rating') {
          fieldError('rating', out.data.error || '');
        } else {
          dom.msg.textContent = out.data.error || 'Could not post your review. Please try again.';
        }
        return;
      }
      var review = out.data.review;
      if (review) {
        addToList(KEYS.mine, review.id);
        // The live socket often delivers the review before this response, so
        // render again for the "Your review" badge either way.
        if (state.key === t.type + ':' + t.id) { add(review); render(); }
      }
      dropDraft();
      resetForm();
      toggleForm(false);
      showDone(!!out.data.public, name, t.name);
      if (review && cards[review.id]) {
        try { cards[review.id].scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (err) {}
      }
    }, function () {
      dom.msg.textContent = 'You seem to be offline. Your draft is saved; try again when you are back online.';
    }).then(function () {
      state.busy = false;
      dom.submit.disabled = false;
      dom.submit.textContent = 'Post review';
    });
  }

  function showDone(shown, name, title) {
    var first = name.split(/\s+/)[0];
    dom.done.querySelector('b').textContent = shown ? 'Your review is live' : 'Thanks for your feedback';
    dom.done.querySelector('p').textContent = shown
      ? 'Thanks, ' + first + '. Everyone viewing ' + (title || 'this title') + ' can see it now.'
      : 'Thanks, ' + first + '. Your review was sent privately to the MovieZone team.';
    dom.done.hidden = false;
    announce(dom.done.querySelector('b').textContent);
    clearTimeout(state.doneTimer);
    state.doneTimer = setTimeout(hideDone, 12000);
  }
  function hideDone() {
    clearTimeout(state.doneTimer);
    if (dom.done) dom.done.hidden = true;
  }

  /* ── Data ── */
  function add(review) {
    if (!review || review.rating < CONFIG.minShown || find(review.id)) return;
    review.tags = review.tags || [];
    state.reviews.unshift(review);
    bumpStats(review);
    state.fresh[review.id] = true;
    state.status = 'ready';
    render();
    var c = cards[review.id];
    if (c) {
      c.classList.add('is-new');
      setTimeout(function () { c.classList.remove('is-new'); }, 8000);
    }
  }

  function query(t) { return 'type=' + t.type + '&id=' + t.id; }

  function load(t, key) {
    if (!state.reviews.length) state.status = 'loading';
    render();
    fetch('/api/reviews?' + query(t), { headers: { accept: 'application/json' } })
      .then(function (res) { return res.ok ? res.json() : Promise.reject(res.status); })
      .then(function (data) {
        if (state.key !== key) return;
        var incoming = Array.isArray(data.reviews) ? data.reviews : [];
        // Keep anything that arrived over the socket while the list was loading.
        var seen = {};
        incoming.concat(state.reviews).forEach(function (r) { if (r && r.id && !seen[r.id]) seen[r.id] = r; });
        state.reviews = Object.keys(seen).map(function (id) { var r = seen[id]; r.tags = r.tags || []; return r; })
          .filter(function (r) { return r.rating >= CONFIG.minShown; });
        state.stats = data.stats && data.stats.breakdown ? data.stats : computeStats(state.reviews);
        if (state.stats.count < publicReviews().length) state.stats = computeStats(state.reviews);
        state.status = 'ready';
        render();
      })
      .catch(function () {
        if (state.key !== key) return;
        state.status = state.reviews.length ? 'ready' : 'error';
        render();
      });
  }

  function setViewers(n) {
    state.viewers = n;
    var show = n >= 2;
    dom.viewers.hidden = !show;
    if (!show) return;
    clear(dom.viewers);
    dom.viewers.innerHTML = ICON.users;
    dom.viewers.appendChild(document.createTextNode(n + ' viewing now'));
  }

  function connect(t, key) {
    if (!('WebSocket' in window) || state.key !== key) return;
    var ws;
    try {
      ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/reviews/live?' + query(t));
    } catch (e) { return; }
    state.ws = ws;
    ws.onopen = function () {
      state.retry = 0;
      dom.live.hidden = false;
      clearInterval(state.ping);
      state.ping = setInterval(function () { if (ws.readyState === 1) ws.send('ping'); }, 25000);
    };
    ws.onmessage = function (e) {
      if (e.data === 'pong' || state.key !== key) return;
      var data;
      try { data = JSON.parse(e.data); } catch (err) { return; }
      if (!data) return;
      if (data.op === 'review' && data.review && data.review.movieId === t.id && data.review.mediaType === t.type) {
        var fresh = !find(data.review.id);
        add(data.review);
        if (fresh && !inList(KEYS.mine, data.review.id)) announce('New ' + data.review.rating + ' star review from ' + data.review.name);
      } else if (data.op === 'helpful' && typeof data.helpful === 'number') {
        var r = find(data.id);
        if (r && data.helpful > (r.helpful || 0)) { r.helpful = data.helpful; render(); }
      } else if (data.op === 'presence' && typeof data.count === 'number') {
        setViewers(data.count);
      }
    };
    ws.onclose = function () {
      clearInterval(state.ping);
      if (state.ws === ws) state.ws = null;
      dom.live.hidden = true;
      setViewers(0);
      if (state.key !== key) return;
      // Reconnect with backoff while the title stays open. A reconnect also
      // reloads the list, so nothing posted during the gap is missed.
      var delay = Math.min(30000, 1000 * Math.pow(2, state.retry++));
      clearTimeout(state.timer);
      state.timer = setTimeout(function () {
        if (state.key !== key) return;
        load(t, key);
        connect(t, key);
      }, delay);
    };
  }

  function disconnect() {
    clearTimeout(state.timer);
    clearInterval(state.ping);
    var ws = state.ws;
    state.ws = null;
    if (ws) { ws.onclose = null; try { ws.close(1000); } catch (e) {} }
    if (dom.live) dom.live.hidden = true;
    if (dom.viewers) setViewers(0);
  }

  function mount(t) {
    disconnect();
    var key = t.type + ':' + t.id;
    state.key = key;
    state.title = t;
    state.reviews = [];
    state.stats = null;
    state.status = 'loading';
    state.filter = 'all';
    state.sort = 'newest';
    state.shown = CONFIG.pageSize;
    state.retry = 0;
    state.fresh = {};
    cards = {};
    if (!place()) return;
    clear(dom.list);
    dom.sort.value = 'newest';
    hideDone();
    resetForm();
    restoreDraft();
    toggleForm(false);
    load(t, key);
    connect(t, key);
  }

  function unmount() {
    if (!state.key) return;
    disconnect();
    state.key = '';
    state.title = null;
  }

  /* ── Follow the open title ── */
  function sync() {
    var t = openTitle();
    if (!t) {
      var overlay = document.getElementById('modal-overlay');
      if (!overlay || !overlay.classList.contains('open')) unmount();
      return;
    }
    if (t.type + ':' + t.id !== state.key) mount(t);
    else if (section && !section.isConnected) place();
  }

  var overlay = document.getElementById('modal-overlay');
  if (!overlay) return;
  var watch = null;
  function track() {
    sync();
    var open = overlay.classList.contains('open');
    // currentModalMovie is set after the detail fetch resolves, so poll lightly
    // while a title is open instead of hooking into moviezone.js.
    if (open && !watch) watch = setInterval(sync, 700);
    if (!open && watch) { clearInterval(watch); watch = null; }
  }
  if (typeof MutationObserver === 'function') {
    new MutationObserver(track).observe(overlay, { attributes: true, attributeFilter: ['class'] });
    var title = document.getElementById('modalTitle');
    if (title) new MutationObserver(sync).observe(title, { childList: true, characterData: true, subtree: true });
  }
  // Refresh the "5 min ago" labels while the page is open.
  setInterval(function () {
    if (!section || !section.isConnected) return;
    Array.prototype.forEach.call(section.querySelectorAll('.mz-rev-who time'), function (node) { node.textContent = ago(node.dateTime); });
  }, 60000);
  window.addEventListener('pagehide', disconnect);
  // A page restored from the back/forward cache needs its live socket again.
  window.addEventListener('pageshow', function (e) {
    if (!e.persisted || !state.title) return;
    var t = state.title;
    state.key = '';
    mount(t);
  });
  track();
})();
