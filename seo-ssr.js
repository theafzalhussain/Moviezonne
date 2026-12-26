'use strict';

/*  ══════════════════════════════════════════════════════════════════════
 *  MovieZone — SERVER-RENDERED SEO SURFACE
 *  ══════════════════════════════════════════════════════════════════════
 *
 *  WHY THIS FILE EXISTS
 *  The MovieZone frontend is a single-page app that navigates with hash
 *  fragments (#watch-movie-550, #collections-mcu). Google discards
 *  everything after "#", so the entire catalogue collapsed into ONE
 *  indexable URL — the homepage. Nothing could ever rank for a title
 *  specific query like "fight club watch online" because no page existed
 *  to answer it.
 *
 *  This module adds real, crawlable, server-rendered URLs:
 *    /movie/550-fight-club        → Movie detail page + Movie schema
 *    /tv/1396-breaking-bad        → Series detail page + TVSeries schema
 *    /movies/action               → Category landing page
 *    /series/web-series           → TV category landing page
 *    /sitemap.xml                 → sitemap index
 *    /sitemap-static.xml          → homepage + every category page
 *    /sitemap-movies.xml          → popular / top rated / trending movies
 *    /sitemap-tv.xml              → popular / top rated series
 *
 *  Every page gets a UNIQUE <title> and <meta name="description">.
 *  Descriptions are built from real TMDB data and always fall back to a
 *  generated sentence, so a page is never shipped without one.
 *
 *  SECURITY: all TMDB values are attacker-influenced as far as this file
 *  is concerned (an overview can contain <script>). Text interpolated into
 *  markup goes through esc(); JSON-LD goes through jsonLdScript(), which
 *  escapes the "<", ">" and "&" that could break out of a <script> block.
 */

const fs = require('fs');
const path = require('path');

/*  This module is loaded in two very different places.
 *
 *  Under server.js it runs in Node, where __dirname points at the repo and the
 *  fs reads below (index.html, collections-catalog.json, sitemap-cache.json)
 *  all succeed. worker.js also imports it, to render the same detail/category
 *  pages on Cloudflare — and there __dirname does not exist, so evaluating
 *  path.join(__dirname, …) at module level threw a ReferenceError before the
 *  Worker could serve its first request. Every fs read is already wrapped in a
 *  try/catch that falls back to the live-TMDB path, so the only thing needed is
 *  a directory string that is safe to build a path from.
 */
const APP_DIR = typeof __dirname === 'string' ? __dirname : '.';

// ── Site identity ────────────────────────────────────────────────────────
const SITE_URL = (process.env.SITE_URL || 'https://moviezone.dev').replace(/\/+$/, '');
const SITE_NAME = 'MovieZone';
const LOGO_URL = SITE_URL + '/icon-512.png?v=3';
/*  1200x630 share card. Category, browse and other non-title pages used the
 *  512px square app icon as og:image, which WhatsApp, Telegram and X render as
 *  a tiny thumbnail beside the link instead of a full-width card. */
const OG_IMAGE = SITE_URL + '/og-image.jpg';
/*  Title pages share their landscape backdrop at w780 (~60-150 KB): a 1.78:1
 *  image gets the large WhatsApp preview, a portrait poster only the small
 *  square one, and w1280 can exceed the ~300 KB WhatsApp will fetch. */
const IMG_OG = 'https://image.tmdb.org/t/p/w780';

const IMG_POSTER = 'https://image.tmdb.org/t/p/w342';
const IMG_POSTER_LG = 'https://image.tmdb.org/t/p/w500';
const IMG_BACKDROP = 'https://image.tmdb.org/t/p/w1280';
const IMG_PROFILE = 'https://image.tmdb.org/t/p/w185';

/*  Detail-page hero backdrop, sized per viewport.
 *
 *  The <img> alone always pulled w1280 (~116KB) even on phones, which is where
 *  most of the traffic is. A <source media> branch is used rather than srcset +
 *  sizes for the same reason documented on heroPreloadTag below: `sizes`
 *  resolves against device pixels, so a DPR2 phone asks for ~820px and the
 *  browser upgrades it to w1280 — exactly the download this is meant to avoid.
 *  A media query is evaluated on CSS pixels, so the branch is predictable.
 *
 *  Breakpoints are kept byte-identical to MOBILE_MQ / WIDE_MQ so that if this
 *  page ever gains a hero preload, the two resolve to the same URL.
 */
function heroBgPicture(backdropUrl) {
  const m = /^(https:\/\/image\.tmdb\.org\/t\/p\/)w\d+(\/.+)$/.exec(backdropUrl);
  const img = (url, w, h) => '<img class="hero-bg" src="' + esc(url) + '" alt=""'
    + ' width="' + w + '" height="' + h + '" fetchpriority="high" decoding="async">';

  if (!m) return img(backdropUrl, 1280, 720);

  const base = m[1], path = m[2];
  return '<picture class="hero-bg-pic">'
    + '<source media="' + MOBILE_MQ + '" srcset="' + esc(base + 'w780' + path) + '">'
    + '<source media="' + WIDE_MQ + '" srcset="' + esc(base + 'w1280' + path) + '">'
    + img(base + 'w1280' + path, 1280, 720)
    + '</picture>';
}

// Detail pages are cheap to regenerate and change rarely — let the CDN own them.
const DETAIL_CACHE = 'public, max-age=1800, s-maxage=86400, stale-while-revalidate=604800';
const CATEGORY_CACHE = 'public, max-age=900, s-maxage=21600, stale-while-revalidate=86400';
const SITEMAP_CACHE = 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800';
const HOME_CACHE = 'public, max-age=600, s-maxage=3600, stale-while-revalidate=86400';
const BROWSE_CACHE = 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800';

// ── Sitemap freshness ──────────────────────────────────────────────────────
// Google learns to distrust <lastmod> when every URL claims to have changed
// today, every day. This date is a deliberate, hand-bumped constant: change it
// only when the SSR templates or category copy actually change. Detail-page
// lastmod comes from the title's real release/air date instead.
const SITEMAP_FALLBACK_DATE = process.env.SITEMAP_LASTMOD || '2026-08-10';

// Categories whose contents genuinely rotate day to day. Everything else is
// evergreen and gets a weekly changefreq.
const VOLATILE_CATEGORY_SLUGS = new Set([
  'trending', 'popular', 'now-playing', 'upcoming', 'airing-today', 'on-the-air'
]);

// Where the nightly sitemap builder writes the full catalogue.
const SITEMAP_CACHE_FILE = path.join(APP_DIR, 'sitemap-cache.json');
/*  Sized so a boundary is never near the catalogue's working range.
 *
 *  At 5000 the movie count straddled the split point and the trailing shard
 *  blinked in and out between refreshes — 4962, 5024, 5034, 4722 over four
 *  consecutive runs, i.e. shard counts of 1, 1, 2, 2. Every time it vanished,
 *  /sitemap-movies-2.xml started 404ing on a URL Search Console had already
 *  registered, and that is reported as an error rather than forgotten.
 *
 *  Shard counts over those same four refreshes:
 *      5000 -> [1, 1, 2, 2]   flips
 *      2500 -> [2, 2, 3, 3]   flips
 *      1000 -> [5, 5, 6, 6]   flips
 *      2000 -> [3, 3, 3, 3]   stable
 *
 *  At 2000 the catalogue would have to gain 1278 titles or lose 721 before the
 *  movie shard count moves at all, and 716 / 1283 for TV. Well inside Google's
 *  50,000-URL ceiling, and smaller files are cheaper for it to refetch.
 */
const SITEMAP_CHUNK_SIZE = 2000;


// A-Z hubs turn the catalogue into a flat index: any title is 2 clicks from
// the homepage instead of sitting 25 pages deep in a prev/next chain.
const BROWSE_LETTERS = 'abcdefghijklmnopqrstuvwxyz'.split('').concat(['0-9']);

/*  Sized so every letter fits on one page, which is what makes the 2-clicks
 *  promise above actually true.
 *
 *  At 120 it was not true for most of the catalogue. Only the first 120 titles
 *  per letter sat at depth 2; the remaining 5,034 of 7,924 (63.5%) were on
 *  ?page=N sub-pages, i.e. depth 3, each reachable by exactly one link from a
 *  paginated hub that sitemap-browse.xml does not list. That is the shape that
 *  produces "Discovered - currently not indexed" in bulk: not orphaned, but one
 *  weak link deep behind a page Google has little reason to re-crawl.
 *
 *  The largest letter is T at 1,043 titles, rendering a 96 KB page (~13 KB
 *  gzipped) with 1,043 links. Google's own limit is around 15 MB of HTML, and
 *  the "100 links per page" guidance was retired years ago, so a flat index
 *  page of this size is well within what a hub page may carry.
 *
 *  Not unbounded, deliberately: the pager below stays as an overflow valve so a
 *  catalogue that grows several times over degrades to today's behaviour rather
 *  than serving a megabyte of anchors. 1500 leaves T 44% headroom, and the
 *  catalogue as a whole has only moved between 7,924 and 8,285 in practice.
 *
 *  Kept off sitemap-browse.xml on purpose. Per-letter page counts are unstable
 *  in exactly the way SITEMAP_CHUNK_SIZE was - C sits 1 title above a boundary,
 *  0-9 six above, N eight - so listing ?page=N would submit URLs that 301 to
 *  page 1 the moment a letter shrinks. That is the defect this file already
 *  fixed once for the media shards; there is no reason to reintroduce it when
 *  making the pages exhaustive removes the need entirely.
 */
const BROWSE_PER_PAGE = 1500;

// TMDB genre ids → display names (discover endpoints return ids, not names).
const GENRE_NAMES = {
  28: 'Action', 12: 'Adventure', 16: 'Animation', 35: 'Comedy', 80: 'Crime',
  99: 'Documentary', 18: 'Drama', 10751: 'Family', 14: 'Fantasy', 36: 'History',
  27: 'Horror', 10402: 'Music', 9648: 'Mystery', 10749: 'Romance', 878: 'Science Fiction',
  10770: 'TV Movie', 53: 'Thriller', 10752: 'War', 37: 'Western',
  10759: 'Action & Adventure', 10762: 'Kids', 10763: 'News', 10764: 'Reality',
  10765: 'Sci-Fi & Fantasy', 10766: 'Soap', 10767: 'Talk', 10768: 'War & Politics'
};

const LANGUAGE_NAMES = {
  en: 'English', hi: 'Hindi', ta: 'Tamil', te: 'Telugu', ml: 'Malayalam',
  kn: 'Kannada', mr: 'Marathi', bn: 'Bengali', pa: 'Punjabi', ur: 'Urdu',
  ja: 'Japanese', ko: 'Korean', zh: 'Chinese', es: 'Spanish', fr: 'French',
  de: 'German', it: 'Italian', ru: 'Russian', pt: 'Portuguese', tr: 'Turkish',
  th: 'Thai', ar: 'Arabic', id: 'Indonesian'
};

// ══════════════════════════════════════════════════════════════════════
//  ESCAPING + SMALL HELPERS
// ══════════════════════════════════════════════════════════════════════

const HTML_ESCAPE_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escape a value for interpolation into HTML text or a quoted attribute. */
function esc(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (c) => HTML_ESCAPE_MAP[c]);
}

/**
 * Serialise structured data for a <script type="application/ld+json"> block.
 * JSON.stringify alone is NOT enough: a "</script>" inside any string value
 * would terminate the block early and turn the rest into live markup.
 */
function jsonLdScript(obj) {
  return JSON.stringify(obj, (key, value) => {
    if (value === null || value === undefined || value === '') return undefined;
    if (Array.isArray(value) && value.length === 0) return undefined;
    return value;
  })
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

/** Escape the five characters that are not legal in XML text nodes. */
function escXml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** "Fight Club" → "fight-club". Diacritics folded, length capped. */
function slugify(text) {
  return String(text || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['\u2019\u2018]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/, '');
}

/**
 * Split "550-fight-club" into its numeric id and title slug.
 * Returns null for anything that is not a plain positive integer prefix,
 * which keeps non-numeric junk from ever reaching the TMDB proxy.
 */
function parseIdSlug(raw) {
  const match = /^([1-9][0-9]{0,8})(?:-([a-z0-9-]*))?$/i.exec(String(raw || '').trim());
  if (!match) return null;
  return { id: match[1], slug: (match[2] || '').toLowerCase() };
}

/** Trim to maxLen without cutting a word in half; adds an ellipsis if cut. */
function truncate(text, maxLen) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const cut = clean.slice(0, maxLen - 1);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > maxLen * 0.6 ? cut.slice(0, lastSpace) : cut).replace(/[,;:.\-]$/, '') + '…';
}

function yearOf(item) {
  return String(item && (item.release_date || item.first_air_date) || '').slice(0, 4);
}

function titleOf(item) {
  return (item && (item.title || item.name || item.original_title || item.original_name)) || '';
}

function ratingOf(item) {
  const n = Number(item && item.vote_average);
  return Number.isFinite(n) && n > 0 ? n.toFixed(1) : '';
}

function languageName(code) {
  return LANGUAGE_NAMES[code] || (code ? String(code).toUpperCase() : '');
}

function genreNamesOf(item) {
  if (Array.isArray(item.genres) && item.genres.length) {
    return item.genres.map((g) => g && g.name).filter(Boolean);
  }
  if (Array.isArray(item.genre_ids)) {
    return item.genre_ids.map((id) => GENRE_NAMES[id]).filter(Boolean);
  }
  return [];
}

/** Minutes → ISO-8601 duration ("PT2H28M"), the format schema.org expects. */
function isoDuration(minutes) {
  const total = parseInt(minutes, 10);
  if (!Number.isFinite(total) || total <= 0) return '';
  const h = Math.floor(total / 60);
  const m = total % 60;
  return 'PT' + (h ? h + 'H' : '') + (m ? m + 'M' : '');
}

function runtimeLabel(minutes) {
  const total = parseInt(minutes, 10);
  if (!Number.isFinite(total) || total <= 0) return '';
  const h = Math.floor(total / 60);
  const m = total % 60;
  return (h ? h + 'h ' : '') + (m ? m + 'm' : '').trim();
}

/** Canonical path for a title. Kind is 'movie' or 'tv'. */
function detailPath(kind, item) {
  const slug = slugify(titleOf(item));
  return '/' + (kind === 'tv' ? 'tv' : 'movie') + '/' + item.id + (slug ? '-' + slug : '');
}

// ══════════════════════════════════════════════════════════════════════
//  DESCRIPTION BUILDERS
//  Every page must ship a non-empty, page-specific description. TMDB
//  overviews are missing or empty often enough that a deterministic
//  fallback is mandatory, not a nicety.
// ══════════════════════════════════════════════════════════════════════

/**
 * Meta description for a movie/series detail page.
 * Prefers the real synopsis, prefixed with the facts a searcher scans for
 * (year, rating, language). Falls back to a fully generated sentence.
 */
function buildDetailDescription(item, kind) {
  const title = titleOf(item);
  const year = yearOf(item);
  const rating = ratingOf(item);
  const overview = String(item.overview || '').replace(/\s+/g, ' ').trim();
  const genres = genreNamesOf(item).slice(0, 3).join(', ');
  const noun = kind === 'tv' ? 'web series' : 'movie';

  const facts = [];
  if (year) facts.push(year);
  if (genres) facts.push(genres);
  // TMDB's score, labelled as such: the old IMDb-style label borrowed a trademark
  // for a number IMDb never produced, and read as spam in the snippet.
  if (rating) facts.push('Rated ' + rating + '/10');

  if (overview) {
    const prefix = facts.length ? '(' + facts.join(' • ') + ') ' : '';
    return truncate(prefix + overview, 158);
  }

  // No synopsis on TMDB — generate one from whatever metadata exists.
  const parts = ['Watch ' + title];
  if (year) parts[0] += ' (' + year + ')';
  parts[0] += ' ' + noun + ' online in HD and 4K on ' + SITE_NAME + '.';
  if (genres) parts.push(genres + '.');
  if (rating) parts.push('Rated ' + rating + '/10.');
  const lang = languageName(item.original_language);
  if (lang) parts.push(lang + ' with multi-language audio options.');
  return truncate(parts.join(' '), 158);
}

/** Human-readable <title> for a detail page. Kept under ~60 visible chars. */
function buildDetailTitle(item, kind) {
  const title = titleOf(item);
  const year = yearOf(item);
  const noun = kind === 'tv' ? 'Web Series' : 'Movie';
  return truncate(title + (year ? ' (' + year + ')' : '') + ' — Watch ' + noun + ' Online HD', 70)
    + ' | ' + SITE_NAME;
}

// ══════════════════════════════════════════════════════════════════════
//  CATEGORY CATALOGUE
//  Each entry carries its own hand-written description so no two landing
//  pages compete with duplicate copy — duplicate descriptions are one of
//  the fastest ways to get a set of pages ignored by Google.
// ══════════════════════════════════════════════════════════════════════

const CATEGORIES = {
  // ── Movie families → /movies/:slug ──────────────────────────────────
  trending: {
    family: 'movies', kind: 'movie', heading: 'Trending Movies',
    endpoint: '/trending/movie/week',
    title: 'Trending Movies This Week — Watch Online Free in HD & 4K',
    description: 'The most talked-about movies on MovieZone right now, refreshed every week. Stream trending Bollywood, Hollywood and South Indian releases in HD and 4K with multi-language audio.',
    intro: 'This list tracks what people are actually watching this week — it is rebuilt from live popularity data, so a film that breaks out on Friday shows up here by the weekend. Expect a mix of new theatrical releases, streaming premieres and older titles that a trailer or a meme pushed back into circulation.'
  },
  'top-rated': {
    family: 'movies', kind: 'movie', heading: 'Top Rated Movies',
    endpoint: '/movie/top_rated',
    title: 'Top 250 Movies of All Time — Best Films Ranked (2026)',
    description: 'The highest rated movies ever made, ranked by audience score across hundreds of thousands of votes. Watch critically acclaimed classics and modern masterpieces online in HD and 4K.',
    intro: 'Every film here clears a high bar on both rating and vote count, which filters out the small-sample flukes that dominate raw score lists. If you want a guaranteed good watch rather than something merely new, start at the top of this page.'
  },
  popular: {
    family: 'movies', kind: 'movie', heading: 'Popular Movies',
    endpoint: '/movie/popular',
    title: 'Popular Movies Right Now — Stream Online Free in HD & 4K',
    description: 'The most popular movies people are streaming today across every language and genre. Watch popular Hindi, English, Tamil and Telugu films online in HD and 4K quality on MovieZone.',
    intro: 'Popularity blends viewing volume, search interest and recency, so this page sits between "trending" and "top rated" — broader than the weekly spike list, less demanding than the all-time rankings.'
  },
  'now-playing': {
    family: 'movies', kind: 'movie', heading: 'Movies In Cinemas Now',
    endpoint: '/movie/now_playing',
    title: 'Movies In Cinemas Now — Latest Theatrical Releases in HD',
    description: 'Every movie currently running in theatres, updated daily. Track new theatrical releases, check ratings and runtimes, and stream them in HD and 4K as soon as they land online.',
    intro: 'These titles are in their theatrical window right now. Ratings on brand-new releases move a lot in the first two weeks as the vote count grows, so treat an early score as provisional.'
  },
  upcoming: {
    family: 'movies', kind: 'movie', heading: 'Upcoming Movies',
    endpoint: '/movie/upcoming',
    title: 'Upcoming Movies 2026 — Release Dates & Trailers',
    description: 'Every confirmed upcoming movie release with dates, posters and synopses. Track anticipated Bollywood and Hollywood releases and get notified the moment they are available to stream.',
    intro: 'Release dates shift constantly, especially for big-budget films — this page reads from live studio data rather than a static list, so a delay is reflected here as soon as it is announced.'
  },
  hollywood: {
    family: 'movies', kind: 'movie', heading: 'Hollywood Movies',
    endpoint: '/discover/movie', params: { with_original_language: 'en', sort_by: 'popularity.desc' },
    title: 'Hollywood Movies — Watch English Films Online Free in HD & 4K',
    description: 'Stream the biggest Hollywood movies online in HD and 4K, from current blockbusters to award-winning drama. English originals with Hindi dubbed audio and subtitle options available.',
    intro: 'English-language releases sorted by current popularity. Most titles here offer a Hindi dubbed track as well as the original audio, selectable from the player once you open a film.'
  },
  bollywood: {
    family: 'movies', kind: 'movie', heading: 'Bollywood Movies',
    endpoint: '/discover/movie', params: { with_original_language: 'hi', sort_by: 'popularity.desc' },
    title: 'Bollywood Movies — Watch Hindi Films Online Free in HD & 4K',
    description: 'Watch the latest Bollywood movies online in HD and 4K. Stream new Hindi releases, evergreen classics and the biggest box office hits, all with original Hindi audio.',
    intro: 'Hindi-language cinema sorted by what is popular today. New Bollywood releases usually appear within days of their theatrical run ending, and the catalogue reaches back through decades of classics.'
  },
  south: {
    family: 'movies', kind: 'movie', heading: 'South Indian Movies',
    endpoint: '/discover/movie', params: { with_original_language: 'ta', sort_by: 'popularity.desc' },
    title: 'South Indian Movies — Watch Tamil Films Online in HD & 4K',
    description: 'Stream Tamil cinema online in HD and 4K, from mass-market blockbusters to acclaimed independent film. Watch South Indian movies with original audio or Hindi dubbed tracks.',
    intro: 'Tamil-language releases ranked by current popularity. Pan-Indian productions are increasingly released in Tamil, Telugu and Hindi simultaneously, so many of these films also appear on the Tollywood and Bollywood pages.'
  },
  tollywood: {
    family: 'movies', kind: 'movie', heading: 'Tollywood Movies',
    endpoint: '/discover/movie', params: { with_original_language: 'te', sort_by: 'popularity.desc' },
    title: 'Tollywood Movies — Watch Telugu Films Online in HD & 4K',
    description: 'Watch Telugu movies online in HD and 4K quality. Stream the newest Tollywood releases, blockbuster franchises and classic Telugu cinema with original or Hindi dubbed audio.',
    intro: 'Telugu-language cinema sorted by popularity. Telugu productions now regularly top the all-India box office, and the biggest of them are released with Hindi and Tamil audio on the same day.'
  },
  action: {
    family: 'movies', kind: 'movie', heading: 'Action Movies',
    endpoint: '/discover/movie', params: { with_genres: '28', sort_by: 'popularity.desc' },
    title: 'Action Movies — Watch Best Action Films Online in HD & 4K',
    description: 'Stream the best action movies online in HD and 4K — spy thrillers, martial arts, heist films and large-scale war epics across Hindi, English, Tamil and Telugu cinema.',
    intro: 'Action is the single largest genre on MovieZone, which means this page rewards filtering. Sort by rating if you want craft over spectacle; the popularity default surfaces whatever released most recently.'
  },
  comedy: {
    family: 'movies', kind: 'movie', heading: 'Comedy Movies',
    endpoint: '/discover/movie', params: { with_genres: '35', sort_by: 'popularity.desc' },
    title: 'Comedy Movies — Watch Funny Films Online Free in HD & 4K',
    description: 'Watch comedy movies online in HD and 4K. Stream Hindi comedy classics, Hollywood laugh-out-loud hits, satire and family-friendly funny films with multi-language audio.',
    intro: 'Comedy travels less well across languages than action does, so the dubbed track is not always the better watch here — if a film is originally Hindi or Tamil, the original audio usually lands the jokes properly.'
  },
  horror: {
    family: 'movies', kind: 'movie', heading: 'Horror Movies',
    endpoint: '/discover/movie', params: { with_genres: '27', sort_by: 'popularity.desc' },
    title: 'Horror Movies — Watch Scary Films Online Free in HD & 4K',
    description: 'Stream horror movies online in HD and 4K — supernatural hauntings, slashers, psychological horror and Hindi horror-comedy. Watch the scariest films with lights off.',
    intro: 'Horror rewards a good picture more than most genres, because so much of the frame is deliberately underlit — the 4K option is worth choosing here if your connection can carry it.'
  },
  thriller: {
    family: 'movies', kind: 'movie', heading: 'Thriller Movies',
    endpoint: '/discover/movie', params: { with_genres: '53', sort_by: 'popularity.desc' },
    title: 'Thriller Movies — Watch Suspense Films Online in HD & 4K',
    description: 'Watch thriller movies online in HD and 4K. Stream crime thrillers, psychological suspense, courtroom drama and edge-of-the-seat mystery films across every major language.',
    intro: 'Thriller overlaps heavily with crime and mystery, so if a title you expected is missing from this page it is worth checking the Crime category as well — TMDB assigns primary genres, not every applicable one.'
  },
  romance: {
    family: 'movies', kind: 'movie', heading: 'Romance Movies',
    endpoint: '/discover/movie', params: { with_genres: '10749', sort_by: 'popularity.desc' },
    title: 'Romance Movies — Watch Romantic Films Online in HD & 4K',
    description: 'Stream romance movies online in HD and 4K. Watch Bollywood love stories, Hollywood romantic comedy, Korean romance and timeless romantic classics with subtitles.',
    intro: 'Bollywood and Korean productions dominate the upper half of this list, which reflects genuine viewing patterns rather than any editorial choice on our side.'
  },
  scifi: {
    family: 'movies', kind: 'movie', heading: 'Sci-Fi Movies',
    endpoint: '/discover/movie', params: { with_genres: '878', sort_by: 'popularity.desc' },
    title: 'Sci-Fi Movies — Watch Science Fiction Films Online in 4K',
    description: 'Watch science fiction movies online in HD and 4K — space opera, time travel, dystopian futures, alien contact and hard sci-fi. Stream the best sci-fi films with 4K picture.',
    intro: 'Science fiction and fantasy get separate genre ids on TMDB even though the shelves blur in practice, so browse the Fantasy page too if nothing here appeals.'
  },
  adventure: {
    family: 'movies', kind: 'movie', heading: 'Adventure Movies',
    endpoint: '/discover/movie', params: { with_genres: '12', sort_by: 'popularity.desc' },
    title: 'Adventure Movies — Watch Best Adventure Films in HD & 4K',
    description: 'Stream adventure movies online in HD and 4K. Watch treasure hunts, survival epics, jungle expeditions and globe-trotting quests suitable for the whole family.',
    intro: 'Adventure is the most family-safe of the big-scale genres, and almost every title here is paired with an Action or Fantasy tag as well.'
  },
  fantasy: {
    family: 'movies', kind: 'movie', heading: 'Fantasy Movies',
    endpoint: '/discover/movie', params: { with_genres: '14', sort_by: 'popularity.desc' },
    title: 'Fantasy Movies — Watch Magic & Mythology Films in HD & 4K',
    description: 'Watch fantasy movies online in HD and 4K — wizards, mythology, sword-and-sorcery epics and modern urban fantasy. Stream complete fantasy franchises in one place.',
    intro: 'Long-running fantasy franchises are easier to watch in order from the Cinematic Universes hub, which groups every entry in a series by release and in-story chronology.'
  },
  crime: {
    family: 'movies', kind: 'movie', heading: 'Crime Movies',
    endpoint: '/discover/movie', params: { with_genres: '80', sort_by: 'popularity.desc' },
    title: 'Crime Movies — Watch Gangster & Heist Films Online in HD',
    description: 'Stream crime movies online in HD and 4K. Watch gangster sagas, heist thrillers, police procedurals and true-crime dramas across Hindi, English and regional cinema.',
    intro: 'Indian crime cinema is unusually strong in this category — several of the highest rated Hindi films of the last decade sit in this genre rather than in drama.'
  },
  documentary: {
    family: 'movies', kind: 'movie', heading: 'Documentary Films',
    endpoint: '/discover/movie', params: { with_genres: '99', sort_by: 'popularity.desc' },
    title: 'Documentaries — Watch Documentary Films Online in HD',
    description: 'Watch documentaries online in HD — true crime investigations, nature and wildlife films, sports documentaries, music profiles and historical retrospectives.',
    intro: 'Documentary vote counts run far lower than fiction, so ratings on this page are noisier. A 9.0 backed by 200 votes is a much weaker signal than a 7.5 backed by 20,000.'
  },
  family: {
    family: 'movies', kind: 'movie', heading: 'Family Movies',
    endpoint: '/discover/movie', params: { with_genres: '10751', sort_by: 'popularity.desc' },
    title: 'Family Movies — Watch Kids & Family Films Online in HD',
    description: 'Stream family movies online in HD and 4K. Watch animated features, live-action kids films and all-ages adventures that work for children and adults together.',
    intro: 'Everything on this page carries a family rating, which makes it the safest starting point for watching with children. Animation has its own page if you want the format rather than the audience.'
  },
  animation: {
    family: 'movies', kind: 'movie', heading: 'Animated Movies',
    endpoint: '/discover/movie', params: { with_genres: '16', sort_by: 'popularity.desc' },
    title: 'Animated Movies — Watch Animation Films Online in HD & 4K',
    description: 'Watch animated movies online in HD and 4K — Pixar and Disney features, DreamWorks comedies, Japanese anime films and Hindi dubbed animation for kids.',
    intro: 'This page covers animation as a format, so it spans everything from preschool titles to adult-oriented Japanese features. For Japanese animation specifically, the Anime page is the better entry point.'
  },
  '4k': {
    family: 'movies', kind: 'movie', heading: '4K Ultra HD Movies',
    endpoint: '/discover/movie',
    params: { sort_by: 'vote_average.desc', 'vote_count.gte': '2000', 'primary_release_date.gte': '2015-01-01' },
    title: '4K Ultra HD Movies — Watch in 2160p Ultra HD Quality',
    description: 'Watch movies in true 4K Ultra HD. A curated list of highly rated modern releases that hold up at 2160p, with HDR-grade picture and high-bitrate audio where available.',
    intro: 'A 4K stream only helps if the film was finished at that resolution, so this page is restricted to well-reviewed releases from 2015 onward where a genuine Ultra HD master exists.'
  },

  // ── Streaming platform catalogues ───────────────────────────────────
  // Filtered by TMDB watch provider for region IN. Provider ids are verified
  // against /watch/providers/movie?watch_region=IN — see the OTT table in
  // moviezone.js for why network ids cannot be used for these.
  netflix: {
    family: 'movies', kind: 'movie', heading: 'Netflix Movies',
    endpoint: '/discover/movie',
    params: { with_watch_providers: '8', watch_region: 'IN', sort_by: 'popularity.desc' },
    title: 'Netflix Movies in India (2026) — Full List & New Releases',
    description: 'Every movie streaming on Netflix India right now, sorted by popularity. Browse Netflix originals, Bollywood titles and Hollywood licences with ratings, runtimes and full synopses.',
    intro: 'This list is filtered by what Netflix actually carries in India, so it reflects the Indian catalogue rather than the US one — the two differ substantially on licensed films.'
  },
  'prime-video': {
    family: 'movies', kind: 'movie', heading: 'Amazon Prime Video Movies',
    endpoint: '/discover/movie',
    params: { with_watch_providers: '119', watch_region: 'IN', sort_by: 'popularity.desc' },
    title: 'Amazon Prime Video Movies in India (2026) — Full List, New Releases & Top Picks',
    description: 'The complete movie catalogue on Amazon Prime Video India, ranked by popularity. Find Prime originals, regional Indian cinema and international films with ratings and details.',
    intro: 'Prime carries the deepest regional Indian film library of the major platforms, so this page runs long on Tamil, Telugu and Malayalam titles alongside the Hindi and English ones.',
    updated: 'August 2026',
    editorial: [
      {
        h: 'What is on Amazon Prime Video India in 2026',
        p: [
          "Amazon Prime Video is the broadest of the major Indian streaming services when you measure it by language coverage rather than headline titles. Alongside the Hollywood slate and Prime Originals, the India catalogue carries a deep library of Hindi, Tamil, Telugu, Malayalam, Kannada, Marathi, Bengali and Punjabi films, a large share of it licensed from studios that do not sell to any other platform in the country.",
          "The list above is rebuilt from live availability data for the India region, so it reflects what Prime actually holds a licence for today rather than a hand-written list that quietly goes stale. Titles drop off when a licensing window closes and appear the day a new deal starts, which is why a film you watched last month may not be on this page now.",
          "Post-theatrical premieres are Prime's strongest habit in India. Most mid-budget Hindi and South Indian releases reach the service somewhere between four and eight weeks after their theatrical run, and Prime often holds those digital rights outright instead of sharing them with a second platform."
        ]
      },
      {
        h: 'Amazon Prime Video plans and pricing in India',
        p: [
          'Prime Video in India is sold as part of an Amazon Prime membership rather than as a standalone video service, which is why the tiers below bundle shopping and music benefits alongside streaming.'
        ],
        table: {
          caption: 'Amazon Prime membership tiers in India and what each one includes',
          head: ['Plan', 'Price', 'What you get'],
          rows: [
            ['Prime Shopping Edition', '₹399 / year', 'Prime Video with ads on one device, plus Prime shopping benefits and early access to deals'],
            ['Prime Lite', '₹799 / year', 'Prime Video, Prime Music and Prime Reading, with shopping benefits; ad-free viewing needs an upgrade'],
            ['Prime', '₹1,499 / year or ₹299 / month', 'Up to 4K Ultra HD on five devices including two TVs, full shopping benefits, Prime Music and Prime Reading']
          ]
        },
        p2: [
          "Ad-supported playback is now the default on the lower tiers, and ad-free viewing is sold as a separate add-on rather than being included automatically. Amazon also discounts every tier heavily around Prime Day in July, so the annual price you pay in that window is usually well below the list price shown here.",
          'Prices are current as of August 2026. Amazon revises them without much notice, so treat the table as a guide and confirm on Amazon before you subscribe.'
        ]
      },
      {
        h: 'How to find new releases on Prime Video India',
        p: [
          'Prime does not publish a clean "added this month" feed in India, which is the single most common complaint about the service. The practical workaround is to sort by popularity rather than by date: a title that has just landed climbs the popularity ranking within days because everyone searching for it arrives at once. That is exactly how the list at the top of this page is ordered, so recent arrivals cluster near the front.',
          'For anything still in cinemas, check the release date on the title page first. A film in its theatrical window will not be on Prime yet no matter what an aggregator claims, and the digital premiere date is usually announced only a week or two in advance.',
          'If you are tracking a specific upcoming film, the upcoming movies page lists confirmed release dates pulled from live studio data, so a delay shows up there as soon as it is announced.'
        ]
      },
      {
        h: 'Prime Video\u2019s regional Indian library',
        p: [
          'The regional catalogue is where Prime genuinely separates itself in India. Tamil and Telugu cinema in particular arrive on Prime first far more often than on any competitor, and the back catalogue reaches decades further than the other platforms bother to license.',
          'Malayalam film is the other standout. Prime has quietly become the default home for the post-2018 Malayalam wave, including the smaller character-led dramas that never got a wide release outside Kerala. Kannada, Marathi, Bengali and Punjabi are thinner but still present, usually skewed towards recent releases rather than classics.',
          'Most major Hindi and English titles also carry a second audio track, so a Hollywood film will typically offer Hindi dubbed audio alongside the original. Language options appear in the player once a title loads rather than being listed on the catalogue page.'
        ]
      },
      {
        h: 'Prime Video compared with Netflix and JioHotstar in India',
        p: [
          'The three services barely compete on the same ground. Prime is the volume play: the largest overall film library, the deepest regional coverage and the most post-theatrical premieres. JioHotstar owns the Disney, HBO and Star catalogues plus live sport, which makes it the strongest for prestige series and for anyone who follows cricket. Netflix runs the smallest India library of the three but spends the most per title, so its originals slate is heavier even though the licensed catalogue is lighter.',
          'For films specifically, Prime is usually the right first stop in India. For series, JioHotstar and Netflix pull ahead. You can browse each platform\u2019s current catalogue separately from the links under this page.'
        ]
      }
    ],
    faq: [
      {
        q: 'How many movies are on Amazon Prime Video in India?',
        a: 'The India catalogue runs to several thousand films at any given time, and the exact number moves every week as licensing windows open and close. This page lists what is currently available in the India region, ordered by popularity, so it is an accurate live view rather than a fixed count.'
      },
      {
        q: 'What are the latest movies on Amazon Prime Video India?',
        a: 'The newest arrivals sit near the top of the list on this page, because a freshly added title climbs the popularity ranking within a few days of landing. Most Hindi and South Indian theatrical releases reach Prime four to eight weeks after their cinema run.'
      },
      {
        q: 'How much does Amazon Prime Video cost in India?',
        a: 'As of August 2026, Amazon Prime is ₹1,499 per year or ₹299 per month, Prime Lite is ₹799 per year, and the Prime Shopping Edition is ₹399 per year with ad-supported video on a single device. Amazon discounts all three around Prime Day in July.'
      },
      {
        q: 'Is Amazon Prime Video free in India?',
        a: 'No. Prime Video requires an Amazon Prime membership, although Amazon regularly offers a 30-day free trial and bundles Prime with some Airtel and Jio postpaid plans. Certain Amazon miniTV content is free with ads, but that is a separate service from Prime Video.'
      },
      {
        q: 'Does Amazon Prime Video have Tamil and Telugu movies?',
        a: 'Yes, and this is the strongest part of the India catalogue. Prime carries more Tamil, Telugu and Malayalam cinema than any other major platform in India, including a back catalogue that reaches decades further than its competitors license.'
      },
      {
        q: 'Can I watch Amazon Prime Video in 4K in India?',
        a: 'Yes, on the full Prime plan, which supports up to 4K Ultra HD across five devices including two televisions. The Prime Shopping Edition is limited to one device and includes ads, and ad-free playback is sold as a separate add-on.'
      }
    ]
  },
  jiohotstar: {
    family: 'movies', kind: 'movie', heading: 'JioHotstar Movies',
    endpoint: '/discover/movie',
    params: { with_watch_providers: '2336', watch_region: 'IN', sort_by: 'popularity.desc' },
    title: 'JioHotstar Movies List (2026) — New Releases & Full India Catalogue',
    description: 'Movies streaming on JioHotstar in India, sorted by popularity. Browse Disney and HBO licensed films, Hindi releases and regional cinema with ratings, cast and synopses.',
    intro: 'JioHotstar is the merged Disney+ Hotstar and JioCinema service, which is why its catalogue mixes Disney, HBO and Star studio output with a large Indian film library.',
    updated: 'August 2026',
    editorial: [
      {
        h: 'What is on JioHotstar in 2026',
        p: [
          'JioHotstar is the service created when Disney+ Hotstar and JioCinema merged, and the combined catalogue is unlike anything else in India. In one place it holds the Disney and Pixar libraries, Marvel and Star Wars, the HBO and Warner Bros. slate, the Star network back catalogue, Paramount titles, National Geographic, and a very large Indian film library across Hindi, Tamil, Telugu, Malayalam, Kannada, Marathi and Bengali.',
          'The platform reports a library of more than 300,000 hours across 19 languages, which makes it the largest single content pool available to Indian viewers. The list above filters that down to films licensed for the India region right now, ordered by what people are actually watching.',
          'The other half of JioHotstar is live sport, which is not covered on this page. Cricket in particular drives most of the platform\u2019s traffic spikes, and the film catalogue is quieter and more stable than the headline subscriber numbers suggest.'
        ]
      },
      {
        h: 'JioHotstar subscription plans and pricing',
        p: [
          'JioHotstar moved to monthly billing across every tier in January 2026, having previously sold quarterly and annual plans only. The prices below reflect that change.'
        ],
        table: {
          caption: 'JioHotstar plan tiers and pricing in India, effective January 2026',
          head: ['Plan', 'Monthly', 'Quarterly', 'Annual'],
          rows: [
            ['Mobile', '₹79', '₹149', '₹499'],
            ['Super', '₹149', '₹349', '₹1,099'],
            ['Premium', '₹299', '₹699', '₹2,199']
          ]
        },
        p2: [
          'The important detail is what changed alongside the pricing. Hollywood content is now bundled with the Super and Premium tiers for new subscribers, while Mobile users have to buy a separate Hollywood add-on to reach the Marvel, Disney, Pixar, Warner Bros., HBO, Star, Fox and Paramount catalogues. Subscribers who were already on auto-renew kept their earlier pricing and benefits.',
          'Prices are current as of August 2026 and are taken from JioHotstar\u2019s own plan announcement. Check the plans page in the app before subscribing, since tier benefits shift more often than the prices do.'
        ]
      },
      {
        h: 'Where the JioHotstar film catalogue is strongest',
        p: [
          'Disney and Marvel are the obvious answer, and JioHotstar is the only legal home for that catalogue in India. Less obviously, it is also where the HBO and Warner Bros. film library lives, which covers a large slice of prestige American cinema that simply is not licensed elsewhere in the country.',
          'On the Indian side, the Star studio relationship means a steady stream of Hindi theatrical titles, and the regional catalogue is genuinely broad rather than a token selection. Tamil and Telugu coverage is solid without matching Prime, and Malayalam and Marathi are better represented than most viewers expect.',
          'Animation is a quiet strength worth calling out. Between Disney, Pixar and the Star Kids catalogue, JioHotstar has the deepest family film library of any Indian platform, most of it available with Hindi, Tamil and Telugu audio tracks rather than English only.'
        ]
      },
      {
        h: 'How to find new movies on JioHotstar',
        p: [
          'The list on this page is ordered by live popularity, which is the most reliable proxy for "recently added" on a platform that does not publish a clean new-releases feed. A film that has just arrived draws a burst of searches and climbs the ranking within days, so recent additions sit near the top.',
          'For Hindi theatrical releases, the usual gap between cinema and JioHotstar is around six to eight weeks, though Star-backed productions often arrive faster. Disney and Marvel titles follow the global Disney+ schedule, which is typically a little over two months after theatrical release.',
          'If a title you expect is missing, it is almost always a rights issue rather than an error. Individual seasons or films can be pulled while the rest of a franchise stays available, and Hollywood titles will not appear at all for Mobile-tier accounts without the Hollywood add-on.'
        ]
      },
      {
        h: 'JioHotstar compared with Prime Video and Netflix',
        p: [
          'JioHotstar wins on breadth and on studio exclusivity. Nothing else in India carries Disney, Marvel, HBO and Star in one subscription, and the Mobile tier at ₹79 a month is the cheapest way into a major catalogue anywhere in the market.',
          'Prime Video is the stronger choice purely for films, especially regional Indian cinema and post-theatrical premieres. Netflix carries the fewest titles of the three but invests the most per original. If you only subscribe to one and you watch a mix of family films, Hollywood franchises and prestige series, JioHotstar covers the most ground for the money.'
        ]
      }
    ],
    faq: [
      {
        q: 'How much does JioHotstar cost per month?',
        a: 'As of August 2026, JioHotstar Mobile is ₹79 per month, Super is ₹149 per month and Premium is ₹299 per month. Annual plans work out cheaper at ₹499, ₹1,099 and ₹2,199 respectively.'
      },
      {
        q: 'Which JioHotstar plan do I need for Hollywood movies?',
        a: 'Super or Premium. Hollywood content from Marvel, Disney, Pixar, Warner Bros., HBO, Star, Fox and Paramount is bundled with those two tiers for new subscribers. Mobile-tier users have to buy a separate Hollywood add-on, which is only available in the latest Android app and not through Google Play or iTunes billing.'
      },
      {
        q: 'What movies are available on JioHotstar?',
        a: 'The catalogue combines Disney, Pixar, Marvel, Star Wars, HBO and Warner Bros. titles with a large Indian film library across Hindi, Tamil, Telugu, Malayalam, Kannada, Marathi and Bengali. The full list of films currently licensed in India is on this page, ordered by popularity.'
      },
      {
        q: 'Is JioHotstar the same as Disney+ Hotstar?',
        a: 'JioHotstar is the service formed by merging Disney+ Hotstar with JioCinema. Existing Disney+ Hotstar subscriptions carried over, and the combined catalogue is larger than either service was on its own.'
      },
      {
        q: 'Can I watch JioHotstar movies in Hindi?',
        a: 'Yes. Most Hollywood and animated titles carry a Hindi audio track alongside the original, and many also offer Tamil and Telugu. Audio language is selected in the player after a title loads rather than being listed on the catalogue page.'
      },
      {
        q: 'How many hours of content does JioHotstar have?',
        a: 'JioHotstar reports more than 300,000 hours of content across 19 languages, which makes it the largest single library available to viewers in India. That figure includes live sport and television alongside films.'
      }
    ]
  },
  zee5: {
    family: 'movies', kind: 'movie', heading: 'Zee5 Movies',
    endpoint: '/discover/movie',
    params: { with_watch_providers: '232', watch_region: 'IN', sort_by: 'popularity.desc' },
    title: 'Zee5 Movies — Full List, Watch Zee5 Films Online in HD',
    description: 'Every movie on Zee5 India, ranked by popularity. Browse Zee Studios releases, Hindi, Marathi, Bengali, Tamil and Telugu films with ratings, runtimes and full details.',
    intro: 'Zee5 is the strongest of the major platforms for regional-language cinema outside the big four industries, particularly Marathi, Bengali, Gujarati and Punjabi film.'
  },

  // ── Series families → /series/:slug ─────────────────────────────────
  'web-series': {
    family: 'series', kind: 'tv', heading: 'Web Series',
    endpoint: '/discover/tv', params: { sort_by: 'popularity.desc' },
    title: 'Web Series — Watch Latest Web Series Online Free in HD & 4K',
    description: 'Watch the latest web series online in HD and 4K. Stream complete seasons of Hindi, English and Korean shows with episode-by-episode playback and multi-language audio.',
    intro: 'Series pages give you a season and episode selector once opened, and MovieZone remembers where you stopped so the next visit resumes from the right episode.'
  },
  'top-rated-series': {
    family: 'series', kind: 'tv', heading: 'Top Rated Series',
    endpoint: '/tv/top_rated',
    title: 'Top Rated Web Series of All Time — Watch Online in HD',
    description: 'The highest rated television and web series ever made, ranked by audience score. Stream award-winning drama, comedy and limited series online in HD and 4K.',
    intro: 'Long-running shows have an advantage in these rankings because their scores are averaged across a large, self-selected audience. Limited series that hold a high score are usually the safer bet.'
  },
  'trending-series': {
    family: 'series', kind: 'tv', heading: 'Trending Series',
    endpoint: '/trending/tv/week',
    title: 'Trending Web Series This Week — Watch Online in HD & 4K',
    description: 'The web series everyone is watching this week, refreshed continuously. Stream trending Hindi, English and Korean shows online in HD and 4K on MovieZone.',
    intro: 'Weekly momentum rather than all-time quality drives this page, so a mid-season episode drop or a finale can push a show to the top overnight.'
  },
  anime: {
    family: 'series', kind: 'tv', heading: 'Anime',
    endpoint: '/discover/tv',
    params: { with_genres: '16', with_original_language: 'ja', sort_by: 'popularity.desc' },
    title: 'Anime — Watch Anime Series Online Free with Hindi Dub & Sub',
    description: 'Watch anime online in HD with Hindi dubbed, English dubbed and subtitled audio. Stream shounen, isekai, slice-of-life and seasonal simulcast anime series episode by episode.',
    intro: 'Anime titles route to a dedicated anime player with separate sub, English dub and Hindi dub tracks, and season numbering follows the streaming convention rather than the manga arc.'
  },
  kdrama: {
    family: 'series', kind: 'tv', heading: 'Korean Drama',
    endpoint: '/discover/tv',
    params: { with_original_language: 'ko', sort_by: 'popularity.desc' },
    title: 'Korean Drama — Watch K-Drama Online Free with Hindi Sub',
    description: 'Stream Korean dramas online in HD with Hindi and English subtitles. Watch romance, thriller and historical K-drama series with complete season playback.',
    intro: 'Most K-dramas run a single self-contained season of 12 to 20 episodes, so you can start almost anywhere on this page without needing prior context.'
  },
  kids: {
    family: 'series', kind: 'tv', heading: 'Cartoons',
    endpoint: '/discover/tv',
    params: { with_genres: '16,10762', sort_by: 'popularity.desc' },
    title: 'Cartoons — Watch Cartoon Series Online Free in HD',
    description: 'Watch cartoons online in HD with Hindi dubbed audio. Stream animated cartoon series for children with episode selection and safe, all-ages content.',
    intro: 'Every title here carries both the Animation and Kids classification, so live-action children\'s serials never appear on this page. Hindi dubbed audio is available for most of the long-running cartoon series.'
  },
  'zee5-series': {
    family: 'series', kind: 'tv', heading: 'Zee5 Web Series',
    endpoint: '/discover/tv',
    params: { with_watch_providers: '232', watch_region: 'IN', sort_by: 'popularity.desc' },
    title: 'Zee5 Web Series — Watch Zee5 Originals Online in HD',
    description: 'All web series streaming on Zee5 India, ranked by popularity. Watch Zee5 originals and serials in Hindi, Marathi, Bengali, Tamil and Telugu with complete season playback.',
    intro: 'Zee5 mixes short-run originals with very long-running daily serials, so sorting matters here — the originals sit near the top while the serials dominate by sheer episode count.'
  },
  'jiohotstar-series': {
    family: 'series', kind: 'tv', heading: 'JioHotstar Web Series',
    endpoint: '/discover/tv',
    params: { with_watch_providers: '2336', watch_region: 'IN', sort_by: 'popularity.desc' },
    title: 'JioHotstar Web Series — Watch Shows Online in HD & 4K',
    description: 'Web series and shows streaming on JioHotstar India. Watch HBO series, Disney originals, Hotstar Specials and Indian shows with season and episode selection in HD.',
    intro: 'This is where the HBO catalogue lives in India, alongside Hotstar Specials and the Star network back catalogue, so the range runs from prestige drama to daily programming.'
  },
  'netflix-series': {
    family: 'series', kind: 'tv', heading: 'Netflix Series',
    endpoint: '/discover/tv',
    params: { with_watch_providers: '8', watch_region: 'IN', sort_by: 'popularity.desc' },
    title: 'Netflix Series India — Full List, Watch Online in HD & 4K',
    description: 'Every series streaming on Netflix India, sorted by popularity. Browse Netflix originals, Korean drama, anime and licensed international shows with ratings and episode counts.',
    intro: 'Netflix India carries a large share of its global originals slate, so this list overlaps heavily with the international catalogue — the licensed third-party shows are where it differs.'
  }
};

const MOVIE_CATEGORY_SLUGS = Object.keys(CATEGORIES).filter((k) => CATEGORIES[k].family === 'movies');
const SERIES_CATEGORY_SLUGS = Object.keys(CATEGORIES).filter((k) => CATEGORIES[k].family === 'series');

function categoryPath(slug) {
  const cat = CATEGORIES[slug];
  if (!cat) return null;
  return '/' + cat.family + '/' + slug;
}

// ══════════════════════════════════════════════════════════════════════
//  SHARED PAGE SHELL
//  Styles are inlined deliberately: these pages are landing surfaces that
//  must paint fast on a cold cache, and the SPA stylesheet is ~230 KB of
//  rules built for a completely different DOM.
//
//  Small screens (the rules at the end of the block; explained here because
//  this CSS ships inline in every page, comments included):
//   • .hero-copy min-width:0 ≤640px — its 280px minimum is wider than the hero
//     leaves under ~360px (320 - 2x20 wrap - 2x20 hero padding = 240), and .hero
//     clips, so the right 20-40px of the title, tagline and synopsis were cut off.
//   • .player-shell full-bleed ≤640px — 40px more picture on a phone.
//   • Landscape phones: 16:9 at full width is taller than the screen under the
//     sticky 62px bar, so .player-frame narrows until it fits, centred on black.
//   • ≤400px: the 158px / 122px track minimums allowed ONE column, i.e.
//     full-width posters; two columns instead.
//   • (pointer:coarse): server pills and the episode form at a 44px target.
//   • overflow-wrap on body: an overlong word wraps instead of widening the page.
//   • ≤960px header: the six browse links wrapped onto a second line inside the
//     fixed 62px bar on landscape phones (667x375 measured), spilling over the
//     breadcrumb. They stay on one row and scroll sideways instead, with 44px-tall
//     tap targets; under 640px nav.top is hidden as before.
// ══════════════════════════════════════════════════════════════════════

const BASE_CSS = `
*,*::before,*::after{box-sizing:border-box}
@font-face{font-family:Outfit;src:url(/fonts/outfit-latin-var.woff2) format('woff2');font-weight:100 900;font-display:swap}
@font-face{font-family:Bebas;src:url(/fonts/bebas-neue-latin-400.woff2) format('woff2');font-display:swap}
html{-webkit-text-size-adjust:100%;scroll-padding-top:80px;color-scheme:dark}
:focus-visible{outline:2px solid #ffdb96;outline-offset:3px}
body{margin:0;background:#03030a;color:#f2f2f5;font-family:Outfit,system-ui,-apple-system,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;line-height:1.6;overflow-wrap:break-word}
a{color:#ecc57f;text-decoration:none}
a:hover,a:focus-visible{text-decoration:underline}
img{max-width:100%;display:block}
.wrap{max-width:1140px;margin:0 auto;padding:0 20px}
.skip{position:absolute;left:-9999px}
.skip:focus{left:12px;top:12px;z-index:100;background:#ecc57f;color:#000;padding:10px 16px;border-radius:8px}
header.bar{border-bottom:1px solid rgba(255,255,255,.09);background:rgba(5,5,12,.96);position:sticky;top:0;z-index:20}
header.bar .wrap{display:flex;align-items:center;gap:16px;height:62px}
.brand{display:flex;align-items:center;gap:0;font:400 1.55rem/1 Bebas,Outfit,sans-serif;letter-spacing:.1em;color:#fffaf1}
.brand img{margin-right:9px;width:32px;height:auto}.brand:hover{text-decoration:none}
nav.top{margin-left:auto;display:flex;gap:18px;flex-wrap:wrap}
nav.top a{color:rgba(255,255,255,.72);font-size:.9rem;font-weight:600}
nav.top a:hover{color:#ecc57f}
@media (max-width:960px){
  .brand{flex-shrink:0}
  nav.top{flex-wrap:nowrap;min-width:0;overflow-x:auto;scrollbar-width:none;-webkit-overflow-scrolling:touch}
  nav.top::-webkit-scrollbar{display:none}
  nav.top a{white-space:nowrap;padding:10px 0}
}
.crumbs{font-size:.82rem;color:rgba(255,255,255,.5);padding:18px 0 0}
.crumbs ol{list-style:none;display:flex;flex-wrap:wrap;gap:8px;margin:0;padding:0}
.crumbs li::after{content:'/';margin-left:8px;color:rgba(255,255,255,.25)}
.crumbs li:last-child::after{content:''}
.hero{position:relative;border-radius:18px;overflow:hidden;margin:20px 0 0;background:#0b0b16;box-shadow:inset 0 0 0 1px #fff2}
.hero-bg-pic{display:contents}
.hero-bg{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:.74}
.hero-veil{position:absolute;inset:0;background:linear-gradient(105deg,rgba(3,3,10,.96) 12%,rgba(3,3,10,.76) 52%,rgba(3,3,10,.3) 100%)}
.hero-in{position:relative;display:flex;gap:28px;padding:30px;flex-wrap:wrap}
/*  align-self is the fix, not the width.
 *
 *  .hero-in is a flex row, and a flex item's default cross-axis behaviour is
 *  align-items:stretch. flex:0 0 214px pins the WIDTH, so the poster looked
 *  correctly sized — but nothing pinned the height, so the <img> was stretched to
 *  match .hero-copy, which is as tall as the title, tagline, facts, chips,
 *  synopsis and CTA stacked up. On a long synopsis that is 700px+ against an
 *  intrinsic 321px, and the artwork was visibly distorted.
 *
 *  align-self:flex-start takes it out of the stretch, height:auto restores the
 *  intrinsic ratio from the width/height attributes, and aspect-ratio + object-fit
 *  keep it correct even if TMDB ever returns art that is not exactly 2:3. */
.poster{width:214px;flex:0 0 214px;align-self:flex-start;height:auto;aspect-ratio:2/3;object-fit:cover;border-radius:14px;box-shadow:0 18px 44px rgba(0,0,0,.6);background:#14141f}
.hero-copy{flex:1 1 380px;min-width:280px}
/* ── Watch page ── */
.player-shell{margin:20px 0 0;border-radius:18px;overflow:hidden;background:#000;box-shadow:0 18px 44px rgba(0,0,0,.6)}
.player-frame{position:relative;width:100%;aspect-ratio:16/9;background:#000}
.player-frame iframe{position:absolute;inset:0;width:100%;height:100%;border:0;display:block}
.srv{display:flex;flex-wrap:wrap;gap:9px;margin:16px 0 0;padding:0;list-style:none}
.srv li{margin:0}
.srv a,.srv span{display:inline-block;padding:8px 15px;border-radius:999px;font-size:.85rem;font-weight:700;text-decoration:none;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.06);color:#e8e8f0}
.srv a:hover{border-color:rgba(236,197,127,.45);background:rgba(236,197,127,.12);color:#fff}
.srv span{border-color:#ecc57f;background:rgba(236,197,127,.16);color:#ecc57f}
.watch-note{color:#a9a9bb;font-size:.86rem;margin:12px 0 0;line-height:1.6}
/* ── Ad slot ──
   min-height is reserved up front for the same reason the SPA reserves it: the
   widget is written in by a third-party script seconds later, and an unreserved
   insert of that size would shove everything below it down while someone is
   reading. Collapsed to nothing for visitors the gate turns ads off for.
   The 30px top margin is not cosmetic — it keeps the banner off the server
   pills and the episode form. An ad touching a control farms misclicks, which
   reads as revenue for a week and then costs CPM. */
.ad-slot{margin:30px 0 0;min-height:300px}
.ad-label{display:block;font-size:.68rem;letter-spacing:.09em;text-transform:uppercase;opacity:0;height:18px;line-height:18px;color:#8b8b9c}
.ad-slot.is-filled .ad-label{opacity:1}
@media (max-width:1024px){.ad-slot{min-height:360px}}
@media (max-width:640px){.ad-slot{min-height:440px}}
html.mz-no-ads .ad-slot{display:none}
.ep-form{display:flex;flex-wrap:wrap;gap:9px;align-items:center;margin:14px 0 0;color:#c9c9d6;font-size:.86rem}
.ep-form input{width:74px;padding:7px 10px;border-radius:9px;border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.05);color:#fff;font:inherit}
.ep-form button{padding:8px 16px;border-radius:999px;border:1px solid rgba(236,197,127,.5);background:rgba(236,197,127,.16);color:#ecc57f;font-weight:700;cursor:pointer;font:inherit}
h1{font-size:clamp(1.65rem,4vw,2.7rem);line-height:1.1;margin:0 0 12px;color:#fffaf1;letter-spacing:-.03em;text-wrap:balance}
.hero h1{font:400 clamp(2.25rem,5vw,4rem)/1.03 Bebas,Outfit,sans-serif;letter-spacing:.016em;overflow-wrap:anywhere}
.tagline{color:#ecc57f;font-style:italic;margin:0 0 14px;font-size:.98rem}
.facts{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 16px;padding:0;list-style:none}
.facts li{background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.13);border-radius:999px;padding:5px 13px;font-size:.82rem;font-weight:600}
.facts li.rate{background:rgba(236,197,127,.15);border-color:rgba(236,197,127,.4);color:#ecc57f}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 18px;padding:0;list-style:none}
.chips a{display:inline-block;background:#eec77f10;border:1px solid #ecc57f42;border-radius:8px;padding:5px 12px;font-size:.82rem;color:#f8deb0;font-weight:500}
.synopsis{color:rgba(255,255,255,.82);margin:0 0 20px;max-width:62ch}
.cta{display:inline-flex;align-items:center;gap:9px;background:linear-gradient(115deg,#ffe4a9,#e6b86c);color:#08080f;font-weight:800;padding:13px 26px;border-radius:999px;font-size:1rem;box-shadow:0 5px 18px #0004}
.cta:hover{text-decoration:none;filter:brightness(1.07)}
.cta-note{display:block;margin-top:10px;font-size:.8rem;color:rgba(255,255,255,.65)}
section{margin:44px 0}
h2{font-size:clamp(1.3rem,2.25vw,1.7rem);line-height:1.25;letter-spacing:-.025em;font-weight:650;margin:0 0 14px;color:#fffaf1}
section>h2{border-left:3px solid #ecc57f;padding-left:.7em}
h3{font-size:1.04rem;margin:0 0 8px;color:#fff}
.lede{color:rgba(255,255,255,.66);margin:0 0 20px;max-width:78ch}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(158px,1fr));gap:18px;padding:0;margin:0;list-style:none}
.card{background:#101118;border:1px solid rgba(255,255,255,.08);border-radius:13px;overflow:hidden;height:100%;display:flex;flex-direction:column}
.card:hover{border-color:rgba(236,197,127,.42)}
.card a.thumb{display:block;position:relative;aspect-ratio:2/3;background:#14141f}
.card a.thumb img{width:100%;height:100%;object-fit:cover}
.card-b{padding:11px 12px 13px}
.card-t{font-size:.9rem;font-weight:700;margin:0 0 5px;color:#fff;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.card-t a{color:#fff}
.card-m{font-size:.76rem;color:rgba(255,255,255,.69);display:flex;gap:9px;flex-wrap:wrap}
.card-m .r{color:#ecc57f;font-weight:700}
.cast{display:grid;grid-template-columns:repeat(auto-fill,minmax(122px,1fr));gap:16px;padding:0;margin:0;list-style:none}
.cast li{background:#101118;border:1px solid rgba(255,255,255,.08);border-radius:11px;overflow:hidden}
.cast img{aspect-ratio:2/3;object-fit:cover;width:100%;background:#14141f}
.cast .nm{padding:9px 10px;font-size:.82rem;font-weight:700;color:#fff}
.cast .ch{padding:0 10px 10px;font-size:.74rem;color:rgba(255,255,255,.5)}
.facts-table{width:100%;border-collapse:collapse;font-size:.9rem}
.facts-table th,.facts-table td{text-align:left;padding:11px 0;border-bottom:1px solid rgba(255,255,255,.07);vertical-align:top}
.facts-table th{width:190px;color:rgba(255,255,255,.55);font-weight:600}
.pill-links{display:flex;flex-wrap:wrap;gap:10px;padding:0;margin:0;list-style:none}
.pill-links a{display:inline-block;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12);border-radius:999px;padding:8px 16px;font-size:.86rem;font-weight:600;color:rgba(255,255,255,.82)}
.pill-links a:hover{border-color:rgba(236,197,127,.5);color:#ecc57f;text-decoration:none}
.pager{display:flex;gap:12px;align-items:center;margin-top:26px;flex-wrap:wrap}
.pager a{background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.14);border-radius:10px;padding:10px 18px;font-weight:700;font-size:.88rem}
.pager span{color:rgba(255,255,255,.65);font-size:.86rem}
footer.foot{border-top:1px solid rgba(255,255,255,.09);margin-top:56px;padding:30px 0 40px;color:rgba(255,255,255,.5);font-size:.86rem}
footer.foot .brand{width:fit-content;margin-bottom:28px}
footer.foot h3{font-size:.74rem;letter-spacing:1.4px;text-transform:uppercase;color:rgba(255,255,255,.62);margin:0 0 12px}
.foot-cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:28px;margin-bottom:26px}
.foot-cols ul{list-style:none;padding:0;margin:0;display:flex;flex-direction:column;gap:8px}
.foot-cols a{color:rgba(255,255,255,.66);font-size:.87rem}
.empty{background:#101118;border:1px solid rgba(255,255,255,.09);border-radius:13px;padding:34px;text-align:center;color:rgba(255,255,255,.6)}
.editorial{margin:52px 0}
.editorial h2{margin:34px 0 10px}
.editorial h2:first-child{margin-top:0}
.editorial p{color:rgba(255,255,255,.72);max-width:78ch;margin:0 0 14px}
.editorial-list{margin:0 0 16px;padding-left:20px;color:rgba(255,255,255,.72);max-width:78ch}
.editorial-list li{margin-bottom:7px}
.table-wrap{overflow-x:auto;margin:0 0 18px}
.editorial-table{min-width:520px}
.editorial-table thead th{color:rgba(255,255,255,.5);font-size:.78rem;letter-spacing:.6px;text-transform:uppercase;border-bottom:1px solid rgba(255,255,255,.16)}
.editorial-table tbody th{width:auto;color:#fff;font-weight:700;padding-right:18px}
.updated{color:rgba(255,255,255,.62);font-size:.82rem;margin:0 0 6px}
.faq dt{font-weight:700;color:#fff;margin:20px 0 6px;font-size:.98rem}
.faq dd{margin:0;color:rgba(255,255,255,.7);max-width:78ch}
.pager-cur{background:rgba(236,197,127,.16);border:1px solid rgba(236,197,127,.42);border-radius:10px;padding:10px 16px;font-weight:800;color:#ecc57f}
.pager-gap{padding:0 2px;color:rgba(255,255,255,.3)}
.faq dt{font-weight:700;color:#fff;margin:18px 0 6px;font-size:.98rem}
.faq dd{margin:0;color:rgba(255,255,255,.7);max-width:78ch}
.cta-sec{display:inline-flex;align-items:center;gap:8px;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.16);border-radius:10px;padding:10px 20px;font-weight:700;font-size:.9rem}
.link-cols{columns:3 200px;column-gap:26px;padding:0;margin:0;list-style:none}
.link-cols li{break-inside:avoid;margin-bottom:9px}
.link-cols a{color:rgba(255,255,255,.78);font-size:.88rem}
.az{display:flex;flex-wrap:wrap;gap:7px;padding:0;margin:0;list-style:none}
.az a{display:inline-block;min-width:38px;text-align:center;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.13);border-radius:8px;padding:7px 10px;font-weight:700;font-size:.85rem;text-transform:uppercase;color:rgba(255,255,255,.8)}
.az a:hover{border-color:rgba(236,197,127,.5);color:#ecc57f;text-decoration:none}
@media (max-width:640px){
  .hero-in{gap:16px}
  .facts-table th{width:120px}
  header.bar .wrap{gap:18px;height:58px}
  .brand{font-size:1.23rem}.brand img{width:26px;margin-right:6px}
  nav.top{gap:16px;mask-image:linear-gradient(90deg,#000 90%,transparent);padding-right:14px}
  nav.top a{font-size:.85rem}
  .hero-veil{background:linear-gradient(0deg,#06070d 12%,#06070ddb 57%,#06070d44)}
  .hero-in{padding:16px}
  .poster{width:110px;flex-basis:110px}
  .hero .cta{justify-content:center;width:100%}
  .facts,.chips{gap:6px}
  .facts li{padding:4px 10px}
  .pager{gap:8px}
  .pager a,.pager-cur{padding:10px 13px}
  .hero-copy{min-width:0}
  .player-shell{margin-left:-20px;margin-right:-20px;border-radius:0}
}
@media (orientation:landscape) and (max-height:540px){
  .player-frame{width:min(100%,calc((100vh - 74px) * 16 / 9));margin:0 auto}
}
@media(max-width:319px){
  .wrap{padding-inline:12px}
  .player-shell{margin-inline:-12px}
  .foot-cols{grid-template-columns:minmax(0,1fr)}
  .card-b{padding:8px}
  .card-m{gap:5px}
  .srv a,.srv span{overflow-wrap:anywhere;max-width:100%}
}
@media (max-width:400px){
  .grid,.cast{grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
}
@media (pointer:coarse){
  .srv a,.srv span{padding:11px 16px}
  .ep-form input,.ep-form button{min-height:44px}
}
.card:focus-within{border-color:#ecc57f}
.card a.thumb:focus-visible{outline-offset:-3px}
.srv span,.pager-cur{background:#ecc57f;color:#211707}
.srv a,.srv span,.ep-form button{min-height:44px;align-content:center}
@media(hover:hover) and (prefers-reduced-motion:no-preference){
  .card,.cta,.pill-links a,.az a{transition:transform .24s ease,border-color .24s}
  .card:hover,.cta:hover,.pill-links a:hover,.az a:hover{transform:translateY(-3px)}
}
`.replace(/\n\s*/g, '');

/** Header + breadcrumb + footer are identical on every SSR page. */
/*  ══════════════════════════════════════════════════════════════════════
 *  SERVER-RENDERED AD LAYER  (opt-in per page, via renderShell({ ads: true }))
 *  ══════════════════════════════════════════════════════════════════════
 *  WHICH UNITS, AND WHY NOT ALL OF THEM
 *
 *  • Native Banner — yes. On a watch page this is the best slot on the site:
 *    the visitor is parked here for two hours, so a banner under the player is
 *    seen without ever being in the way.
 *
 *  • Popunder — yes, but capped. It shares mz_ad_pop_at with the SPA, so a
 *    visitor who already got one while browsing does NOT get a second one when
 *    they hit play. That single decision is the difference between a site people
 *    return to and one they do not: the first popunder earns, the third is why
 *    someone installs an ad blocker.
 *
 *  • Social Bar — deliberately NOT here. It is a floating widget, and this is the
 *    one page where the visitor is watching something full-screen-ish. A bar
 *    hovering over the video is the definition of the irritation we are avoiding.
 *    It stays on the SPA, where there is nothing to cover.
 *
 *  The page still needs zero JavaScript to play: the iframe, the server links and
 *  the episode form are all plain HTML. This layer is purely additive, and
 *  watch-page-check.js asserts exactly that rather than "no scripts at all".
 *
 *  Hosts here must also be in AD_HOSTS in sw.js, and the two regexes must match
 *  index.html's copies byte-for-byte — ad-gate-check.js enforces both.
 *  ══════════════════════════════════════════════════════════════════════ */
const AD_NATIVE_CONTAINER = 'container-6c53da276868df37c1f0c6fc771e2d97';
const AD_NATIVE_SRC = 'https://pl30971625.profitableratecpmnetwork.com/6c53da276868df37c1f0c6fc771e2d97/invoke.js';
const AD_POPUNDER_SRC = 'https://pl30971623.profitableratecpmnetwork.com/c7/2e/b8/c72eb8605ed50b20e9de4938ed2680fe.js';
const AD_POP_CAP_KEY = 'mz_ad_pop_at';
const AD_POP_CAP_MS = 30 * 60 * 1000;

/** The inline slot the native widget renders into. Placed by the page. */
function adSlot() {
  return '<aside class="ad-slot" aria-label="Advertisement">'
    + '<span class="ad-label">Sponsored</span>'
    + '<div id="' + AD_NATIVE_CONTAINER + '"></div>'
    + '</aside>';
}

/** Head loader. String.raw so the regex backslashes survive verbatim. */
function adLoaderScript() {
  return '<script data-mz-ads="1">' + String.raw`
(function(){
  var ua = navigator.userAgent || '', host = location.hostname, d = document;
  var CRAWLER_RE = /googlebot|bingbot|yandex(?:bot|images)|duckduckbot|baiduspider|applebot|facebookexternalhit|twitterbot|linkedinbot|slackbot|telegrambot|ahrefsbot|semrushbot|mj12bot|dotbot|petalbot|bytespider|uptimerobot|pingdom|statuscake/i;
  var TV_UA_RE = /\b(?:smart-?tv|smarttv|googletv|android\s*tv|appletv|tvos|crkey|roku|web0?s|tizen|vidaa|hbbtv|netcast|viera|bravia|aquos)\b|\bAFT[A-Z0-9]/i;
  var local = /^(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)$/.test(host)
    || /^(?:192\.168\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host);
  // AD STATE — this SSR watch/detail layer only ever carried the Native Banner
  // and the (capped) Popunder; the Social Bar deliberately never ran here. Both
  // of those units are currently switched OFF site-wide, so this layer stays
  // paused: nothing is injected, the slot collapses via mz-no-ads. The live
  // Social Bar runs on the SPA (index.html). If the Native Banner or Popunder is
  // ever re-enabled, flip this to false to bring them back on the watch pages.
  var PAUSED = true;
  var enabled = !PAUSED && !local && !CRAWLER_RE.test(ua) && !TV_UA_RE.test(ua);
  window.__mzAds = { enabled: enabled, injected: [], blocked: [], capped: [] };
  if (!enabled) { d.documentElement.className += ' mz-no-ads'; return; }

  function add(src, cfasync, name) {
    var s = d.createElement('script');
    s.src = src; s.async = true;
    if (cfasync === false) s.setAttribute('data-cfasync', 'false');
    s.onerror = function () { window.__mzAds.blocked.push(name); };
    (d.body || d.head).appendChild(s);
    window.__mzAds.injected.push(name);
  }

  // Native banner: only once its slot is close, so the impression is one a
  // human could actually see.
  function watch() {
    var slot = d.querySelector('.ad-slot');
    if (!slot) return;
    var box = d.getElementById('${AD_NATIVE_CONTAINER}');
    var fill = function () {
      add('${AD_NATIVE_SRC}', false, 'native');
      if (!box) return;
      if (box.childElementCount > 0) { slot.className += ' is-filled'; return; }
      if (!window.MutationObserver) return;
      var mo = new MutationObserver(function () {
        if (box.childElementCount > 0) { mo.disconnect(); slot.className += ' is-filled'; }
      });
      mo.observe(box, { childList: true });
    };
    if (!('IntersectionObserver' in window)) { fill(); return; }
    var io = new IntersectionObserver(function (e) {
      for (var i = 0; i < e.length; i++) {
        if (e[i].isIntersecting) { io.disconnect(); fill(); return; }
      }
    }, { rootMargin: '400px' });
    io.observe(slot);
  }
  if (d.readyState === 'loading') d.addEventListener('DOMContentLoaded', watch, { once: true });
  else watch();

  // Popunder: once per visit, shared with the SPA. Fails open if storage throws
  // (Safari private mode) — storage must never decide whether an ad loads.
  var popDone = false;
  function pop() {
    if (popDone) return;
    popDone = true;
    try {
      var at = Number(localStorage.getItem('${AD_POP_CAP_KEY}') || 0);
      if (at > 0 && (Date.now() - at) < ${AD_POP_CAP_MS}) {
        window.__mzAds.capped.push('popunder');
        return;
      }
      localStorage.setItem('${AD_POP_CAP_KEY}', String(Date.now()));
    } catch (e) {}
    add('${AD_POPUNDER_SRC}', undefined, 'popunder');
  }
  var EV = ['pointerdown', 'keydown', 'touchstart'];
  function once() { EV.forEach(function (t) { window.removeEventListener(t, once, true); }); pop(); }
  EV.forEach(function (t) { window.addEventListener(t, once, { capture: true, passive: true, once: true }); });
  setTimeout(pop, 3000);
})();
` + '</script>';
}

function renderShell(opts) {
  const {
    title, description, canonicalPath, ogImage, ogType = 'website',
    schemas = [], breadcrumbs = [], body, robots = 'index, follow, max-image-preview:large',
    ads = false
  } = opts;

  const canonical = SITE_URL + canonicalPath;
  const image = ogImage || LOGO_URL;
  const brandLink = '<a class="brand" href="/" aria-label="MovieZone home"><img class="mz-monogram" src="/moviezone-logo.webp?v=3" width="38" height="34" alt="">MOVIE<span>ZONE</span></a>';

  const crumbHtml = breadcrumbs.length
    ? '<nav class="crumbs" aria-label="Breadcrumb"><ol>'
      + breadcrumbs.map((c, i) => {
        const isLast = i === breadcrumbs.length - 1;
        return '<li>' + (isLast || !c.path
          ? '<span aria-current="page">' + esc(c.name) + '</span>'
          : '<a href="' + esc(c.path) + '">' + esc(c.name) + '</a>') + '</li>';
      }).join('')
      + '</ol></nav>'
    : '';

  const breadcrumbSchema = breadcrumbs.length > 1 ? {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: breadcrumbs.map((c, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: c.name,
      item: c.path ? SITE_URL + c.path : undefined
    }))
  } : null;

  const allSchemas = (breadcrumbSchema ? [breadcrumbSchema] : []).concat(schemas).filter(Boolean);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#f5c518">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta name="robots" content="${esc(robots)}">
<link rel="canonical" href="${esc(canonical)}">
<meta property="og:type" content="${esc(ogType)}">
<meta property="og:site_name" content="${esc(SITE_NAME)}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${esc(canonical)}">
<meta property="og:image" content="${esc(image)}">
<meta property="og:locale" content="en_IN">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(description)}">
<meta name="twitter:image" content="${esc(image)}">
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png?v=3">
<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png?v=3">
<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png?v=3">
<link rel="manifest" href="/manifest.json">
<link rel="preconnect" href="https://image.tmdb.org">
<link rel="dns-prefetch" href="https://image.tmdb.org">
<style>${BASE_CSS}</style>
${ads ? adLoaderScript() : ''}
${allSchemas.map((s) => '<script type="application/ld+json">' + jsonLdScript(s) + '</script>').join('\n')}
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="bar">
  <div class="wrap">
    ${brandLink}
    <nav class="top" aria-label="Browse">
      <a href="/movies/trending">Trending</a>
      <a href="/movies/bollywood">Bollywood</a>
      <a href="/movies/hollywood">Hollywood</a>
      <a href="/series/web-series">Web Series</a>
      <a href="/series/anime">Anime</a>
      <a href="/movies/top-rated">Top Rated</a>
    </nav>
  </div>
</header>
<div class="wrap">${crumbHtml}</div>
<main id="main">
${body}
</main>
<footer class="foot">
  <div class="wrap">
    ${brandLink}
    <div class="foot-cols">
      <div>
        <h3>Movies by industry</h3>
        <ul>
          <li><a href="/movies/bollywood">Bollywood movies</a></li>
          <li><a href="/movies/hollywood">Hollywood movies</a></li>
          <li><a href="/movies/south">South Indian movies</a></li>
          <li><a href="/movies/tollywood">Tollywood movies</a></li>
        </ul>
      </div>
      <div>
        <h3>Movies by genre</h3>
        <ul>
          <li><a href="/movies/action">Action movies</a></li>
          <li><a href="/movies/comedy">Comedy movies</a></li>
          <li><a href="/movies/horror">Horror movies</a></li>
          <li><a href="/movies/thriller">Thriller movies</a></li>
          <li><a href="/movies/romance">Romance movies</a></li>
          <li><a href="/movies/scifi">Sci-Fi movies</a></li>
        </ul>
      </div>
      <div>
        <h3>Series &amp; shows</h3>
        <ul>
          <li><a href="/series/web-series">Web series</a></li>
          <li><a href="/series/anime">Anime</a></li>
          <li><a href="/series/kdrama">Korean drama</a></li>
          <li><a href="/series/kids">Cartoons</a></li>
          <li><a href="/collection">Franchises in order</a></li>
        </ul>
      </div>
      <div>
        <h3>By platform</h3>
        <ul>
          <li><a href="/movies/netflix">Netflix movies</a></li>
          <li><a href="/movies/prime-video">Prime Video movies</a></li>
          <li><a href="/movies/jiohotstar">JioHotstar movies</a></li>
          <li><a href="/movies/zee5">Zee5 movies</a></li>
          <li><a href="/series/zee5-series">Zee5 web series</a></li>
          <li><a href="/series/jiohotstar-series">JioHotstar shows</a></li>
        </ul>
      </div>
      <div>
        <h3>Discover</h3>
        <ul>
          <li><a href="/movies/trending">Trending this week</a></li>
          <li><a href="/movies/top-rated">Top rated of all time</a></li>
          <li><a href="/movies/4k">4K Ultra HD</a></li>
          <li><a href="/movies/upcoming">Upcoming releases</a></li>
          <li><a href="/browse">Browse every title A-Z</a></li>
        </ul>
      </div>
    </div>
    <nav aria-label="All categories" style="margin:0 0 22px">
      <h3>All categories</h3>
      <ul class="link-cols">
        ${MOVIE_CATEGORY_SLUGS.concat(SERIES_CATEGORY_SLUGS)
    .map((s) => '<li><a href="' + esc(categoryPath(s)) + '">' + esc(CATEGORIES[s].heading) + '</a></li>')
    .join('')}
      </ul>
    </nav>
    <p>&copy; 2025-2026 ${esc(SITE_NAME)}. All rights reserved.</p>
    <!-- Attribution notice required verbatim by the TMDB API Terms of Use.
         Do not reword: TMDB specifies this exact sentence. -->
    <p>This product uses the
      <a href="https://www.themoviedb.org/" rel="noopener noreferrer nofollow" target="_blank">TMDb API</a>
      but is not endorsed or certified by TMDb.</p>
  </div>
</footer>
</body>
</html>`;
}

/**
 * Decide whether a list item is a movie or a series.
 * Precedence matters. An explicit media_type is authoritative; failing that,
 * the item's own field shape wins over the calling page's default, because
 * mixed endpoints (/trending/all, recommendations) return both kinds and a
 * TV item linked as /movie/<id> would 404 or redirect to the wrong title.
 */
function resolveKind(item, kindHint) {
  if (!item) return kindHint || 'movie';
  if (item.media_type === 'tv' || item.media_type === 'movie') return item.media_type;
  if (item.first_air_date && !item.release_date) return 'tv';
  if (item.release_date && !item.first_air_date) return 'movie';
  if (item.name && !item.title) return 'tv';
  return kindHint || 'movie';
}

/** One poster card. Used by category grids and "similar titles" rails. */
function renderCard(item, kindHint, priority = false) {
  const kind = resolveKind(item, kindHint);

  const title = titleOf(item);
  if (!title) return '';
  const href = detailPath(kind, item);
  const year = yearOf(item);
  const rating = ratingOf(item);
  const poster = item.poster_path
    ? IMG_POSTER + item.poster_path
    : null;

  return '<li class="card">'
    + '<a class="thumb" href="' + esc(href) + '" aria-label="' + esc(title + (year ? ' (' + year + ')' : '')) + '">'
    + (poster
      ? '<img src="' + esc(poster) + '" alt="' + esc(title + ' poster') + '" width="342" height="513" '
        + (priority ? 'loading="eager" fetchpriority="high"' : 'loading="lazy"') + ' decoding="async">'
      : '<span style="display:flex;align-items:center;justify-content:center;height:100%;color:#3a3a52;font-weight:800">MZ</span>')
    + '</a>'
    + '<div class="card-b">'
    + '<p class="card-t"><a href="' + esc(href) + '">' + esc(title) + '</a></p>'
    + '<p class="card-m">'
    + (rating ? '<span class="r">★ ' + esc(rating) + '</span>' : '')
    + (year ? '<span>' + esc(year) + '</span>' : '')
    + '<span>' + esc(kind === 'tv' ? 'Series' : 'Movie') + '</span>'
    + '</p></div></li>';
}

// ══════════════════════════════════════════════════════════════════════
//  DETAIL PAGE
// ══════════════════════════════════════════════════════════════════════

/**
 * India streaming availability from TMDB's watch/providers payload.
 * This is the block that makes a detail page answer a real query
 * ("where can I watch X in India") instead of restating the TMDB overview
 * that a few hundred other sites already publish verbatim.
 */
function watchProvidersIN(item) {
  const box = item && item['watch/providers'] && item['watch/providers'].results;
  const region = box && (box.IN || box.US);
  if (!region) return null;
  const pick = (list) => [...new Set((list || []).map((p) => p && p.provider_name).filter(Boolean))];
  const out = {
    region: box && box.IN ? 'India' : 'the US',
    stream: pick(region.flatrate),
    rent: pick(region.rent),
    buy: pick(region.buy),
    free: pick(region.ads).concat(pick(region.free))
  };
  return (out.stream.length || out.rent.length || out.buy.length || out.free.length) ? out : null;
}

/** Official trailer key, if TMDB has one. Linked, not embedded — keeps LCP low. */
function trailerOf(item) {
  const vids = (item && item.videos && item.videos.results) || [];
  const yt = vids.filter((v) => v && v.site === 'YouTube' && v.key);
  const best = yt.find((v) => v.type === 'Trailer' && v.official)
    || yt.find((v) => v.type === 'Trailer')
    || yt.find((v) => v.type === 'Teaser');
  return best ? { key: best.key, name: best.name || 'Official trailer' } : null;
}

/** India certification (U / UA / A) from release_dates or content_ratings. */
function certificationIN(item, isTv) {
  if (isTv) {
    const rows = (item.content_ratings && item.content_ratings.results) || [];
    const row = rows.find((r) => r && r.iso_3166_1 === 'IN');
    return (row && row.rating) || '';
  }
  const rows = (item.release_dates && item.release_dates.results) || [];
  const row = rows.find((r) => r && r.iso_3166_1 === 'IN');
  const entry = ((row && row.release_dates) || []).find((d) => d && d.certification);
  return (entry && entry.certification) || '';
}

/** Dubbed/original audio, phrased for the query it answers. */
function audioLanguages(item) {
  return (item.spoken_languages || [])
    .map((l) => l && (l.english_name || l.name))
    .filter(Boolean);
}

/**
 * Page-specific Q&A. Every answer is built from this title's own data, so the
 * block is unique per page rather than boilerplate — and it is FAQPage-eligible.
 */
function buildFaq(item, kind, providers, langNames, cert, runtimeMins) {
  const title = titleOf(item);
  const year = yearOf(item);
  const isTv = kind === 'tv';
  const label = title + (year ? ' (' + year + ')' : '');
  const faq = [];

  if (providers) {
    const parts = [];
    if (providers.stream.length) parts.push('included with a subscription on ' + providers.stream.join(', '));
    if (providers.free.length) parts.push('free with ads on ' + providers.free.join(', '));
    if (providers.rent.length) parts.push('available to rent on ' + providers.rent.join(', '));
    if (providers.buy.length) parts.push('available to buy on ' + providers.buy.join(', '));
    faq.push({
      q: 'Where can I watch ' + label + ' in ' + providers.region + '?',
      a: label + ' is ' + parts.join('; ') + '. Availability is checked against live streaming data and can change when a licensing window ends.'
    });
  } else {
    faq.push({
      q: 'Where can I watch ' + label + '?',
      a: 'No Indian streaming licence is listed for ' + label + ' right now. This page updates automatically when a platform picks it up, so it is worth re-checking after a new release window opens.'
    });
  }

  if (langNames.length) {
    faq.push({
      q: 'Is ' + title + ' available in Hindi?',
      a: langNames.indexOf('Hindi') >= 0
        ? 'Yes — ' + title + ' has a Hindi audio track alongside ' + (langNames.filter((l) => l !== 'Hindi').join(', ') || 'the original audio') + '.'
        : title + ' is listed with ' + langNames.join(', ') + ' audio. A Hindi dub is not part of the official language list for this title.'
    });
  }

  if (!isTv && runtimeMins) {
    faq.push({
      q: 'How long is ' + title + '?',
      a: title + ' runs for ' + runtimeLabel(runtimeMins) + '.'
    });
  }
  if (isTv && item.number_of_seasons) {
    faq.push({
      q: 'How many seasons does ' + title + ' have?',
      a: title + ' has ' + item.number_of_seasons + ' season' + (item.number_of_seasons > 1 ? 's' : '')
        + (item.number_of_episodes ? ' and ' + item.number_of_episodes + ' episodes in total' : '') + '.'
    });
  }
  if (cert) {
    faq.push({
      q: 'What is the age rating of ' + title + ' in India?',
      a: title + ' carries a ' + cert + ' certificate in India.'
    });
  }
  return faq.slice(0, 5);
}

function renderDetailPage(item, kind) {
  const title = titleOf(item);
  const year = yearOf(item);
  const rating = ratingOf(item);
  const votes = Number(item.vote_count) || 0;
  const genres = genreNamesOf(item);
  const canonicalPath = detailPath(kind, item);
  const description = buildDetailDescription(item, kind);
  const pageTitle = buildDetailTitle(item, kind);
  const isTv = kind === 'tv';

  const runtimeMins = isTv
    ? (Array.isArray(item.episode_run_time) && item.episode_run_time[0]) || 0
    : item.runtime || 0;

  const cast = ((item.credits && item.credits.cast) || []).slice(0, 12);
  const crew = (item.credits && item.credits.crew) || [];
  const directors = crew.filter((c) => c.job === 'Director').map((c) => c.name).filter(Boolean);
  const writers = crew
    .filter((c) => c.job === 'Screenplay' || c.job === 'Writer' || c.job === 'Story')
    .map((c) => c.name).filter(Boolean);
  const creators = (item.created_by || []).map((c) => c.name).filter(Boolean);

  // Similar + recommended titles are the internal-link engine: they give
  // Googlebot a path from any one detail page deeper into the catalogue.
  const relatedSeen = new Set([String(item.id)]);
  const related = []
    .concat((item.recommendations && item.recommendations.results) || [])
    .concat((item.similar && item.similar.results) || [])
    .filter((r) => {
      if (!r || !r.id || !r.poster_path || relatedSeen.has(String(r.id))) return false;
      relatedSeen.add(String(r.id));
      return true;
    })
    .slice(0, 12);

  const backdrop = item.backdrop_path ? IMG_BACKDROP + item.backdrop_path : '';
  const posterLg = item.poster_path ? IMG_POSTER_LG + item.poster_path : '';

  // ── facts row ──
  const facts = [];
  if (rating) facts.push('<li class="rate">★ ' + esc(rating) + '/10' + (votes ? ' <span style="opacity:.7;font-weight:500">(' + votes.toLocaleString('en-IN') + ' votes)</span>' : '') + '</li>');
  if (year) facts.push('<li>' + esc(year) + '</li>');
  if (runtimeMins) facts.push('<li>' + esc(runtimeLabel(runtimeMins)) + (isTv ? ' / episode' : '') + '</li>');
  if (isTv && item.number_of_seasons) {
    facts.push('<li>' + esc(item.number_of_seasons) + ' season' + (item.number_of_seasons > 1 ? 's' : '') + '</li>');
  }
  if (isTv && item.number_of_episodes) facts.push('<li>' + esc(item.number_of_episodes) + ' episodes</li>');
  const langName = languageName(item.original_language);
  if (langName) facts.push('<li>' + esc(langName) + '</li>');
  if (item.status && item.status !== 'Released') facts.push('<li>' + esc(item.status) + '</li>');

  // ── genre chips link to the matching category page (internal links) ──
  const genreSlugByName = {};
  Object.keys(CATEGORIES).forEach((slug) => {
    const c = CATEGORIES[slug];
    if (c.params && c.params.with_genres && !c.params.with_genres.includes(',')) {
      genreSlugByName[GENRE_NAMES[c.params.with_genres]] = slug;
    }
  });
  const genreChips = genres.map((g) => {
    const slug = genreSlugByName[g];
    return slug
      ? '<li><a href="' + esc(categoryPath(slug)) + '">' + esc(g) + '</a></li>'
      : '<li><a href="' + esc(isTv ? '/series/web-series' : '/movies/popular') + '">' + esc(g) + '</a></li>';
  }).join('');

  // ── specification table ──
  const rows = [];
  const pushRow = (label, value) => {
    if (value) rows.push('<tr><th scope="row">' + esc(label) + '</th><td>' + value + '</td></tr>');
  };
  pushRow(isTv ? 'Original title' : 'Original title', esc(item.original_title || item.original_name || ''));
  pushRow(isTv ? 'First aired' : 'Release date', esc(item.release_date || item.first_air_date || ''));
  if (isTv && item.last_air_date) pushRow('Last aired', esc(item.last_air_date));
  pushRow('Genre', esc(genres.join(', ')));
  if (directors.length) pushRow('Director', esc(directors.slice(0, 3).join(', ')));
  if (creators.length) pushRow('Created by', esc(creators.slice(0, 3).join(', ')));
  if (writers.length) pushRow('Writer', esc([...new Set(writers)].slice(0, 3).join(', ')));
  pushRow('Original language', esc(langName));
  if (Array.isArray(item.spoken_languages) && item.spoken_languages.length) {
    pushRow('Audio languages', esc(item.spoken_languages.map((l) => l.english_name || l.name).filter(Boolean).join(', ')));
  }
  if (Array.isArray(item.production_countries) && item.production_countries.length) {
    pushRow('Country', esc(item.production_countries.map((c) => c.name).join(', ')));
  }
  if (Array.isArray(item.production_companies) && item.production_companies.length) {
    pushRow('Production', esc(item.production_companies.slice(0, 4).map((c) => c.name).join(', ')));
  }
  if (Array.isArray(item.networks) && item.networks.length) {
    pushRow('Network', esc(item.networks.map((n) => n.name).join(', ')));
  }
  if (!isTv && item.budget > 0) pushRow('Budget', '$' + esc((item.budget / 1e6).toFixed(1)) + 'M');
  if (!isTv && item.revenue > 0) pushRow('Box office', '$' + esc((item.revenue / 1e6).toFixed(1)) + 'M');
  pushRow('Streaming quality', 'Up to 4K Ultra HD (2160p), 1080p, 720p and 480p');
  pushRow('India certification', esc(certificationIN(item, isTv)));

  // ── JSON-LD ──
  const schema = {
    '@context': 'https://schema.org',
    '@type': isTv ? 'TVSeries' : 'Movie',
    name: title,
    alternateName: item.original_title || item.original_name || undefined,
    url: SITE_URL + canonicalPath,
    description: String(item.overview || description).replace(/\s+/g, ' ').trim(),
    image: posterLg || undefined,
    datePublished: item.release_date || item.first_air_date || undefined,
    inLanguage: item.original_language || undefined,
    genre: genres.length ? genres : undefined,
    aggregateRating: votes > 0 && rating ? {
      '@type': 'AggregateRating',
      ratingValue: rating,
      bestRating: '10',
      worstRating: '1',
      ratingCount: votes
    } : undefined,
    actor: cast.slice(0, 8).map((c) => ({ '@type': 'Person', name: c.name })),
    director: directors.slice(0, 3).map((n) => ({ '@type': 'Person', name: n })),
    creator: creators.slice(0, 3).map((n) => ({ '@type': 'Person', name: n })),
    duration: !isTv ? isoDuration(runtimeMins) || undefined : undefined,
    numberOfSeasons: isTv ? item.number_of_seasons || undefined : undefined,
    numberOfEpisodes: isTv ? item.number_of_episodes || undefined : undefined,
    productionCompany: (item.production_companies || []).slice(0, 3)
      .map((c) => ({ '@type': 'Organization', name: c.name })),
    potentialAction: {
      '@type': 'WatchAction',
      /*  Must be the same real page the CTA uses. This used to be the
       *  '/#watch-…' fragment, i.e. Google was being handed a WatchAction
       *  pointing at a URL that only ever loaded the homepage. */
      target: SITE_URL + detailPath(kind, item) + '/watch'
    }
  };

  const breadcrumbs = [
    { name: 'Home', path: '/' },
    isTv
      ? { name: 'Web Series', path: '/series/web-series' }
      : { name: 'Movies', path: '/movies/popular' },
    { name: title + (year ? ' (' + year + ')' : '') }
  ];

  /*  A real page, not '/#watch-movie-<id>'.
   *
   *  The hash form did not work and could not be made to: moviezone.js strips a
   *  '#watch-' hash on DOMContentLoaded and refuses to open a player without a
   *  trusted user gesture, so the link only ever landed on the homepage. See
   *  renderWatchPage() for the full reasoning. */
  const watchHref = detailPath(kind, item) + '/watch';

  // ── unique-value blocks ──
  const providers = watchProvidersIN(item);
  const trailer = trailerOf(item);
  const cert = certificationIN(item, isTv);
  const langNames = audioLanguages(item);
  const faq = buildFaq(item, kind, providers, langNames, cert, runtimeMins);

  const providerRow = (label, names) => (names && names.length)
    ? '<tr><th scope="row">' + esc(label) + '</th><td>' + esc(names.join(', ')) + '</td></tr>'
    : '';

  const whereToWatchHtml = providers ? `
  <section id="where-to-watch">
    <h2>Where to watch ${esc(title)} in ${esc(providers.region)}</h2>
    <p class="lede">${esc(
    title + ' is currently licensed to the platforms below in ' + providers.region
    + '. Streaming rights move between services, so this list is rebuilt from live availability data rather than hand-written.'
  )}</p>
    <table class="facts-table">
      <caption class="skip">Streaming availability for ${esc(title)}</caption>
      <tbody>
        ${providerRow('Stream with subscription', providers.stream)}
        ${providerRow('Watch free with ads', providers.free)}
        ${providerRow('Rent', providers.rent)}
        ${providerRow('Buy', providers.buy)}
      </tbody>
    </table>
  </section>` : '';

  const trailerHtml = trailer ? `
  <section id="trailer">
    <h2>${esc(title)} trailer</h2>
    <p class="lede">Watch the official trailer for ${esc(title)}${year ? ' (' + esc(year) + ')' : ''} before you start.</p>
    <p><a class="cta-sec" href="https://www.youtube.com/watch?v=${esc(trailer.key)}" rel="noopener nofollow" target="_blank">▶ ${esc(trailer.name)}</a></p>
  </section>` : '';

  const faqHtml = faq.length ? `
  <section id="faq">
    <h2>${esc(title)} — frequently asked questions</h2>
    <dl class="faq">
      ${faq.map((f) => '<dt>' + esc(f.q) + '</dt><dd>' + esc(f.a) + '</dd>').join('')}
    </dl>
  </section>` : '';

  const faqSchema = faq.length ? {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: faq.map((f) => ({
      '@type': 'Question',
      name: f.q,
      acceptedAnswer: { '@type': 'Answer', text: f.a }
    }))
  } : null;

  const body = `
<div class="wrap">
  <article class="hero">
    ${backdrop ? heroBgPicture(backdrop) : ''}
    <div class="hero-veil"></div>
    <div class="hero-in">
      ${posterLg
    ? '<img class="poster" src="' + esc(posterLg) + '" alt="' + esc(title + ' poster') + '" width="500" height="750" fetchpriority="high" decoding="async">'
    : ''}
      <div class="hero-copy">
        <h1>${esc(title)}${year ? ' <span style="font-weight:400;opacity:.6">(' + esc(year) + ')</span>' : ''}</h1>
        ${item.tagline ? '<p class="tagline">' + esc(item.tagline) + '</p>' : ''}
        ${facts.length ? '<ul class="facts">' + facts.join('') + '</ul>' : ''}
        ${genreChips ? '<ul class="chips">' + genreChips + '</ul>' : ''}
        <p class="synopsis">${esc(
    String(item.overview || '').trim()
      || (title + (year ? ' (' + year + ')' : '') + ' is a ' + (genres.join(', ') || (isTv ? 'television' : 'feature')) + ' '
        + (isTv ? 'series' : 'film') + (langName ? ' in ' + langName : '') + '. A full synopsis for this title is not yet available; '
        + 'the cast, crew and technical details below are complete.')
  )}</p>
        <a class="cta" href="${esc(watchHref)}">▶ Watch ${esc(isTv ? 'Series' : 'Movie')}</a>
        <span class="cta-note">Opens the player. Pick a different server on that page if one is blocked on your network.</span>
      </div>
    </div>
  </article>

  <section>
    <h2>About ${esc(title)}</h2>
    <p class="lede">${esc(buildAboutParagraph(item, kind, genres, langName, runtimeMins))}</p>
    <table class="facts-table">
      <caption class="skip">Technical and production details for ${esc(title)}</caption>
      <tbody>${rows.join('')}</tbody>
    </table>
  </section>

  ${whereToWatchHtml}

  ${trailerHtml}

  ${cast.length ? `<section>
    <h2>Cast &amp; characters</h2>
    <p class="lede">The principal cast of ${esc(title)}${directors.length ? ', directed by ' + esc(directors[0]) : ''}.</p>
    <ul class="cast">
      ${cast.map((c) => '<li>'
    + (c.profile_path
      ? '<img src="' + esc(IMG_PROFILE + c.profile_path) + '" alt="' + esc(c.name) + '" width="185" height="278" loading="lazy" decoding="async">'
      : '<div style="aspect-ratio:2/3;display:flex;align-items:center;justify-content:center;background:#14141f;color:#3a3a52;font-weight:800">' + esc((c.name || '?').slice(0, 1)) + '</div>')
    + '<p class="nm">' + esc(c.name) + '</p>'
    + (c.character ? '<p class="ch">as ' + esc(c.character) + '</p>' : '')
    + '</li>').join('')}
    </ul>
  </section>` : ''}

  <!-- Ad slot: after the content the visitor came for (facts, synopsis, cast) and
       before "More like this". A search visitor reads down to here, so it is seen
       without pushing anything they wanted further down. Deliberately NOT next to
       the related-titles grid's links or the Play CTA — an ad against a control
       harvests misclicks, which costs CPM once the advertiser sees the bounce.
       Height is reserved in BASE_CSS, so it cannot shift the grid below it. -->
  ${adSlot()}

  ${related.length ? `<section>
    <h2>More like ${esc(title)}</h2>
    <p class="lede">Titles that share a genre, cast or tone with ${esc(title)} — each one opens its own page with full details.</p>
    <ul class="grid">${related.map((r) => renderCard(r, kind)).join('')}</ul>
  </section>` : ''}

  ${faqHtml}

  ${franchiseLinkFor(item, kind, title)}

  <section>
    <h2>Browse more on ${esc(SITE_NAME)}</h2>
    <ul class="pill-links">
      ${(isTv ? SERIES_CATEGORY_SLUGS : MOVIE_CATEGORY_SLUGS).slice(0, 14)
    .map((slug) => '<li><a href="' + esc(categoryPath(slug)) + '">' + esc(CATEGORIES[slug].heading) + '</a></li>').join('')}
    </ul>
  </section>
</div>`;

  return renderShell({
    title: pageTitle,
    description,
    canonicalPath,
    ogImage: (item.backdrop_path ? IMG_OG + item.backdrop_path : '') || posterLg || OG_IMAGE,
    ogType: 'video.movie',
    ads: true,
    schemas: faqSchema ? [schema, faqSchema] : [schema],
    breadcrumbs,
    body
  });
}

/**
 * A second, longer prose block. Detail pages that carry only a one-line
 * TMDB overview read as thin content; this states the facts already in the
 * payload as a sentence so each page has genuine, non-duplicated copy.
 */
function buildAboutParagraph(item, kind, genres, langName, runtimeMins) {
  const title = titleOf(item);
  const year = yearOf(item);
  const isTv = kind === 'tv';
  const rating = ratingOf(item);
  const votes = Number(item.vote_count) || 0;
  const bits = [];

  let opener = title + (year ? ', released in ' + year + ',' : '') + ' is a ';
  if (genres.length) opener += genres.slice(0, 3).join(' / ').toLowerCase() + ' ';
  opener += isTv ? 'series' : 'film';
  if (langName) opener += ' produced in ' + langName;
  opener += '.';
  bits.push(opener);

  if (isTv && item.number_of_seasons) {
    bits.push('It runs to ' + item.number_of_seasons + ' season' + (item.number_of_seasons > 1 ? 's' : '')
      + (item.number_of_episodes ? ' and ' + item.number_of_episodes + ' episodes' : '')
      + (runtimeMins ? ', with episodes around ' + runtimeMins + ' minutes long' : '') + '.');
  } else if (runtimeMins) {
    bits.push('The runtime is ' + runtimeLabel(runtimeMins) + '.');
  }

  if (rating && votes >= 50) {
    const verdict = Number(rating) >= 8 ? 'exceptionally well received'
      : Number(rating) >= 7 ? 'well received'
        : Number(rating) >= 6 ? 'received a mixed-to-positive response'
          : 'divided its audience';
    bits.push('It is ' + verdict + ', holding ' + rating + '/10 from '
      + votes.toLocaleString('en-IN') + ' audience votes.');
  }

  bits.push('On ' + SITE_NAME + ' you can stream it up to 4K Ultra HD, with Hindi, English, Tamil, Telugu, '
    + 'Malayalam and Kannada audio options where a dubbed track exists'
    + (isTv ? ', and a season and episode selector that remembers your position.' : '.'));

  return bits.join(' ');
}

// ══════════════════════════════════════════════════════════════════════
//  CATEGORY PAGE
// ══════════════════════════════════════════════════════════════════════

/**
 * Long-form editorial for a category, rendered on page 1 only.
 *
 * Paginated pages deliberately skip it: repeating 1,000 words of identical copy
 * across 25 URLs is a duplicate-content problem, not a content strategy.
 *
 * A section may carry prose (p), a table, a bullet list, and closing prose (p2).
 */
function renderEditorial(cat) {
  const sections = (cat && cat.editorial) || [];
  if (!sections.length) return '';

  const paras = (list) => (list || []).map((t) => '<p>' + esc(t) + '</p>').join('');

  const tableHtml = (t) => {
    if (!t) return '';
    return '<div class="table-wrap"><table class="facts-table editorial-table">'
      + (t.caption ? '<caption class="skip">' + esc(t.caption) + '</caption>' : '')
      + '<thead><tr>' + (t.head || []).map((c) => '<th scope="col">' + esc(c) + '</th>').join('') + '</tr></thead>'
      + '<tbody>' + (t.rows || []).map((row) => '<tr>'
        + row.map((cell, i) => (i === 0
          ? '<th scope="row">' + esc(cell) + '</th>'
          : '<td>' + esc(cell) + '</td>')).join('')
        + '</tr>').join('') + '</tbody>'
      + '</table></div>';
  };

  const listHtml = (items) => (items && items.length)
    ? '<ul class="editorial-list">' + items.map((i) => '<li>' + esc(i) + '</li>').join('') + '</ul>'
    : '';

  return '<section class="editorial">'
    + sections.map((s) => '<h2>' + esc(s.h) + '</h2>'
      + paras(s.p) + tableHtml(s.table) + listHtml(s.list) + paras(s.p2)).join('')
    + '</section>';
}

/** Visible Q&A block. Pairs with the FAQPage schema so both stay in sync. */
function renderFaqBlock(cat) {
  const faq = (cat && cat.faq) || [];
  if (!faq.length) return '';
  return '<section id="faq">'
    + '<h2>' + esc(cat.heading) + ' — frequently asked questions</h2>'
    + '<dl class="faq">'
    + faq.map((f) => '<dt>' + esc(f.q) + '</dt><dd>' + esc(f.a) + '</dd>').join('')
    + '</dl></section>';
}

function faqSchemaFor(cat) {
  const faq = (cat && cat.faq) || [];
  if (!faq.length) return null;
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: faq.map((f) => ({
      '@type': 'Question',
      name: f.q,
      acceptedAnswer: { '@type': 'Answer', text: f.a }
    }))
  };
}

/** Page 1 has no ?page= param, so it never competes with its own canonical. */
function pageHref(basePath, page) {
  return page > 1 ? basePath + '?page=' + page : basePath;
}

/*  ── OTT "new this month" ──────────────────────────────────────────────────
 *  Search Console (Jul–Oct 2026) showed /movies/prime-video ranking #1–7 for
 *  "new movie on prime", "amazon prime new releases" and "prime new releases"
 *  with ZERO clicks across ~70 impressions. The snippet promised a "Full List"
 *  and the page opened on an all-time popularity ranking, so searchers looking
 *  for what is NEW skipped it. Every platform page (any category gated on
 *  with_watch_providers) now leads with the platform's releases of the last 90
 *  days, and its page-1 title/description name the current month — but only
 *  when at least OTT_FRESH_MIN such titles exist, so a platform with nothing
 *  new in TMDB (Zee5, measured) keeps its evergreen title instead of a false
 *  "New on" promise.
 *  The full catalogue stays below, so nothing the page ranked for is lost. */
const OTT_FRESH_MIN = 4;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];
function istDate(offsetDays) {
  return new Date(Date.now() + 5.5 * 3600 * 1000 + (offsetDays || 0) * 86400000);
}
function istMonthYear() {
  const d = istDate(0);
  return MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear();
}
function platformLabel(cat) {
  return String(cat.heading || '').replace(/\s+(Movies|Web Series|Series|Shows)$/i, '').trim();
}
/** The /discover params for a platform's recent releases, or null. */
function ottLatestParams(cat) {
  const p = cat && cat.params;
  if (!p || !p.with_watch_providers) return null;
  const isTv = cat.kind === 'tv';
  const from = istDate(-90).toISOString().slice(0, 10);
  const to = istDate(0).toISOString().slice(0, 10);
  // vote_count >= 1 drops zero-vote placeholder records; anything stricter
  // emptied JioHotstar's rail (measured: 14 titles at >=0, 2 at >=3).
  const out = Object.assign({}, p, { sort_by: 'popularity.desc', 'vote_count.gte': '1' });
  out[isTv ? 'first_air_date.gte' : 'primary_release_date.gte'] = from;
  out[isTv ? 'first_air_date.lte' : 'primary_release_date.lte'] = to;
  return out;
}
function ottFreshTitle(cat) {
  const what = cat.kind === 'tv' ? 'Web Series' : 'Movies';
  // ~60 visible characters: Google cuts longer titles mid-word. Opens with the
  // searcher's own words ("new on prime"), then the month as the freshness cue.
  return 'New on ' + platformLabel(cat) + ' India (' + istMonthYear() + ') \u2014 Latest ' + what;
}
function ottFreshDescription(cat) {
  const what = cat.kind === 'tv' ? 'web series' : 'movies';
  return truncate('New on ' + platformLabel(cat) + ' India in ' + istMonthYear() + ': the latest '
    + what + ' from the last 90 days, plus the full catalogue ranked by popularity, with ratings and cast.', 158);
}

function renderCategoryPage(slug, cat, results, page, totalPages, latest) {
  const basePath = categoryPath(slug);
  const canonicalPath = page > 1 ? basePath + '?page=' + page : basePath;
  const isTv = cat.kind === 'tv';

  const today = istTodayIso();
  const released = row => {
    const date = row && (row.release_date || row.first_air_date);
    return row && row.id && row.poster_path && isCalendarDate(date) && date<=today;
  };
  results = (results || []).filter(released);
  // Page 2+ gets its own description so paginated URLs are not duplicates.
  const latestItems = (page === 1 && Array.isArray(latest) && ottLatestParams(cat))
    ? latest.filter(released).slice(0, 12)
    : [];
  const isOtt = latestItems.length >= OTT_FRESH_MIN;
  const description = page > 1
    ? truncate('Page ' + page + ' of ' + cat.heading.toLowerCase() + ' on ' + SITE_NAME + '. ' + cat.description, 158)
    : (isOtt ? ottFreshDescription(cat) : cat.description);
  const title = page > 1
    ? cat.heading + ' \u2014 Page ' + page + ' | ' + SITE_NAME
    : (isOtt ? ottFreshTitle(cat) : cat.title) + ' | ' + SITE_NAME;
  const latestHtml = isOtt ? `
  <section id="new-this-month" aria-labelledby="newThisMonth">
    <h2 id="newThisMonth">New on ${esc(platformLabel(cat))} \u2014 ${esc(istMonthYear())}</h2>
    <p class="lede">${esc('The latest ' + (isTv ? 'web series' : 'movies') + ' added to ' + platformLabel(cat) + ' India in the last 90 days, most-watched first.')}</p>
    <ul class="grid">${latestItems.map((r,i) => renderCard(r, cat.kind, i === 0)).filter(Boolean).join('')}</ul>
  </section>` : '';

  const cards = results.map((r,i) => renderCard(r, cat.kind, !isOtt && i === 0)).filter(Boolean).join('');

  const itemListSchema = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: cat.heading,
    description: cat.description,
    numberOfItems: results.length,
    itemListElement: results.slice(0, 24).map((r, i) => ({
      '@type': 'ListItem',
      position: (page - 1) * 20 + i + 1,
      url: SITE_URL + detailPath(resolveKind(r, cat.kind), r),
      name: titleOf(r)
    })).filter((e) => e.name)
  };

  const collectionSchema = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: cat.heading,
    description: cat.description,
    url: SITE_URL + canonicalPath,
    isPartOf: { '@type': 'WebSite', name: SITE_NAME, url: SITE_URL + '/' }
  };

  // Editorial and FAQ are page-1 only — see renderEditorial().
  const editorialHtml = page === 1 ? renderEditorial(cat) : '';
  const faqHtml = page === 1 ? renderFaqBlock(cat) : '';
  const faqSchema = page === 1 ? faqSchemaFor(cat) : null;
  const updatedHtml = (page === 1 && cat.updated)
    ? '<p class="updated">Catalogue updated continuously from live availability data · guide last reviewed ' + esc(cat.updated) + '</p>'
    : '';

  const siblings = (isTv ? SERIES_CATEGORY_SLUGS : MOVIE_CATEGORY_SLUGS).filter((s) => s !== slug);
  const crossFamily = isTv ? MOVIE_CATEGORY_SLUGS.slice(0, 8) : SERIES_CATEGORY_SLUGS.slice(0, 8);

  // A prev/next-only chain puts page 25 twenty-six clicks from the homepage,
  // which is past the depth Googlebot will follow on a low-authority site.
  // Emitting first/last, neighbours and every 5th page caps real depth at ~3.
  const pager = [];
  if (page > 1) {
    pager.push('<a href="' + esc(pageHref(basePath, page - 1)) + '" rel="prev">← Previous</a>');
  }

  const wanted = new Set([1, totalPages, page - 1, page, page + 1]);
  for (let p = 5; p <= totalPages; p += 5) wanted.add(p);
  const numbers = [...wanted].filter((p) => p >= 1 && p <= totalPages).sort((a, b) => a - b);

  let previous = 0;
  numbers.forEach((p) => {
    if (previous && p - previous > 1) pager.push('<span class="pager-gap">…</span>');
    pager.push(p === page
      ? '<span class="pager-cur" aria-current="page">' + p + '</span>'
      : '<a href="' + esc(pageHref(basePath, p)) + '" aria-label="Page ' + p + '">' + p + '</a>');
    previous = p;
  });

  if (page < totalPages) {
    pager.push('<a href="' + esc(pageHref(basePath, page + 1)) + '" rel="next">Next →</a>');
  }

  const body = `
<div class="wrap">
  <section style="margin-top:26px">
    <h1>${esc(cat.heading)}${page > 1 ? ' — page ' + page : ''}</h1>
    <p class="lede">${esc(cat.description)}</p>
    ${page === 1 && cat.intro ? '<p class="lede">' + esc(cat.intro) + '</p>' : ''}
    ${updatedHtml}
  </section>
  ${latestHtml}

  <section>
    <h2 class="${latestHtml ? '' : 'skip'}">${esc(latestHtml ? 'All ' + cat.heading + ' \u2014 most popular' : cat.heading + ' list')}</h2>
    ${cards
    ? '<ul class="grid">' + cards + '</ul>'
    : '<div class="empty"><p>No titles could be loaded for this category right now. Please try again in a moment.</p></div>'}
    ${totalPages > 1 ? '<nav class="pager" aria-label="Pagination">' + pager.join('') + '</nav>' : ''}
  </section>

  ${editorialHtml}

  ${faqHtml}

  <section>
    <h2>Related ${esc(isTv ? 'series' : 'movie')} categories</h2>
    <ul class="pill-links">
      ${siblings.map((s) => '<li><a href="' + esc(categoryPath(s)) + '">' + esc(CATEGORIES[s].heading) + '</a></li>').join('')}
    </ul>
  </section>

  <section>
    <h2>${esc(isTv ? 'Browse movies' : 'Browse series & shows')}</h2>
    <ul class="pill-links">
      ${crossFamily.map((s) => '<li><a href="' + esc(categoryPath(s)) + '">' + esc(CATEGORIES[s].heading) + '</a></li>').join('')}
    </ul>
  </section>
</div>`;

  const extraHead = [];
  if (page > 1) extraHead.push({ rel: 'prev', href: SITE_URL + basePath + (page - 1 > 1 ? '?page=' + (page - 1) : '') });
  if (page < totalPages) extraHead.push({ rel: 'next', href: SITE_URL + basePath + '?page=' + (page + 1) });

  return renderShell({
    title,
    description,
    canonicalPath,
    ogImage: OG_IMAGE,
    schemas: faqSchema
      ? [collectionSchema, itemListSchema, faqSchema]
      : [collectionSchema, itemListSchema],
    breadcrumbs: [
      { name: 'Home', path: '/' },
      { name: isTv ? 'Series' : 'Movies', path: isTv ? '/series/web-series' : '/movies/popular' },
      { name: cat.heading + (page > 1 ? ' — page ' + page : '') }
    ],
    /*  Page 2+ is "noindex, follow" (Oct 2026). Search Console showed 8,167
     *  URLs "Discovered - not indexed" and 297 "Crawled - not indexed" against
     *  302 indexed: Google was spending its budget on ~840 near-identical
     *  paginated lists. Their links are still followed, so every title stays
     *  discoverable; page 1, the title pages and the hubs carry the ranking. */
    robots: page > 1 ? 'noindex, follow' : undefined,
    body
  });
}

// ══════════════════════════════════════════════════════════════════════
//  SITEMAPS
// ══════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════
//  A-Z BROWSE HUBS
//  A flat, paginated index of the whole catalogue. Category pages can only
//  surface 20 titles at a time behind a long pagination chain; these hubs put
//  120 crawlable links on one page, so nothing in the catalogue is orphaned.
// ═══════════════════════════════════════════════════════════════════════════

function browseLetterOf(title) {
  const ch = String(title || '').trim().charAt(0).toLowerCase();
  return /[a-z]/.test(ch) ? ch : '0-9';
}

function renderBrowseIndexPage(counts) {
  const body = `
<div class="wrap">
  <section style="margin-top:26px">
    <h1>Browse every title on ${esc(SITE_NAME)} A-Z</h1>
    <p class="lede">The complete ${esc(SITE_NAME)} catalogue, indexed alphabetically. Pick a letter to see every movie and series whose title starts with it, with ratings, year and a direct link to each title's page.</p>
  </section>
  <section>
    <h2>Jump to a letter</h2>
    <ul class="az">
      ${BROWSE_LETTERS.map((l) => '<li><a href="/browse/' + esc(l) + '">' + esc(l) + (counts && counts[l] ? ' <span style="opacity:.45;font-weight:500">' + counts[l] + '</span>' : '') + '</a></li>').join('')}
    </ul>
  </section>
  <section>
    <h2>Browse by category instead</h2>
    <ul class="pill-links">
      ${MOVIE_CATEGORY_SLUGS.concat(SERIES_CATEGORY_SLUGS).slice(0, 24)
    .map((s) => '<li><a href="' + esc(categoryPath(s)) + '">' + esc(CATEGORIES[s].heading) + '</a></li>').join('')}
    </ul>
  </section>
</div>`;

  return renderShell({
    title: 'Browse All Movies & Series A-Z | ' + SITE_NAME,
    description: 'The full ' + SITE_NAME + ' catalogue indexed A to Z. Browse every movie and web series alphabetically and jump straight to any title.',
    canonicalPath: '/browse',
    ogImage: OG_IMAGE,
    breadcrumbs: [{ name: 'Home', path: '/' }, { name: 'Browse A-Z' }],
    body
  });
}

function renderBrowseLetterPage(letter, entries, page, totalPages) {
  const basePath = '/browse/' + letter;
  const canonicalPath = pageHref(basePath, page);
  const shown = letter === '0-9' ? 'a number or symbol' : 'the letter ' + letter.toUpperCase();
  const heading = letter === '0-9' ? 'Titles starting with 0-9' : 'Titles starting with ' + letter.toUpperCase();

  const rows = entries.map((e) => {
    const kind = e.media_type === 'tv' ? 'tv' : 'movie';
    const year = yearOf(e);
    return '<li><a href="' + esc(detailPath(kind, e)) + '">' + esc(titleOf(e))
      + (year ? ' <span style="opacity:.45">(' + esc(year) + ')</span>' : '') + '</a></li>';
  }).join('');

  const pager = [];
  if (page > 1) pager.push('<a href="' + esc(pageHref(basePath, page - 1)) + '" rel="prev">&larr; Previous</a>');
  for (let p = 1; p <= totalPages; p++) {
    pager.push(p === page
      ? '<span class="pager-cur" aria-current="page">' + p + '</span>'
      : '<a href="' + esc(pageHref(basePath, p)) + '">' + p + '</a>');
  }
  if (page < totalPages) pager.push('<a href="' + esc(pageHref(basePath, page + 1)) + '" rel="next">Next &rarr;</a>');

  const body = `
<div class="wrap">
  <section style="margin-top:26px">
    <h1>${esc(heading)}${page > 1 ? ' &mdash; page ' + page : ''}</h1>
    <p class="lede">${esc('Every movie and series on ' + SITE_NAME + ' whose title begins with ' + shown + '. ' + entries.length + ' titles on this page' + (totalPages > 1 ? ' of ' + totalPages + '.' : '.'))}</p>
  </section>
  <section>
    <h2 class="skip">${esc(heading)} list</h2>
    ${rows ? '<ul class="link-cols">' + rows + '</ul>' : '<div class="empty"><p>No titles indexed under this letter yet.</p></div>'}
    ${totalPages > 1 ? '<nav class="pager" aria-label="Pagination">' + pager.join('') + '</nav>' : ''}
  </section>
  <section>
    <h2>Other letters</h2>
    <ul class="az">
      ${BROWSE_LETTERS.filter((l) => l !== letter).map((l) => '<li><a href="/browse/' + esc(l) + '">' + esc(l) + '</a></li>').join('')}
    </ul>
  </section>
</div>`;

  const itemList = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: heading,
    numberOfItems: entries.length,
    itemListElement: entries.slice(0, 50).map((e, i) => ({
      '@type': 'ListItem',
      position: (page - 1) * BROWSE_PER_PAGE + i + 1,
      url: SITE_URL + detailPath(e.media_type === 'tv' ? 'tv' : 'movie', e),
      name: titleOf(e)
    }))
  };

  return renderShell({
    title: heading + (page > 1 ? ' — Page ' + page : '') + ' | ' + SITE_NAME,
    description: 'Browse every movie and web series on ' + SITE_NAME + ' starting with ' + shown
      + '. Alphabetical index with release years and direct links to each title.',
    canonicalPath,
    ogImage: OG_IMAGE,
    schemas: [itemList],
    breadcrumbs: [
      { name: 'Home', path: '/' },
      { name: 'Browse A-Z', path: '/browse' },
      { name: heading + (page > 1 ? ' — page ' + page : '') }
    ],
    body
  });
}

// ═══════════════════════════════════════════════════════════════════════════
//  HOMEPAGE LINK INJECTION
//  index.html is a client-rendered SPA: its poster grid is built in JS, so the
//  served HTML contains zero links to any detail page. The homepage holds most
//  of the site's authority, and none of it was reaching the catalogue. This
//  injects a server-rendered link block into the static file before it ships.
// ═══════════════════════════════════════════════════════════════════════════

const HOME_FILE = path.join(APP_DIR, 'index.html');
const HOME_ANCHOR = '<footer class="site-footer" role="contentinfo">';
const HOME_MARK_START = '<!--MZ_SSR_LINKS_START-->';
const HOME_MARK_END = '<!--MZ_SSR_LINKS_END-->';
const HOME_BLOCK_RE = /<!--MZ_SSR_LINKS_START-->[\s\S]*?<!--MZ_SSR_LINKS_END-->/;

/**
 * Injects (or replaces) the server-rendered link block in an index.html string.
 * Idempotent: running it twice produces the same output, so the build-time
 * injector and the runtime handler can never stack two blocks on the page.
 */
function injectHomeLinks(shell, block) {
  if (!shell || !block) return shell;
  const cleaned = shell.replace(HOME_BLOCK_RE, '');
  if (cleaned.indexOf(HOME_ANCHOR) === -1) return null;
  return cleaned.replace(HOME_ANCHOR, block + '\n' + HOME_ANCHOR);
}

let homeShellMemo = null;
let homeShellMtime = 0;

/*  ══════════════════════════════════════════════════════════════════════════
 *  WHAT THE HOMEPAGE LINK BLOCK IS ALLOWED TO LINK TO
 *  ══════════════════════════════════════════════════════════════════════════
 *  This block is the homepage's entire internal link graph — the homepage earns
 *  ~82% of the site's clicks, and these are the links that pass that authority on.
 *  It was built from /trending/movie/week, /movie/popular and /tv/popular raw,
 *  sliced to 20, and that is the wrong shape twice over:
 *
 *    • TMDB popularity is lifetime-ish, so "Popular movies right now" carried
 *      Zero Woman 2 (1995) while the grid itself no longer shows pre-2000 films.
 *    • /tv/popular is a BROADCAST chart. "Popular web series and shows" came back
 *      as The Tonight Show Starring Johnny Carson (1962), Tagesschau (1952),
 *      What's My Line? (1950), four late-night talk shows and Law & Order (1990).
 *      Filtering the genres out of one page leaves NINETEEN of forty rows.
 *
 *  Both ways it linked to pages this site does not carry — bad for a visitor,
 *  worse for a crawl budget.
 *
 *  ── AND IT IS BUILT IN TWO PLACES, WHICH IS WHY THIS LIVES HERE ──
 *  scripts/inject-home-links.js bakes it into index.html at build time, and
 *  registerHomeSsr() below rebuilds it at REQUEST time on the Node deployment and
 *  then overwrites the baked one. Fixing only the script would have looked correct
 *  locally and changed nothing in production. So the rules are defined once and
 *  both callers import them.
 *
 *  (The Cloudflare deployment is not affected either way: `/` is not in
 *  run_worker_first, so the asset router serves the baked index.html and worker.js
 *  returns null for '/'.)
 */
const HOME_LINK_MIN_MOVIE_YEAR = 2000;

/*  News, Reality, Soap, Talk. Series are NOT year-filtered, deliberately:
 *  first_air_date is season one's date, so a show that premiered in 1999 and is
 *  still releasing seasons is current — the same reason the feed exempts them. */
const HOME_LINK_NON_DRAMA_TV = new Set([10763, 10764, 10766, 10767]);

/** Keeps a row if it belongs on a surface that carries modern streaming titles. */
function homeLinkKeeps(row, kind) {
  if (!row || !row.id) return false;
  const date = row.release_date || row.first_air_date;
  if (date && (!isCalendarDate(date) || date>istTodayIso())) return false;
  if (kind === 'tv') {
    return !(Array.isArray(row.genre_ids) && row.genre_ids.some((g) => HOME_LINK_NON_DRAMA_TV.has(g)));
  }
  const year = parseInt(String(row.release_date || '').slice(0, 4), 10);
  return !isFinite(year) || year >= HOME_LINK_MIN_MOVIE_YEAR;
}

/** Flattens several TMDB pages into at most `n` unique, eligible rows. */
function pickHomeLinks(pages, n, kind) {
  const seen = new Set();
  const out = [];
  (pages || []).forEach((page) => ((page && page.results) || []).forEach((row) => {
    if (out.length >= n || !homeLinkKeeps(row, kind) || seen.has(row.id)) return;
    seen.add(row.id);
    out.push(row);
  }));
  return out;
}

/*  The series source, asked the way the APP defines "web series": streaming
 *  networks in, Indian linear channels and the non-drama formats out.
 *
 *  The ids are read out of moviezone.js rather than copied, because a second
 *  hand-maintained copy of that list is a drift waiting to happen — it grew by
 *  twelve platforms and had two wrong ids corrected this month alone. Memoised,
 *  and if the shape ever changes the caller falls back to /tv/popular, which the
 *  genre filter above still cleans up. */
let homeSeriesQueryMemo;
function homeLinkSeriesQuery() {
  if (homeSeriesQueryMemo !== undefined) return homeSeriesQueryMemo;
  homeSeriesQueryMemo = null;
  try {
    const src = fs.readFileSync(path.join(APP_DIR, 'moviezone.js'), 'utf8');
    const block = (src.match(/const STREAMING_NETWORK_IDS = \[([\s\S]*?)\]\.join\('\|'\)/) || [])[1];
    const networks = block
      ? (block.match(/'(\d+)'/g) || []).map((s) => s.replace(/'/g, '')).join('|')
      : '';
    if (!networks) return homeSeriesQueryMemo;
    const linear = (src.match(/const LINEAR_TV_EXCLUDE_IDS = '([^']+)'/) || [])[1] || '';
    homeSeriesQueryMemo = {
      endpoint: '/discover/tv',
      params: {
        with_networks: networks,
        without_networks: linear,
        without_genres: '10763,10764,10766,10767',
        sort_by: 'popularity.desc',
        'vote_count.gte': '40'
      }
    };
  } catch (e) { /* fall back to /tv/popular */ }
  return homeSeriesQueryMemo;
}

function readHomeShell() {
  const stat = fs.statSync(HOME_FILE);
  if (homeShellMemo && stat.mtimeMs === homeShellMtime) return homeShellMemo;
  homeShellMemo = fs.readFileSync(HOME_FILE, 'utf8');
  homeShellMtime = stat.mtimeMs;
  return homeShellMemo;
}

function renderHomeLinkBlock(groups) {
  const section = (id, heading, blurb, items) => {
    if (!items || !items.length) return '';
    const links = items.map((it) => {
      const kind = resolveKind(it, it.first_air_date || it.name ? 'tv' : 'movie');
      const t = titleOf(it);
      if (!t) return '';
      const y = yearOf(it);
      return '<li><a href="' + esc(detailPath(kind, it)) + '">' + esc(t)
        + (y ? ' <span style="opacity:.45">(' + esc(y) + ')</span>' : '') + '</a></li>';
    }).filter(Boolean).join('');
    if (!links) return '';
    return '<section class="mz-ssr-sec" aria-labelledby="' + id + '">'
      + '<h2 id="' + id + '">' + esc(heading) + '</h2>'
      + '<p class="mz-ssr-blurb">' + esc(blurb) + '</p>'
      + '<ul class="mz-ssr-links">' + links + '</ul></section>';
  };

  const inner = [
    section('mz-ssr-trending', 'Trending movies this week',
      'The titles people are watching on ' + SITE_NAME + ' right now. Each one opens a full page with cast, ratings and streaming availability.',
      groups.trending),
    section('mz-ssr-popular', 'Popular movies right now',
      'Broadly popular films across Bollywood, Hollywood and South Indian cinema.',
      groups.popular),
    section('mz-ssr-tv', 'Popular web series and shows',
      'Web series, K-drama and anime currently drawing the most viewers.',
      groups.tv)
  ].filter(Boolean).join('');

  // Even with zero TMDB data the category and A-Z links are worth shipping:
  // they are the static half of the crawl graph and never go stale.
  const cats = MOVIE_CATEGORY_SLUGS.concat(SERIES_CATEGORY_SLUGS)
    .map((s) => '<li><a href="' + esc(categoryPath(s)) + '">' + esc(CATEGORIES[s].heading) + '</a></li>').join('');

  const az = BROWSE_LETTERS
    .map((l) => '<li><a href="/browse/' + esc(l) + '">' + esc(l) + '</a></li>').join('');

  return HOME_MARK_START
    + '<div class="mz-ssr-index">'
    + '<style>'
    // content-visibility keeps this block out of the render path until the user
    // scrolls to it. Googlebot still parses the links; the browser skips the
    // layout work, so 60 extra links cost nothing in Speed Index.
    + '.mz-ssr-index{max-width:1140px;margin:40px auto 0;padding:0 20px;content-visibility:auto;contain-intrinsic-size:0 1400px}'
    + '.mz-ssr-sec{margin:0 0 34px}'
    + '.mz-ssr-index h2{font-size:1.2rem;margin:0 0 6px}'
    + '.mz-ssr-blurb{opacity:.62;margin:0 0 14px;font-size:.92rem;max-width:78ch}'
    + '.mz-ssr-links,.mz-ssr-cats{columns:3 210px;column-gap:24px;padding:0;margin:0;list-style:none}'
    + '.mz-ssr-links li,.mz-ssr-cats li{break-inside:avoid;margin-bottom:8px;font-size:.9rem}'
    + '.mz-ssr-az{display:flex;flex-wrap:wrap;gap:7px;padding:0;margin:0;list-style:none}'
    + '.mz-ssr-az a{display:inline-block;min-width:36px;text-align:center;padding:6px 9px;border:1px solid rgba(255,255,255,.14);border-radius:8px;text-transform:uppercase;font-weight:700;font-size:.82rem}'
    + '</style>'
    + inner
    + '<section class="mz-ssr-sec" aria-labelledby="mz-ssr-cats-h">'
    + '<h2 id="mz-ssr-cats-h">Browse ' + esc(SITE_NAME) + ' by category</h2>'
    + '<ul class="mz-ssr-cats">' + cats + '</ul></section>'
    + homeFranchiseSection()
    + '<section class="mz-ssr-sec" aria-labelledby="mz-ssr-az-h">'
    + '<h2 id="mz-ssr-az-h">Browse the full catalogue A-Z</h2>'
    + '<p class="mz-ssr-blurb">Every title on ' + esc(SITE_NAME) + ', indexed alphabetically.</p>'
    + '<ul class="mz-ssr-az">' + az + '</ul></section>'
    + '</div>'
    + HOME_MARK_END;
}

function sitemapUrl(loc, opts) {
  const o = opts || {};
  return '<url><loc>' + escXml(SITE_URL + loc) + '</loc>'
    + (o.lastmod ? '<lastmod>' + escXml(o.lastmod) + '</lastmod>' : '')
    + (o.changefreq ? '<changefreq>' + escXml(o.changefreq) + '</changefreq>' : '')
    + (o.priority ? '<priority>' + escXml(o.priority) + '</priority>' : '')
    + '</url>';
}

function wrapUrlset(urls) {
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + urls.join('\n') + '\n</urlset>\n';
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function buildSitemapIndex() {
  const cache = readSitemapCache();
  const children = ['/sitemap-static.xml', '/sitemap-browse.xml']
    .concat(sitemapChunkPaths('movie', cache))
    .concat(sitemapChunkPaths('tv', cache));
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + children.map((c) => '<sitemap><loc>' + escXml(SITE_URL + c) + '</loc>'
      + '<lastmod>' + escXml(sitemapCacheDate(cache)) + '</lastmod></sitemap>').join('\n')
    + '\n</sitemapindex>\n';
}

function buildStaticSitemap() {
  const urls = [sitemapUrl('/', {
    lastmod: SITEMAP_FALLBACK_DATE, changefreq: 'daily', priority: '1.0'
  })];
  urls.push(sitemapUrl('/browse', {
    lastmod: SITEMAP_FALLBACK_DATE, changefreq: 'weekly', priority: '0.6'
  }));
  Object.keys(CATEGORIES).forEach((slug) => {
    urls.push(sitemapUrl(categoryPath(slug), {
      lastmod: SITEMAP_FALLBACK_DATE,
      changefreq: VOLATILE_CATEGORY_SLUGS.has(slug) ? 'daily' : 'weekly',
      priority: '0.8'
    }));
  });
  urls.push(sitemapUrl(FRANCHISE_INDEX_PATH, { lastmod: SITEMAP_FALLBACK_DATE, changefreq: 'weekly', priority: '0.7' }));
  FRANCHISES.forEach((f) => {
    urls.push(sitemapUrl(franchisePath(f), { lastmod: SITEMAP_FALLBACK_DATE, changefreq: 'weekly', priority: '0.7' }));
  });
  return wrapUrlset(urls);
}

/** Curated franchise ids ship with the repo, so they cost no API calls. */
function collectionsCatalogIds() {
  try {
    const file = path.join(APP_DIR, 'collections-catalog.json');
    if (!fs.existsSync(file)) return { movies: [], tv: [] };
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const movies = [];
    const tv = [];
    Object.keys(data.universes || {}).forEach((key) => {
      const u = data.universes[key] || {};
      (u.movies || []).forEach((m) => { if (m && m.id) movies.push(m); });
      (u.tv || []).forEach((t) => { if (t && t.id) tv.push(t); });
    });
    return { movies, tv };
  } catch (err) {
    console.warn('[seo-ssr] collections-catalog.json unreadable:', err.message);
    return { movies: [], tv: [] };
  }
}

/**
 * Collect ids for a media sitemap. Bounded on purpose: a sitemap request
 * that fans out to 50 upstream calls would be a self-inflicted outage, so
 * we take a few pages from a few high-signal endpoints and rely on the
 * long CDN TTL.
 */
async function collectSitemapItems(tmdb, kind, pagesPerEndpoint) {
  const endpoints = kind === 'tv'
    ? ['/tv/popular', '/tv/top_rated', '/trending/tv/week']
    : ['/movie/popular', '/movie/top_rated', '/trending/movie/week', '/movie/now_playing'];

  const tasks = [];
  endpoints.forEach((endpoint) => {
    for (let p = 1; p <= pagesPerEndpoint; p++) {
      tasks.push(tmdb(endpoint, { language: 'en-US', page: String(p) }).catch(() => null));
    }
  });

  const settled = await Promise.all(tasks);
  const seen = new Map();
  settled.forEach((res) => {
    ((res && res.results) || []).forEach((item) => {
      if (item && item.id && !seen.has(String(item.id))) seen.set(String(item.id), item);
    });
  });

  const catalog = collectionsCatalogIds();
  (kind === 'tv' ? catalog.tv : catalog.movies).forEach((item) => {
    if (item && item.id && !seen.has(String(item.id))) seen.set(String(item.id), item);
  });

  return Array.from(seen.values());
}

/*  The oldest <lastmod> Google's sitemap parser will accept.
 *
 *  Search Console reported "Invalid date" on 278 URLs in /sitemap-movies.xml and
 *  72 in /sitemap-tv.xml. Those two numbers are exactly the count of URLs in
 *  each file whose lastmod fell before 1970-01-01 — 278 and 72, not off by one.
 *  Google reads lastmod as a W3C datetime, which has no representation before
 *  the epoch, so a genuine premiere date like Tagesschau's 1952-12-26 or
 *  Au Bonheur des Dames' 1930-07-03 is rejected outright.
 *
 *  This is a separate defect from the future-date clamp below and was not
 *  addressed by it: future dates accounted for 79 movie and 2 TV entries, which
 *  never matched the reported counts.
 */
const SITEMAP_MIN_LASTMOD = '1970-01-01';

/**
 * True only for a date that exists on the calendar.
 *
 * A regex on \d{4}-\d{2}-\d{2} happily passes 2019-11-31 and 2015-00-00, and
 * Google rejects both as invalid dates — the same failure class as the
 * pre-epoch dates above, so it is screened here rather than left to chance.
 */
function isCalendarDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year
    && dt.getUTCMonth() === month - 1
    && dt.getUTCDate() === day;
}

/**
 * A title's real last-meaningful-change date. Falls back to the hand-bumped
 * constant rather than today() so the value stays stable between crawls.
 */
function releaseLastmod(item) {
  const raw = String((item && (item.release_date || item.first_air_date || item.lastmod)) || '').slice(0, 10);
  if (!isCalendarDate(raw)) return SITEMAP_FALLBACK_DATE;

  /*  Pre-epoch premieres fall back to the template date rather than being
   *  clamped up to 1970-01-01. Both would parse, but "this page last changed in
   *  1970" is a dead freshness signal on a page that is regenerated on every
   *  deploy, and it is not true either. The fallback is the same value the ~119
   *  titles with no release date at all already carry, so classic films and
   *  undated titles now agree instead of one group being silently dropped.
   */
  if (raw < SITEMAP_MIN_LASTMOD) return SITEMAP_FALLBACK_DATE;

  /*  lastmod is "when this page last changed", and release_date is a premiere
   *  date — for an unreleased title that is ahead of today, which was putting
   *  dates as far out as 2028 into the file for 80 entries.
   *
   *  Google treats a future lastmod as invalid and discards it, so the entry
   *  ends up with no freshness signal at all. Clamping to today keeps the
   *  signal and stays truthful: the page really was regenerated today.
   */
  const now = today();
  return raw > now ? now : raw;
}

let sitemapCacheMemo = null;
let sitemapCacheMtime = 0;

/**
 * Reads sitemap-cache.json, written by scripts/build-sitemap-cache.js.
 * Returns null when the file is absent so every caller can fall back to the
 * old live-TMDB path — a missing cache must never take the sitemaps down.
 */
function readSitemapCache() {
  try {
    const stat = fs.statSync(SITEMAP_CACHE_FILE);
    if (sitemapCacheMemo && stat.mtimeMs === sitemapCacheMtime) return sitemapCacheMemo;
    const parsed = JSON.parse(fs.readFileSync(SITEMAP_CACHE_FILE, 'utf8'));
    if (!parsed || !Array.isArray(parsed.movie) || !Array.isArray(parsed.tv)) return null;
    sitemapCacheMemo = parsed;
    sitemapCacheMtime = stat.mtimeMs;
    return parsed;
  } catch {
    return null;
  }
}

function sitemapCacheDate(cache) {
  const d = cache && String(cache.generated || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : SITEMAP_FALLBACK_DATE;
}

/**
 * Sitemap files must stay under 50k URLs; chunk the catalogue to match.
 * Chunk 1 deliberately keeps the original /sitemap-movies.xml name — that URL
 * is already submitted in Search Console and there is no reason to churn it.
 */
function sitemapChunkPaths(kind, cache) {
  const plural = kind === 'tv' ? 'tv' : 'movies';
  const first = '/sitemap-' + plural + '.xml';
  const items = cache && cache[kind];
  if (!items || !items.length) return [first];
  const chunks = Math.ceil(items.length / SITEMAP_CHUNK_SIZE);
  if (chunks <= 1) return [first];
  const out = [first];
  for (let i = 2; i <= chunks; i++) out.push('/sitemap-' + plural + '-' + i + '.xml');
  return out;
}

/** The A–Z hub pages, so Google can find the flat index of the catalogue. */
function buildBrowseSitemap() {
  const urls = BROWSE_LETTERS.map((letter) => sitemapUrl('/browse/' + letter, {
    lastmod: SITEMAP_FALLBACK_DATE, changefreq: 'weekly', priority: '0.5'
  }));
  return wrapUrlset(urls);
}

function buildMediaSitemap(items, kind) {
  const urls = items.map((item) => {
    const t = titleOf(item);
    if (!t) return null;
    return sitemapUrl(detailPath(resolveKind(item, kind), item), {
      lastmod: releaseLastmod(item),
      changefreq: 'monthly',
      priority: '0.7'
    });
  }).filter(Boolean);
  return wrapUrlset(urls);
}

// ══════════════════════════════════════════════════════════════════════
//  ROUTE REGISTRATION
// ══════════════════════════════════════════════════════════════════════

/**
 * @param {import('express').Application} app
 * @param {object} deps
 * @param {(endpoint: string, params?: object) => Promise<any>} deps.tmdb
 *        Cached TMDB fetcher. Must resolve JSON or reject.
 * @param {{get(k):any, set(k,v):any}} [deps.cache] Used to memoise rendered HTML/XML.
 */
/*  ══════════════════════════════════════════════════════════════════════
 *  WATCH PAGE  —  /movie/:slug/watch , /tv/:slug/watch
 *  ══════════════════════════════════════════════════════════════════════
 *  WHY THIS EXISTS
 *  The detail page's CTA used to point at '/#watch-movie-<id>', which did not
 *  work and could not be made to work:
 *
 *    • moviezone.js deliberately refuses to open a player from a URL. The comment
 *      says so ("Direct #watch URLs are never auto-opened") and
 *      resetRestoredWatchSurface() actively STRIPS a '#watch-' hash on
 *      DOMContentLoaded, so the link landed on the homepage with the hash erased.
 *    • That refusal is not a bug to route around. openModal() goes through
 *      claimExplicitDetailActivation(), which requires a trusted, recent user
 *      gesture — it is what stops a PWA relaunch or a BFCache restore from coming
 *      back mid-playback, and on a TV it additionally demands a fresh D-pad press.
 *      A freshly loaded document has no such gesture, by design.
 *    • And this page ships no JavaScript at all, on purpose, so the player cannot
 *      simply be opened in place.
 *
 *  So the player is server-rendered instead. The click is an ordinary link, the
 *  iframe arrives inside the HTML, and there is no activation guard to satisfy
 *  because nothing is being auto-opened — the document IS the player. That also
 *  makes it work with JavaScript disabled and on the TV browsers where the SPA's
 *  activation rules are strictest.
 *
 *  Server switching is plain links (?s=1, ?s=2 …) rather than the SPA's scripted
 *  fallback chain. Same escape hatch when a host is blocked on someone's network,
 *  no JS required.
 *
 *  noindex: a bare player frame has nothing for Google to rank, and it would
 *  compete with the detail page, which is the page that should rank for the title.
 *  'follow' is kept so the links back into the catalogue still carry weight.
 */

/*  Server-side mirror of the embed hosts in moviezone.js's source list.
 *
 *  Deliberately a short list of the most reliable three rather than a copy of all
 *  ten: this is a fallback surface, not a replacement for the in-app player.
 *  watch-page-check.js asserts every host here still appears in moviezone.js, so
 *  the two cannot drift apart silently when a dead domain is swapped out.
 */
const WATCH_SOURCES = [
  {
    /*  The app's all-rounder: movies, series and anime, with real multi-audio
     *  tracks (Hindi, Telugu, Tamil, Kannada, English measured on a series). Its
     *  engine moved from Videasy (backend down: 502 on every source call) to
     *  VidRift — same chip name as in moviezone.js. */
    name: 'OmniPlay 4K',
    build: (id, type, s, e) => {
      const opts = 'autoplay=1&brandColor=ffc107';
      return type === 'tv'
        ? 'https://embed.vidrift.net/embed/tv/' + id + '/' + s + '/' + e + '?' + opts
        : 'https://embed.vidrift.net/embed/movie/' + id + '?' + opts;
    }
  },
  {
    // Match the app's padded S6 position. Plain 6 is the cached ID of S5.
    name: 'MultiLang HD',
    build: (id, type, s, e) => (type === 'tv'
      ? 'https://ollyembed.pages.dev/tv/' + id + '/' + s + '/' + e + '?server=06'
      : 'https://ollyembed.pages.dev/movie/' + id + '?server=06')
  },
  {
    /*  Best for older / long-running anime and cartoons in the app. The alfa and
     *  gama server hints are the same ones moviezone.js forces. */
    name: 'AnimePahe HD',
    build: (id, type, s, e) => (type === 'tv'
      ? 'https://vidnest.fun/tv/' + id + '/' + s + '/' + e + '?server=alfa'
      : 'https://vidnest.fun/movie/' + id + '?server=gama')
  },
  {
    name: 'VidFast 4K', defaultMovie: true,
    build: (id, type, s, e) => {
      const opts = 'autoPlay=true&theme=FFC107&title=true&poster=true&autoNext=true&nextButton=true';
      return type === 'tv'
        ? 'https://vidfast.vc/tv/' + id + '/' + s + '/' + e + '?' + opts
        : 'https://vidfast.vc/movie/' + id + '?' + opts;
    }
  },
  {
    name: 'Hindi Dub 4K',
    build: (id, type, s, e) => 'https://vidstuck.cc/embed/' +
      (type === 'tv' ? 'tv/' + id + '/' + s + '/' + e : 'movie/' + id) +
      '?server=centaurus&dubLang=hi'
  }
];

/** Clamps a user-supplied integer, so a hostile ?s=/?season= cannot reach a host. */
function watchInt(value, min, max, fallback) {
  const n = parseInt(value, 10);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

function renderWatchPage(item, kind, opts) {
  const isTv = kind === 'tv';
  const title = titleOf(item);
  const year = String(item.release_date || item.first_air_date || '').slice(0, 4);
  const season = isTv ? watchInt(opts && opts.season, 1, 200, 1) : 1;
  const episode = isTv ? watchInt(opts && opts.episode, 1, 500, 1) : 1;
  // Keep existing ?s= links stable. Use a different movie default while
  // VidRift's movie sources return gateway errors after the frame loads.
  const initial = isTv ? 0 : WATCH_SOURCES.findIndex(s => s.defaultMovie);
  // Preserve public ?s=4 links to VidFast after retiring Turbo's slot 3.
  const slot = watchInt(opts && opts.source, 0, WATCH_SOURCES.length, -1);
  const sourceIdx = slot < 0 || slot === 3 ? Math.max(0, initial) : slot > 3 ? slot - 1 : slot;
  const publicSlot = i => i >= 3 ? i + 1 : i;

  const detail = detailPath(kind, item);
  const watchBase = detail + '/watch';
  const source = WATCH_SOURCES[sourceIdx];
  const embed = source.build(item.id, isTv ? 'tv' : 'movie', season, episode);

  const epSuffix = isTv ? ' — S' + season + 'E' + episode : '';
  const heading = title + (year ? ' (' + year + ')' : '') + epSuffix;

  // Server links carry the current episode so switching host keeps your place.
  const keep = isTv ? '&season=' + season + '&episode=' + episode : '';
  // Keep the short watch-page list in the same visual order without renumbering links.
  const order = ['OmniPlay 4K', 'MultiLang HD', 'Hindi Dub 4K', 'VidFast 4K', 'AnimePahe HD'];
  const servers = WATCH_SOURCES.map((s, i) => ({ s, i }))
    .sort((a, b) => order.indexOf(a.s.name) - order.indexOf(b.s.name))
    .map(({ s, i }) => '<li>' + (i === sourceIdx
    ? '<span aria-current="true">' + esc(s.name) + '</span>'
    : '<a rel="nofollow" href="' + esc(watchBase + '?s=' + publicSlot(i) + keep) + '">' + esc(s.name) + '</a>')
    + '</li>').join('');

  const episodePicker = isTv ? `
    <form class="ep-form" method="get" action="${esc(watchBase)}">
      <input type="hidden" name="s" value="${publicSlot(sourceIdx)}">
      <label for="season">Season</label>
      <input id="season" name="season" type="number" min="1" max="200" value="${season}">
      <label for="episode">Episode</label>
      <input id="episode" name="episode" type="number" min="1" max="500" value="${episode}">
      <button type="submit">Play</button>
    </form>` : '';

  const body = `
<div class="wrap">
  <section style="margin-top:22px">
    <h1 style="font-size:clamp(1.35rem,3.2vw,2rem)">${esc(heading)}</h1>
    <div class="player-shell">
      <div class="player-frame">
        <iframe src="${esc(embed)}"
          title="${esc('Watch ' + heading + ' on MovieZone')}"
          allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
          allowfullscreen referrerpolicy="origin" loading="eager"></iframe>
      </div>
    </div>

    <h2 class="skip">Streaming servers</h2>
    <ul class="srv">${servers}</ul>
    ${episodePicker}
    <p class="watch-note">If the player stays blank or says the video is unavailable, pick a
      different server above — availability differs by network and region. Audio language and
      quality are chosen inside the player.</p>

    <!-- Ad slot: BELOW the player and below the server switcher, never above and
         never between them. Above the player it would delay the one thing the
         visitor came for; wedged between the player and the server pills it would
         collect the taps of everyone whose stream did not start. Down here it is
         seen by someone who is already watching, and misses nobody's controls.
         Its height is reserved in BASE_CSS, so it cannot shove the back-link and
         footer around when it arrives. -->
    ${adSlot()}

    <p class="watch-note"><a href="${esc(detail)}">&larr; Back to ${esc(title)} details</a></p>
  </section>
</div>`;

  return renderShell({
    title: 'Watch ' + heading + ' online — MovieZone',
    description: 'Stream ' + title + (year ? ' (' + year + ')' : '') + ' on MovieZone.',
    canonicalPath: detail,          // the detail page is the canonical surface
    ogImage: item.poster_path ? IMG_POSTER_LG + item.poster_path : '',
    robots: 'noindex, follow',
    ads: true,
    breadcrumbs: [
      { name: 'Home', path: '/' },
      { name: isTv ? 'Web Series' : 'Movies', path: isTv ? '/series/web-series' : '/movies/popular' },
      { name: title, path: detail },
      { name: 'Watch' }
    ],
    body
  });
}

function registerSeoRoutes(app, deps) {
  const tmdb = deps && deps.tmdb;
  if (typeof tmdb !== 'function') {
    throw new TypeError('registerSeoRoutes requires deps.tmdb to be a function');
  }
  const cache = (deps && deps.cache) || null;

  const cacheGet = (key) => {
    try { return cache ? cache.get(key) : undefined; } catch { return undefined; }
  };
  const cacheSet = (key, value) => {
    try { if (cache) cache.set(key, value); } catch { /* cache is best-effort */ }
  };

  // ── Detail pages ──────────────────────────────────────────────────
  const detailHandler = (kind) => async (req, res, next) => {
    const parsed = parseIdSlug(req.params.slug);
    if (!parsed) return next();

    const cacheKey = 'ssr:' + kind + ':' + parsed.id;
    const cached = cacheGet(cacheKey);

    let item = cached && cached.item;
    if (!item) {
      try {
        item = await tmdb('/' + kind + '/' + parsed.id, {
          language: 'en-US',
          append_to_response: 'credits,similar,recommendations,videos,watch/providers,release_dates,content_ratings',
          /*  Without this, TMDB applies `language` to the appended videos too and
           *  returns only English-tagged ones — so trailerOf() found nothing for
           *  Hindi, Tamil or Telugu titles and the trailer link silently vanished
           *  on exactly the pages that most need it. Same list moviezone.js uses;
           *  `null` covers videos with no language tag, which is what regional
           *  distributors usually upload. */
          include_video_language: 'en,hi,ta,te,ml,kn,mr,bn,pa,ja,ko,null'
        });
      } catch (err) {
        const status = err && (err.tmdbStatus || err.status);
        if (status === 404) return next();
        console.warn('[seo-ssr] ' + kind + '/' + parsed.id + ' failed:', err && err.message);
        return next(err);
      }
    }
    if (!item || !item.id) return next();

    const title = titleOf(item);
    if (!title) return next();

    // One canonical URL per title: redirect a wrong/absent slug to the real one.
    const wantSlug = slugify(title);
    if (wantSlug && parsed.slug !== wantSlug) {
      res.set('Cache-Control', DETAIL_CACHE);
      return res.redirect(301, detailPath(kind, item));
    }

    let html = cached && cached.html;
    if (!html) {
      html = renderDetailPage(item, kind);
      cacheSet(cacheKey, { item, html });
    }

    res.set('Content-Type', 'text/html; charset=utf-8');
    res.set('Cache-Control', DETAIL_CACHE);
    res.set('X-Robots-Tag', 'index, follow');
    return res.status(200).send(html);
  };

  app.get('/movie/:slug', detailHandler('movie'));
  app.get('/tv/:slug', detailHandler('tv'));

  /*  Server-rendered player. Registered AFTER the detail routes but matched on a
   *  longer path, so Express routes /movie/:slug/watch here and /movie/:slug to
   *  the detail page above. Shares the detail cache entry for the TMDB item —
   *  only the HTML differs, and the player HTML is cheap to build.
   */
  const watchHandler = (kind) => async (req, res, next) => {
    const parsed = parseIdSlug(req.params.slug);
    if (!parsed) return next();

    const cacheKey = 'ssr:' + kind + ':' + parsed.id;
    const cached = cacheGet(cacheKey);

    let item = cached && cached.item;
    if (!item) {
      try {
        item = await tmdb('/' + kind + '/' + parsed.id, { language: 'en-US' });
      } catch (err) {
        const status = err && (err.tmdbStatus || err.status);
        if (status === 404) return next();
        console.warn('[seo-ssr] watch ' + kind + '/' + parsed.id + ' failed:', err && err.message);
        return next(err);
      }
    }
    if (!item || !item.id) return next();

    const title = titleOf(item);
    if (!title) return next();

    // Keep one URL per title here too, so a stale slug does not fork the page.
    const wantSlug = slugify(title);
    if (wantSlug && parsed.slug !== wantSlug) {
      res.set('Cache-Control', DETAIL_CACHE);
      return res.redirect(301, detailPath(kind, item) + '/watch' + (req.url.includes('?')
        ? req.url.slice(req.url.indexOf('?')) : ''));
    }

    const html = renderWatchPage(item, kind, {
      source: req.query.s,
      season: req.query.season,
      episode: req.query.episode
    });

    res.set('Content-Type', 'text/html; charset=utf-8');
    // Shorter than the detail page: embed hosts rotate, and a stale player frame
    // is worse than a slightly slower page.
    res.set('Cache-Control', 'public, max-age=300, s-maxage=900');
    res.set('X-Robots-Tag', 'noindex, follow');
    return res.status(200).send(html);
  };

  app.get('/movie/:slug/watch', watchHandler('movie'));
  app.get('/tv/:slug/watch', watchHandler('tv'));

  // ── Category pages ────────────────────────────────────────────────
  const categoryHandler = (family) => async (req, res, next) => {
    const slug = String(req.params.slug || '').toLowerCase();
    const cat = CATEGORIES[slug];
    if (!cat || cat.family !== family) return next();

    let page = parseInt(req.query.page, 10);
    if (!Number.isFinite(page) || page < 1) page = 1;
    page = Math.min(page, 25); // beyond this the data thins out and adds no SEO value

    const cacheKey = 'ssr:cat:' + family + ':' + slug + ':' + page;
    const cachedHtml = cacheGet(cacheKey);
    if (cachedHtml) {
      res.set('Content-Type', 'text/html; charset=utf-8');
      res.set('Cache-Control', CATEGORY_CACHE);
      return res.status(200).send(cachedHtml);
    }

    let results = [];
    let totalPages = 1;
    // Platform pages lead with what is new this month (see ottLatestParams).
    // Fetched in parallel and allowed to fail on its own: a missing rail must
    // never cost the page its main list.
    const latestParams = page === 1 ? ottLatestParams(cat) : null;
    const latestPromise = latestParams
      ? tmdb(cat.endpoint, Object.assign({ language: 'en-US', page: '1' }, latestParams))
        .then((d) => (d && d.results) || [], () => [])
      : Promise.resolve(null);
    try {
      const data = await tmdb(cat.endpoint, Object.assign(
        { language: 'en-US', page: String(page), ...(cat.endpoint==='/discover/movie'?{region:'IN'}:{}) },
        cat.params || {}
      ));
      results = ((data && data.results) || []).filter((r) => r && r.id && r.poster_path);
      totalPages = Math.max(1, Math.min(parseInt(data && data.total_pages, 10) || 1, 25));
    } catch (err) {
      console.warn('[seo-ssr] category ' + slug + ' failed:', err && err.message);
      // Still render the page: the copy, schema and internal links are the
      // SEO payload, and an empty grid beats a 500 for both users and crawlers.
    }
    const latest = await latestPromise;

    const html = renderCategoryPage(slug, cat, results, page, totalPages, latest);
    if (results.length) cacheSet(cacheKey, html);

    res.set('Content-Type', 'text/html; charset=utf-8');
    res.set('Cache-Control', results.length ? CATEGORY_CACHE : 'no-store');
    res.set('X-Robots-Tag', page > 1 ? 'noindex, follow' : 'index, follow');
    return res.status(200).send(html);
  };

  app.get('/movies/:slug', categoryHandler('movies'));
  app.get('/series/:slug', categoryHandler('series'));

  // ── Franchise hubs ("golmaal all parts", "marvel movies in order") ───────
  app.get(FRANCHISE_INDEX_PATH, (req, res) => {
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.set('Cache-Control', CATEGORY_CACHE);
    res.set('X-Robots-Tag', 'index, follow');
    return res.status(200).send(renderFranchiseIndex());
  });
  app.get(FRANCHISE_INDEX_PATH + '/:slug', async (req, res, next) => {
    const f = FRANCHISE_BY_SLUG[String(req.params.slug || '').toLowerCase()];
    if (!f) return next();
    const cacheKey = 'ssr:franchise:' + f.slug;
    let html = cacheGet(cacheKey);
    if (!html) {
      let catalog = null;
      try { catalog = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'collections-catalog.json'), 'utf8')); } catch (e) { catalog = null; }
      const data = await loadFranchise(f, tmdb, catalog);
      html = renderFranchisePage(f, data);
      if (data.movies.length) cacheSet(cacheKey, html);
    }
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.set('Cache-Control', CATEGORY_CACHE);
    res.set('X-Robots-Tag', 'index, follow');
    return res.status(200).send(html);
  });

  // Bare family URLs are useful entry points; send them to the best default.
  app.get('/movies', (req, res) => res.redirect(301, '/movies/popular'));
  app.get('/series', (req, res) => res.redirect(301, '/series/web-series'));

  // ── Sitemaps ──────────────────────────────────────────────────────
  const sendXml = (res, xml) => {
    res.set('Content-Type', 'application/xml; charset=utf-8');
    res.set('Cache-Control', SITEMAP_CACHE);
    return res.status(200).send(xml);
  };

  // ── A-Z browse hubs ──────────────────────────────────────────────────
  const browseEntries = () => {
    const cache = readSitemapCache();
    if (!cache) return null;
    return cache.movie.map((m) => Object.assign({ media_type: 'movie' }, m))
      .concat(cache.tv.map((t) => Object.assign({ media_type: 'tv' }, t)));
  };

  app.get('/browse', (req, res, next) => {
    const all = browseEntries();
    if (!all) return next();
    const counts = {};
    all.forEach((e) => {
      const l = browseLetterOf(titleOf(e));
      counts[l] = (counts[l] || 0) + 1;
    });
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.set('Cache-Control', BROWSE_CACHE);
    res.set('X-Robots-Tag', 'index, follow');
    return res.status(200).send(renderBrowseIndexPage(counts));
  });

  app.get('/browse/:letter', (req, res, next) => {
    const letter = String(req.params.letter || '').toLowerCase();
    if (BROWSE_LETTERS.indexOf(letter) === -1) return next();

    const all = browseEntries();
    if (!all) return next();

    const entries = all
      .filter((e) => browseLetterOf(titleOf(e)) === letter)
      .sort((a, b) => titleOf(a).localeCompare(titleOf(b), 'en'));

    const totalPages = Math.max(1, Math.ceil(entries.length / BROWSE_PER_PAGE));
    let page = parseInt(req.query.page, 10);
    if (!Number.isFinite(page) || page < 1) page = 1;
    if (page > totalPages) return res.redirect(301, '/browse/' + letter);

    const slice = entries.slice((page - 1) * BROWSE_PER_PAGE, page * BROWSE_PER_PAGE);

    res.set('Content-Type', 'text/html; charset=utf-8');
    res.set('Cache-Control', BROWSE_CACHE);
    res.set('X-Robots-Tag', 'index, follow');
    return res.status(200).send(renderBrowseLetterPage(letter, slice, page, totalPages));
  });

  app.get('/sitemap.xml', (req, res) => sendXml(res, buildSitemapIndex()));
  app.get('/sitemap-browse.xml', (req, res) => sendXml(res, buildBrowseSitemap()));
  app.get('/sitemap-static.xml', (req, res) => sendXml(res, buildStaticSitemap()));

  // Prefer the nightly cache (full catalogue, zero upstream calls). Fall back
  // to the original bounded live fetch whenever the cache file is missing.
  const mediaSitemap = (kind) => async (req, res) => {
    const chunk = parseInt(req.params.chunk, 10);
    const fileCache = readSitemapCache();

    if (fileCache && fileCache[kind] && fileCache[kind].length) {
      const all = fileCache[kind];
      const chunks = Math.ceil(all.length / SITEMAP_CHUNK_SIZE);
      const index = Number.isFinite(chunk) ? chunk : 1;
      // 404 is how a sitemap is retired. An empty <urlset> was tried instead and
      // reverted: sitemap.xsd requires at least one <url>, so the response was
      // rejected as invalid XML — a worse report than a clean fetch failure.
      // The shard count is kept stable by SITEMAP_CHUNK_SIZE, so this path is
      // now only reached by URLs that never existed.
      if (index < 1 || index > Math.max(1, chunks)) return res.status(404).end();
      const slice = chunks > 1
        ? all.slice((index - 1) * SITEMAP_CHUNK_SIZE, index * SITEMAP_CHUNK_SIZE)
        : all;
      return sendXml(res, buildMediaSitemap(slice, kind));
    }

    const cacheKey = 'ssr:sitemap:' + kind;
    const cached = cacheGet(cacheKey);
    if (cached) return sendXml(res, cached);

    let xml;
    try {
      const items = await collectSitemapItems(tmdb, kind, 8);
      xml = buildMediaSitemap(items, kind);
      if (items.length) cacheSet(cacheKey, xml);
    } catch (err) {
      console.warn('[seo-ssr] sitemap ' + kind + ' failed:', err && err.message);
      const catalog = collectionsCatalogIds();
      xml = buildMediaSitemap(kind === 'tv' ? catalog.tv : catalog.movies, kind);
    }
    return sendXml(res, xml);
  };

  app.get('/sitemap-movies.xml', mediaSitemap('movie'));
  app.get('/sitemap-tv.xml', mediaSitemap('tv'));
  app.get('/sitemap-movies-:chunk.xml', mediaSitemap('movie'));
  app.get('/sitemap-tv-:chunk.xml', mediaSitemap('tv'));

  console.log('🔎 SEO SSR routes active: /movie/:slug, /tv/:slug, /movies/:slug, /series/:slug, /browse, /sitemap*.xml');
}

// ═══════════════════════════════════════════════════════════════════════════
//  HOMEPAGE CRITICAL PATH
//
//  Every decision below came out of a trace on an emulated Pixel 5 over Slow 4G
//  with 4x CPU throttling, hitting the real API. Medians of 4 runs:
//
//    current live head ........................ FCP 1264ms   LCP 3220ms
//    remove all three script preloads ......... FCP 1076ms   LCP 3708ms  (worse)
//    + preload CSS, tv-mode async ............. FCP 1238ms   LCP 3272ms
//    + preload the hero backdrop .............. FCP 1370ms   LCP 2796ms
//    + warm the first-screen API .............. FCP 1382ms   LCP 2712ms  (best)
//
//  The LCP element is the first carousel slide background, which is
//  movie/popular[0].backdrop_path. It cannot exist until moviezone.min.js has
//  downloaded, executed, called the API and rendered the carousel — a four-step
//  serial chain. That is why stripping every script preload backfired: it gave
//  the stylesheet its bandwidth (FCP improved) but starved the one bundle the
//  LCP chain runs through.
//
//  So the head is split by what each resource actually gates:
//    · moviezone.min.css  preloaded — first paint blocks on it
//    · moviezone.min.js   preload KEPT — the LCP chain runs through it
//    · search-engine/tv-mode preloads dropped — on neither path
//    · hero backdrop      preloaded — turns a 2.4s serial wait into a parallel one
//    · first-screen API   warmed — responses are public, max-age=7200, so the
//                         app's own fetch a second later is a cache hit
//
//  FCP moves ~120ms the wrong way. That is the intended trade: LCP is the Core
//  Web Vital, FCP is not, and the LCP gain is four times larger.
// ═══════════════════════════════════════════════════════════════════════════

/*  The hero backdrop is the homepage LCP element, and it is chosen at runtime
 *  from a re-ranked candidate list — not necessarily the title this build saw.
 *  A single-URL preload therefore missed twice over: wrong size on desktop
 *  (the client asks for w1280, the preload named w780) and, whenever the
 *  ranking picked a different title, wrong image entirely. Both cost a full
 *  backdrop download on the critical path and delayed the real LCP.
 *
 *  Declaring the candidate set instead lets the preload and the <img> resolve
 *  to the identical URL on every viewport, and the accompanying meta tag lets
 *  the client pin this exact title to slide 0 so the guess is not wasted.
 */
/*  Kept byte-identical to HERO_WIDE_MQ in moviezone.js. If one side changes,
 *  the preload stops matching the request and the hero is downloaded twice. */
const WIDE_MQ = '(min-width: 1025px)';
const MOBILE_MQ = '(max-width: 1024px)';
/*  Upright phones get the poster (HERO_PORTRAIT_MQ in moviezone.js). The backdrop
 *  preload is then narrowed to NARROW_MQ so the two preloads never overlap. */
const PORTRAIT_MQ = '(max-width: 767px) and (orientation: portrait)';
const NARROW_MQ = '(max-width: 1024px) and (min-width: 768px), (max-width: 1024px) and (orientation: landscape)';
const POSTER_PATH_RE = /^\/[A-Za-z0-9_-]+\.(?:jpg|jpeg|png|webp)$/;
const posterUrl = (p) => 'https://image.tmdb.org/t/p/w780' + p;

function heroPreloadTag(heroUrl, posterPath) {
  const m = /^(https:\/\/image\.tmdb\.org\/t\/p\/)w\d+(\/.+)$/.exec(heroUrl);
  const poster = POSTER_PATH_RE.test(posterPath || '') ? posterPath : '';
  if (!m) {
    return '<link rel="preload" as="image" href="' + escAttr(heroUrl) + '" fetchpriority="high">\n';
  }
  const base = m[1], path = m[2];

  /*  Two links, one per branch of HERO_WIDE_MQ in moviezone.js. A srcset was
   *  tried first and rejected by measurement: `sizes` resolves against device
   *  pixels, so a DPR2 phone asks for ~820px and the browser upgrades it to
   *  w1280 — 116KB where the app intends 45KB. A media query is evaluated on
   *  CSS pixels, which is the same axis the client branches on, so the two
   *  always agree.
   */
  return (poster
         ? '<link rel="preload" as="image" media="' + PORTRAIT_MQ + '"'
           + ' href="' + escAttr(posterUrl(poster)) + '" fetchpriority="high">\n'
         : '')
       + '<link rel="preload" as="image" media="' + (poster ? NARROW_MQ : MOBILE_MQ) + '"'
       + ' href="' + escAttr(base + 'w780' + path) + '" fetchpriority="high">\n'
       + '<link rel="preload" as="image" media="' + WIDE_MQ + '"'
       + ' href="' + escAttr(base + 'w1280' + path) + '" fetchpriority="high">\n'
       + '<meta name="mz-hero-backdrop" content="' + escAttr(path) + '">\n'
       + (poster ? '<meta name="mz-hero-poster" content="' + escAttr(poster) + '">\n' : '');
}

/* ── The hero slide, server-rendered ─────────────────────────────────────────
 *
 *  WHY THIS EXISTS
 *  heroPreloadTag() above puts the LCP backdrop in <head>, but #carouselTrack
 *  ships empty: slide 0's <img> is created by buildCarousel(), which cannot run
 *  until the bundle has parsed AND several TMDB responses have been aggregated
 *  and ranked. On a cold load that is comfortably more than the ~3s Chrome
 *  allows, so the browser reported
 *
 *    The resource https://image.tmdb.org/t/p/w1280/… was preloaded using link
 *    preload but not used within a few seconds from the window's load event.
 *
 *  and the warning was accurate: the preload was correct, just consumed far too
 *  late to count. Verified against live TMDB — the preloaded title was
 *  movie/popular[0], released, with both images, so pinPreloadedHero() does put
 *  it on slide 0; the URL was never the problem.
 *
 *  So the fix is to give the parser something to consume immediately: the same
 *  slide 0 markup buildOne() would produce, emitted statically. Three things
 *  follow from that, all of them wanted:
 *    • the preload is consumed during parse, so the warning cannot fire,
 *    • the LCP image is requested before the bundle is even fetched rather than
 *      after it plus three API calls,
 *    • the hero paints something on the first frame instead of an empty box.
 *
 *  buildCarousel() clears #carouselTrack and rebuilds it, which drops this node.
 *  That costs nothing: pinPreloadedHero() puts the same title on slide 0 and the
 *  rebuilt <img> asks for the identical URL, so it is served from cache.
 *
 *  The <source media> branches are the same two as heroPreloadTag(), for the
 *  same reason documented there — the img must resolve to whichever URL the
 *  matching preload fetched, and only a CSS-pixel media query agrees with the
 *  client's matchMedia() branch.
 */
const HERO_SLIDE_MARK = '<!--MZ_HERO_SLIDE-->';
const HERO_SLIDE_END = '<!--/MZ_HERO_SLIDE-->';
const HERO_SLIDE_RE = /<!--MZ_HERO_SLIDE-->[\s\S]*?<!--\/MZ_HERO_SLIDE-->/;
const TRACK_OPEN = '<div class="carousel-track" id="carouselTrack">';

function heroSlideMarkup(heroUrl, posterPath) {
  const poster = POSTER_PATH_RE.test(posterPath || '') ? posterPath : '';
  const m = /^(https:\/\/image\.tmdb\.org\/t\/p\/)w\d+(\/.+)$/.exec(heroUrl);
  const img = (url) => '<img class="slide-bg-img" src="' + escAttr(url) + '" alt=""'
    + ' width="1280" height="720" fetchpriority="high" decoding="async" draggable="false">';

  const picture = !m ? img(heroUrl)
    : '<picture>'
      + (poster ? '<source media="' + PORTRAIT_MQ + '" srcset="' + escAttr(posterUrl(poster)) + '">' : '')
      + '<source media="' + MOBILE_MQ + '" srcset="' + escAttr(m[1] + 'w780' + m[2]) + '">'
      + '<source media="' + WIDE_MQ + '" srcset="' + escAttr(m[1] + 'w1280' + m[2]) + '">'
      + img(m[1] + 'w1280' + m[2])
      + '</picture>';

  // aria-hidden: the real slide carries the title, link and badge. This is a
  // backdrop only, and it is replaced within a second, so it must not be
  // announced or land in the tab order.
  return '<div class="carousel-slide active" data-mz-hero-ssr aria-hidden="true">'
    + '<div class="slide-bg">' + picture + '</div>'
    + '<div class="slide-gradient"></div>'
    + '</div>';
}

/**
 * Renders slide 0's backdrop into #carouselTrack so the <head> preload is
 * consumed during parse.
 *
 * Idempotent, and a pure function of the original file: a previous run's region
 * is removed before a new one is written, so build-time and runtime callers
 * cannot stack. Returns the shell untouched when there is no hero to render or
 * the carousel markup has moved.
 *
 * @param {string} shell     index.html contents
 * @param {string} [heroUrl] absolute URL of the hero backdrop, same value passed
 *                           to optimizeHomeHead
 * @returns {string} rewritten HTML
 */
function injectHeroSlide(shell, heroUrl, posterPath) {
  if (!shell) return shell;
  const html = shell.replace(HERO_SLIDE_RE, '');
  if (!heroUrl) return html;

  const at = html.indexOf(TRACK_OPEN);
  if (at === -1) return html;

  const cut = at + TRACK_OPEN.length;
  return html.slice(0, cut)
    + HERO_SLIDE_MARK + heroSlideMarkup(heroUrl, posterPath) + HERO_SLIDE_END
    + html.slice(cut);
}

const PERF_HEAD_MARK = '<!--MZ_PERF_HEAD-->';
/*  `\r?\n?` and not `\n?`, and that one character is the whole drift story.
 *
 *  index.html is stored CRLF. With `\n?` this pattern could not consume the line
 *  break after the closing marker — `\n?` sees `\r` and matches zero — so every
 *  run removed the block, left the orphaned `\r\n`, and then wrote the block back
 *  with its own break: one extra blank line added to <head> per nightly build,
 *  forever. optimizeHomeHead() documents itself as "a pure function of the
 *  original file rather than a diff on top of itself", and on the file it actually
 *  ships against it was neither. Proven by running it twice on the real
 *  index.html — watch-page-check.js now asserts exactly that. */
const PERF_HEAD_RE = /<!--MZ_PERF_HEAD-->[\s\S]*?<!--\/MZ_PERF_HEAD-->\r?\n?/;

/*  ── NO TMDB WARM-UP IN <head> ANY MORE ──
 *
 *  This block used to end with a script that fired /movie/popular and
 *  /trending/movie/week from <head>, and moviezone.js waited up to 600 ms to
 *  adopt them and drop them from its first batch. That wait made the batch plan
 *  timing-dependent (12, 11 or 10 paths for the same carousel), and the Worker
 *  caches an assembled plan by its hash - so most first screens became cold
 *  assembles at the edge. tmdbBatch() now always sends the full, identical plan,
 *  which already contains both paths, so the warm-up had become a second
 *  download of the same data plus two extra Worker invocations per cold visit.
 *  It is gone, along with the mz_warm_ts marker that only it read. */

/**
 * Rewrites the <head> of index.html for the critical path.
 *
 * Idempotent — the injected region is delimited, and a previous run is removed
 * before a new one is written, so build-time and runtime callers cannot stack.
 * Markup outside <head> is never touched.
 *
 * @param {string} shell     index.html contents
 * @param {string} [heroUrl] absolute URL of the hero backdrop to preload
 * @returns {string} rewritten HTML (unchanged if the expected head is absent)
 */
function optimizeHomeHead(shell, heroUrl, posterPath) {
  if (!shell) return shell;

  /*  The host file's line ending, not this process's. index.html is CRLF on a
   *  Windows checkout and LF in CI, and a block written with the wrong one is a
   *  diff on every single run even when every line is byte-identical — which is
   *  how this was found: a line-by-line comparison reported ZERO differing lines
   *  while the two strings were still unequal. Detect and reuse. */
  const NL = /\r\n/.test(shell) ? '\r\n' : '\n';

  let html = shell.replace(PERF_HEAD_RE, '');
  html = html.replace(/[ \t]*<meta name="mz-hero-backdrop"[^>]*>\r?\n?/g, '');

  // Restore anything a previous run rewrote, so this is a pure function of the
  // original file rather than a diff on top of itself.
  /*  The optional leading slash matters.
   *
   *  index.html now references its bundles root-absolutely ("/moviezone.min.css"),
   *  because the old relative form resolved against the directory on nested SSR
   *  routes — /movie/<slug> asked for /movie/moviezone.min.js, got the SPA
   *  fallback's index.html, and every bundle failed with "Unexpected token '<'".
   *  These patterns have to match either form, or this function silently becomes a
   *  no-op and the hero preload stops being refreshed.
   */
  html = html.replace(
    /<link rel="stylesheet" href="(\/?tv-mode\.min\.css[^"]*)" media="print"[^>]*>/,
    '<link rel="stylesheet" href="$1">'
  );
  html = html.replace(
    /<link rel="preload" href="(\/?moviezone\.min\.css[^"]*)" as="style"[^>]*>\r?\n?/, ''
  );

  const cssLink = html.match(/<link rel="stylesheet" href="(\/?moviezone\.min\.css[^"]*)">/);
  if (!cssLink) return shell;   // unexpected shape — leave the file alone

  // 1. drop preloads for bundles that gate neither first paint nor LCP
  html = html.replace(
    /[ \t]*<link[^>]*rel="preload"[^>]*as="script"[^>]*>\r?\n?/g,
    (tag) => (tag.indexOf('moviezone.min.js') !== -1 ? tag : '')
  );

  // 2. tv-mode stylesheet must not block first paint (JS enables TV mode later)
  html = html.replace(
    /<link rel="stylesheet" href="(\/?tv-mode\.min\.css[^"]*)">/,
    '<link rel="stylesheet" href="$1" media="print" '
    + 'onload="this.media=\'all\';this.onload=null">'
  );

  // 3. everything that has to start early, in priority order, after the CSS link
  /*  NO `<link rel="preload" as="style">` for the stylesheet.
   *
   *  It used to be the first line of this block, and it was pure waste: the block
   *  is inserted immediately AFTER the `<link rel="stylesheet">` for the same URL,
   *  which the preload scanner has already discovered at the highest priority in
   *  the same pass. Chrome reports it as a duplicate-priority preload. It was
   *  removed from index.html by hand once and this template put it straight back
   *  on the next build: the template is the source of truth, and index.html has
   *  to stay a byte-identical product of it. */
  const block = PERF_HEAD_MARK + '\n'
    + (heroUrl ? heroPreloadTag(heroUrl, posterPath) : '')
    + '<!--/MZ_PERF_HEAD-->';

  /*  Built with '\n' throughout for readability, then normalised to the host
   *  file's ending in one place. The block never contains a literal '\r', so this
   *  substitution cannot double up. */
  const blockNL = NL === '\n' ? block : block.replace(/\n/g, NL);

  return html.replace(cssLink[0], cssLink[0] + NL + blockNL);
}

/** Minimal attribute escaping for a URL we build ourselves. */
function escAttr(v) {
  return String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/**
 * Registers the homepage handler. MUST be called BEFORE app.use(express.static(...))
 * in server.js, otherwise the static middleware answers "/" first and this
 * never runs.
 *
 * Two jobs:
 *   1. Inject server-rendered links to real detail pages into index.html, so
 *      the homepage passes authority into the catalogue instead of dead-ending.
 *   2. Mark "/?search=..." noindex — search result URLs are an infinite
 *      duplicate space and should never enter the index.
 *
 * Any failure calls next(), so express.static serves the untouched file. The
 * homepage can never go down because of this layer.
 */
function registerHomeSsr(app, deps) {
  const tmdb = deps && deps.tmdb;
  const getCache = (deps && deps.getCache) || (() => (deps && deps.cache) || null);

  app.get('/', async (req, res, next) => {
    let shell;
    try {
      shell = readHomeShell();
    } catch {
      return next();
    }

    // ── search results: same page, but never indexable ──
    if (req.query && typeof req.query.search === 'string' && req.query.search.trim()) {
      const noindex = shell.replace(
        /<meta name="robots" content="[^"]*">/i,
        '<meta name="robots" content="noindex, follow">'
      );
      res.set('Content-Type', 'text/html; charset=utf-8');
      res.set('Cache-Control', 'public, max-age=0, must-revalidate');
      res.set('X-Robots-Tag', 'noindex, follow');
      return res.status(200).send(noindex);
    }

    if (typeof tmdb !== 'function' || shell.indexOf(HOME_ANCHOR) === -1) return next();
    // Already injected at build time and TMDB is unreachable? Ship it as-is.

    let cache = null;
    try { cache = getCache(); } catch { cache = null; }
    const cacheKey = 'ssr:home:links:'+istTodayIso();

    let html;
    try { html = cache && cache.get(cacheKey); } catch { html = null; }

    if (!html) {
      let block = '';
      try {
        /*  Three pages per source, not one. Measured: filtering /tv/popular leaves
         *  19 of 40 rows, so a single page cannot fill twenty series links. The
         *  whole result is memoised under `ssr:home:links`, so this is a handful of
         *  requests per cache window rather than per visitor. */
        const seriesQ = homeLinkSeriesQuery();
        const seriesEndpoint = seriesQ ? seriesQ.endpoint : '/tv/popular';
        const seriesParams = seriesQ ? seriesQ.params : {};
        const pages = [1, 2, 3];
        const ask = (endpoint, extra) => pages.map((p) => tmdb(
          endpoint, Object.assign({ language: 'en-US', page: String(p) }, extra || {})
        ).catch(() => null));

        const [tr, po, tv] = await Promise.all([
          Promise.all(ask('/trending/movie/week')),
          Promise.all(ask('/movie/popular')),
          Promise.all(ask(seriesEndpoint, seriesParams))
        ]);
        block = renderHomeLinkBlock({
          trending: pickHomeLinks(tr, 20, 'movie'),
          popular: pickHomeLinks(po, 20, 'movie'),
          tv: pickHomeLinks(tv, 20, 'tv')
        });
      } catch (err) {
        console.warn('[seo-ssr] homepage link block failed:', err && err.message);
      }

      // Even with no TMDB data the category + A-Z links are worth shipping.
      if (!block) block = renderHomeLinkBlock({ trending: [], popular: [], tv: [] });
      if (!block) return next();

      html = injectHomeLinks(shell, block);
      if (!html) return next();
      try { if (cache) cache.set(cacheKey, html); } catch { /* best effort */ }
    }

    res.set('Content-Type', 'text/html; charset=utf-8');
    res.set('Cache-Control', HOME_CACHE);
    res.set('X-Robots-Tag', 'index, follow');
    return res.status(200).send(html);
  });

  console.log('🏠 Homepage SSR link block active on /');
}

// ══════════════════════════════════════════════════════════════════════════
//  FRANCHISE HUBS  (/collection, /collection/<slug>)
//  "All parts in order" pages. Measured India demand (Google Ads, Oct 2026):
//  marvel movies in order 201K/mo, shinchan movies 74K, harry potter all parts
//  33K, fast and furious all parts 27K, chhota bheem movies 22K, doraemon movies
//  list 18K, ben 10 movies 15K, motu patlu movies 12K, golmaal all parts 1.6K,
//  dhamaal all parts 1.9K - ~440K searches a month, all low competition, and
//  the site had no page that answered any of them.
//
//  Each page is a real answer, not a doorway: every part in release order with
//  its year, rating and a one-line synopsis, the upcoming part if one is dated,
//  quick facts, the TV series for kids/anime franchises, and an FAQ written
//  from the data. Data is TMDB collections (or the curated universes in
//  collections-catalog.json), so a new part appears the day TMDB lists it.
// ══════════════════════════════════════════════════════════════════════════

/*  slug is the URL and matches the query people type. group drives the related
 *  links. collections = TMDB collection ids; tv = TMDB tv ids; universe = a key
 *  in collections-catalog.json (no API call). */
const FRANCHISES = [
  // Bollywood / Indian
  { slug: 'golmaal-all-parts', name: 'Golmaal', group: 'indian', collections: [483464] },
  { slug: 'housefull-all-parts', name: 'Housefull', group: 'indian', collections: [142015] },
  { slug: 'dhamaal-all-parts', name: 'Dhamaal', group: 'indian', collections: [142021] },
  { slug: 'hera-pheri-all-parts', name: 'Hera Pheri', group: 'indian', collections: [142022] },
  { slug: 'welcome-all-parts', name: 'Welcome', group: 'indian', collections: [401655] },
  { slug: 'singham-cop-universe-in-order', name: 'Rohit Shetty Cop Universe (Singham)', short: 'Cop Universe', group: 'indian', universe: 'cop-universe' },
  { slug: 'yrf-spy-universe-in-order', name: 'YRF Spy Universe', group: 'indian', universe: 'yrf-spy' },
  { slug: 'stree-maddock-horror-universe-in-order', name: 'Stree & Maddock Horror Comedy Universe', short: 'Maddock Universe', group: 'indian', universe: 'maddock' },
  { slug: 'krrish-all-parts', name: 'Krrish', group: 'indian', collections: [246091] },
  { slug: 'dhoom-all-parts', name: 'Dhoom', group: 'indian', collections: [44976] },
  { slug: 'race-all-parts', name: 'Race', group: 'indian', collections: [259256] },
  { slug: 'bhool-bhulaiyaa-all-parts', name: 'Bhool Bhulaiyaa', group: 'indian', collections: [977824] },
  { slug: 'jolly-llb-all-parts', name: 'Jolly LLB', group: 'indian', collections: [557748] },
  { slug: 'munna-bhai-all-parts', name: 'Munna Bhai', group: 'indian', collections: [44722] },
  { slug: 'fukrey-all-parts', name: 'Fukrey', group: 'indian', collections: [489399] },
  { slug: 'drishyam-all-parts', name: 'Drishyam', group: 'indian', collections: [1029834] },
  { slug: 'dabangg-all-parts', name: 'Dabangg', group: 'indian', collections: [256433] },
  { slug: 'baahubali-all-parts', name: 'Baahubali', group: 'indian', collections: [350309] },
  { slug: 'kgf-all-parts', name: 'KGF', group: 'indian', collections: [657153] },
  { slug: 'pushpa-all-parts', name: 'Pushpa', group: 'indian', collections: [921781] },
  // Hollywood
  { slug: 'marvel-movies-in-order', name: 'Marvel (MCU)', h1: 'Marvel Movies in Order', group: 'hollywood', universe: 'mcu' },
  { slug: 'harry-potter-all-parts', name: 'Harry Potter', group: 'hollywood', collections: [1241] },
  { slug: 'fast-and-furious-all-parts', name: 'Fast & Furious', group: 'hollywood', collections: [9485] },
  { slug: 'mission-impossible-all-parts', name: 'Mission: Impossible', group: 'hollywood', collections: [87359] },
  { slug: 'conjuring-movies-in-order', name: 'The Conjuring', group: 'hollywood', collections: [313086] },
  { slug: 'dc-movies-in-order', name: 'DC Extended Universe', short: 'DC', group: 'hollywood', universe: 'dceu' },
  { slug: 'x-men-movies-in-order', name: 'X-Men', group: 'hollywood', universe: 'x-men' },
  { slug: 'star-wars-movies-in-order', name: 'Star Wars', group: 'hollywood', universe: 'star-wars' },
  { slug: 'james-bond-movies-in-order', name: 'James Bond', group: 'hollywood', universe: 'james-bond' },
  { slug: 'spider-man-movies-in-order', name: 'Spider-Man', group: 'hollywood', collections: [556, 125574, 531241] },
  { slug: 'john-wick-all-parts', name: 'John Wick', group: 'hollywood', collections: [404609] },
  { slug: 'jurassic-park-movies-in-order', name: 'Jurassic Park', group: 'hollywood', universe: 'jurassic-park' },
  { slug: 'transformers-movies-in-order', name: 'Transformers', group: 'hollywood', universe: 'transformers' },
  { slug: 'pirates-of-the-caribbean-all-parts', name: 'Pirates of the Caribbean', group: 'hollywood', collections: [295] },
  { slug: 'twilight-movies-in-order', name: 'Twilight', group: 'hollywood', collections: [33514] },
  { slug: 'hunger-games-movies-in-order', name: 'The Hunger Games', group: 'hollywood', collections: [131635] },
  // Cartoons & animation
  { slug: 'shinchan-movies', name: 'Shinchan', h1: 'Shinchan Movies List', group: 'kids', collections: [117354], tv: [30623] },
  { slug: 'doraemon-movies', name: 'Doraemon', h1: 'Doraemon Movies List', group: 'kids', collections: [148065, 728776], tv: [57911, 65733] },
  { slug: 'chhota-bheem-movies', name: 'Chhota Bheem', h1: 'Chhota Bheem Movies List', group: 'kids', collections: [1573972], tv: [32035] },
  { slug: 'ben-10-movies', name: 'Ben 10', h1: 'Ben 10 Movies & Series in Order', group: 'kids', collections: [1596417, 781195], tv: [4686, 6040, 31109, 46922, 68295] },
  { slug: 'motu-patlu-movies', name: 'Motu Patlu', h1: 'Motu Patlu Movies List', group: 'kids', collections: [1632008], tv: [70058] },
  { slug: 'kung-fu-panda-all-parts', name: 'Kung Fu Panda', group: 'kids', collections: [77816] },
  { slug: 'toy-story-all-parts', name: 'Toy Story', group: 'kids', collections: [10194] },
  { slug: 'despicable-me-minions-in-order', name: 'Despicable Me & Minions', group: 'kids', collections: [86066, 544669] },
  { slug: 'shrek-all-parts', name: 'Shrek', group: 'kids', collections: [2150] },
  { slug: 'ice-age-all-parts', name: 'Ice Age', group: 'kids', collections: [8354] },
  { slug: 'frozen-movies', name: 'Frozen', group: 'kids', collections: [386382] },
  // Anime
  { slug: 'naruto-movies-in-order', name: 'Naruto', h1: 'Naruto Movies & Series in Order', group: 'anime', collections: [23616], tv: [46260, 31910, 70881] },
  { slug: 'pokemon-movies-in-order', name: 'Pokémon', h1: 'Pokémon Movies in Order', group: 'anime', collections: [34055], tv: [60572] },
  { slug: 'dragon-ball-movies-in-order', name: 'Dragon Ball', h1: 'Dragon Ball Movies in Order', group: 'anime', collections: [386410, 425164, 620873] }
];
const FRANCHISE_BY_SLUG = Object.fromEntries(FRANCHISES.map((f) => [f.slug, f]));
const FRANCHISE_GROUPS = { indian: 'Bollywood & South Indian', hollywood: 'Hollywood', kids: 'Cartoons & animation', anime: 'Anime' };
const FRANCHISE_INDEX_PATH = '/collection';

function franchisePath(f) { return FRANCHISE_INDEX_PATH + '/' + f.slug; }

/**
 * Fetches a franchise's parts. tmdb is the runtime's cached fetcher; catalog is
 * the parsed collections-catalog.json (or null). Never throws: a failed
 * collection just contributes nothing, and the page still renders.
 */
async function loadFranchise(f, tmdb, catalog) {
  const movies = [];
  const tv = [];
  if (f.universe) {
    const u = catalog && catalog.universes && catalog.universes[f.universe];
    (u && u.movies || []).forEach((m) => movies.push(Object.assign({ media_type: 'movie' }, m)));
    (u && u.tv || []).forEach((t) => tv.push(Object.assign({ media_type: 'tv' }, t)));
  }
  const parts = await Promise.all((f.collections || []).map((id) =>
    tmdb('/collection/' + id, { language: 'en-US' }).then((d) => (d && d.parts) || [], () => [])));
  parts.forEach((list) => list.forEach((p) => movies.push(Object.assign({ media_type: 'movie' }, p))));
  const shows = await Promise.all((f.tv || []).map((id) =>
    tmdb('/tv/' + id, { language: 'en-US' }).then((d) => d, () => null)));
  shows.forEach((s) => { if (s && s.id) tv.push(Object.assign({ media_type: 'tv' }, s)); });

  const seen = new Set();
  const clean = (list) => list.filter((m) => {
    if (!m || !m.id || !titleOf(m)) return false;
    const k = (m.media_type || 'movie') + ':' + m.id;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const byDate = (a, b) => String(a.release_date || a.first_air_date || '9999').localeCompare(String(b.release_date || b.first_air_date || '9999'));
  return { movies: clean(movies).sort(byDate), tv: clean(tv).sort(byDate) };
}

function franchiseTitle(f, n) {
  const base = f.h1 || (f.name + ' Movies in Order');
  const count = n > 1 ? ': All ' + n + (/series|list/i.test(base) ? ' Movies' : ' Parts') : '';
  const full = base + count + ' | ' + SITE_NAME;
  return full.length <= 75 ? full : base + ' | ' + SITE_NAME;
}

function istTodayIso() {
  return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

function longDate(iso) {
  if (!isCalendarDate(iso)) return '';
  const d = new Date(iso + 'T00:00:00Z');
  return d.getUTCDate() + ' ' + d.toLocaleString('en-GB', { month: 'long', timeZone: 'UTC' }) + ' ' + d.getUTCFullYear();
}

function firstSentence(text, max) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  const m = /^(.{40,}?[.!?])\s/.exec(t + ' ');
  return truncate(m ? m[1] : t, max || 170);
}

function renderFranchisePage(f, data) {
  const today = istTodayIso();
  const movies = data.movies || [];
  const tv = data.tv || [];
  const released = movies.filter((m) => m.release_date && m.release_date <= today);
  const upcoming = movies.filter((m) => !m.release_date || m.release_date > today);
  const n = movies.length;
  const short = f.short || f.name;
  const h1 = f.h1 || (f.name + ' Movies in Order');
  const years = released.map((m) => yearOf(m)).filter(Boolean);
  const first = released[0];
  const latest = released[released.length - 1];
  const next = upcoming.find((m) => m.release_date);
  const best = released.filter((m) => (m.vote_count || 0) >= 20 || m.vote_average)
    .slice().sort((a, b) => (b.vote_average || 0) - (a.vote_average || 0))[0];

  const span = years.length ? (years[0] === years[years.length - 1] ? years[0] : years[0] + ' to ' + years[years.length - 1]) : '';
  const lede = n
    ? 'Every ' + short + ' movie in release order: ' + n + ' film' + (n === 1 ? '' : 's')
      + (span ? ' from ' + span : '')
      + (tv.length ? ', plus ' + tv.length + ' TV series' : '')
      + '. Each title links to its page, where you can watch it in HD.'
    : 'The ' + short + ' films and series in release order.';
  const description = truncate(
    (n ? 'All ' + n + ' ' + short + ' movies in order' : short + ' movies in order')
    + (span ? ' (' + span + ')' : '')
    + (tv.length ? ' plus ' + tv.length + ' TV series' : '')
    + (latest ? '. Latest: ' + titleOf(latest) + '.' : '.')
    + (next ? ' Next: ' + titleOf(next) + '.' : '')
    + ' Watch online in HD on ' + SITE_NAME + '.', 158);

  const items = movies.map((m, i) => {
    const href = detailPath('movie', m);
    const year = yearOf(m);
    const rating = ratingOf(m);
    const isNext = !m.release_date || m.release_date > today;
    const when = isNext ? (m.release_date ? 'Releasing ' + longDate(m.release_date) : 'Release date not announced') : longDate(m.release_date);
    return '<li class="fr-item">'
      + '<span class="fr-n" aria-hidden="true">' + (i + 1) + '</span>'
      + '<a class="fr-p" href="' + esc(href) + '" tabindex="-1" aria-hidden="true">'
      + (m.poster_path ? '<img src="' + esc(IMG_POSTER + m.poster_path) + '" alt="" width="342" height="513" loading="lazy" decoding="async">' : '')
      + '</a><div class="fr-b">'
      + '<h3><a href="' + esc(href) + '">' + esc(titleOf(m)) + (year ? ' (' + esc(year) + ')' : '') + '</a></h3>'
      + '<p class="fr-m">' + (rating ? '<span class="r">\u2605 ' + esc(rating) + '</span>' : '')
      + (when ? '<span' + (isNext ? ' class="up"' : '') + '>' + esc(when) + '</span>' : '') + '</p>'
      + (m.overview ? '<p class="fr-o">' + esc(firstSentence(m.overview)) + '</p>' : '')
      + '</div></li>';
  }).join('');

  const facts = [];
  if (n) facts.push(['Movies', String(n) + (upcoming.length ? ' (' + upcoming.length + ' upcoming)' : '')]);
  if (tv.length) facts.push(['TV series', String(tv.length)]);
  if (first) facts.push(['First', titleOf(first) + ' (' + yearOf(first) + ')']);
  if (latest) facts.push(['Latest', titleOf(latest) + ' (' + yearOf(latest) + ')']);
  if (next) facts.push(['Next', titleOf(next) + ' \u2014 ' + longDate(next.release_date)]);
  if (best && ratingOf(best)) facts.push(['Highest rated', titleOf(best) + ' (\u2605 ' + ratingOf(best) + ')']);

  const faq = [];
  if (n) {
    faq.push(['How many ' + short + ' movies are there?',
      'There ' + (released.length === 1 ? 'is ' : 'are ') + released.length + ' released ' + short + ' movie' + (released.length === 1 ? '' : 's')
      + (upcoming.length ? ', with ' + upcoming.length + ' more announced' : '') + (tv.length ? ', and ' + tv.length + ' TV series' : '') + '.']);
    faq.push(['What is the correct order to watch ' + short + '?',
      'In release order: ' + movies.map((m) => titleOf(m) + (yearOf(m) ? ' (' + yearOf(m) + ')' : '')).join(', ') + '.']);
  }
  if (latest) faq.push(['Which is the latest ' + short + ' movie?', titleOf(latest) + ', released on ' + longDate(latest.release_date) + '.']);
  faq.push(['Is a new ' + short + ' movie coming?', next
    ? 'Yes. ' + titleOf(next) + ' is scheduled for ' + longDate(next.release_date) + '.'
    : upcoming.length ? 'Yes. ' + titleOf(upcoming[0]) + ' has been announced; the release date is not confirmed yet.'
      : 'No new part has a confirmed release date yet. This page updates as soon as one is listed.']);
  faq.push(['Where can I watch all ' + short + ' movies online?', 'Every title above links to its page on ' + SITE_NAME + ', where you can stream it free in HD.']);

  const related = FRANCHISES.filter((x) => x.group === f.group && x.slug !== f.slug).slice(0, 14);
  const others = FRANCHISES.filter((x) => x.group !== f.group).slice(0, 10);

  const body = `
<style>
.fr-list{list-style:none;padding:0;margin:14px 0;display:grid;gap:12px}
.fr-item{display:grid;grid-template-columns:28px 76px minmax(0,1fr);gap:12px;align-items:start;background:#101118;border:1px solid #ffffff1c;border-radius:14px;padding:12px}
.fr-item:focus-within,.fr-item:hover{border-color:#ecc57f70}
.fr-n{font:400 1.5rem Bebas,sans-serif;color:#ecc57f;text-align:center;padding-top:4px}
@media(max-width:480px){.fr-item{grid-template-columns:22px 60px minmax(0,1fr);gap:9px;padding:10px}}
.fr-p img{width:76px;height:auto;border-radius:8px;display:block}
.fr-b h3{margin:2px 0 4px;font-size:1rem}.fr-b h3 a{color:#fff;text-decoration:none}
.fr-m{margin:0;display:flex;gap:10px;flex-wrap:wrap;font-size:.85rem;color:#9a9ab0}.fr-m .r{color:#f5c518}.fr-m .up{color:#4ade80}
.fr-o{margin:6px 0 0;font-size:.88rem;color:#c4c4d4;line-height:1.45}
.fr-facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:8px;margin:12px 0;padding:0;list-style:none}
.fr-facts li{background:#12121c;border:1px solid #23233a;border-radius:10px;padding:8px 10px;font-size:.88rem}.fr-facts b{display:block;color:#9a9ab0;font-weight:600;font-size:.75rem;text-transform:uppercase;letter-spacing:.04em}
</style>
<div class="wrap">
  <section style="margin-top:26px">
    <h1>${esc(h1)}</h1>
    <p class="lede">${esc(lede)}</p>
    ${facts.length ? '<ul class="fr-facts">' + facts.map(([k, v]) => '<li><b>' + esc(k) + '</b>' + esc(v) + '</li>').join('') + '</ul>' : ''}
  </section>

  <section>
    <h2>${esc(n ? 'All ' + n + ' ' + short + ' movies in release order' : short + ' movies')}</h2>
    ${items ? '<ol class="fr-list">' + items + '</ol>' : '<div class="empty"><p>The list could not be loaded right now. Please try again in a moment.</p></div>'}
  </section>

  ${tv.length ? `<section>
    <h2>${esc(short)} TV series</h2>
    <ul class="grid">${tv.map((t) => renderCard(t, 'tv')).filter(Boolean).join('')}</ul>
  </section>` : ''}

  <section class="faq">
    <h2>${esc(short)}: frequently asked questions</h2>
    ${faq.map(([q, a]) => '<details><summary>' + esc(q) + '</summary><p>' + esc(a) + '</p></details>').join('')}
  </section>

  <section>
    <h2>More ${esc(FRANCHISE_GROUPS[f.group] || '')} franchises in order</h2>
    <ul class="pill-links">${related.map((x) => '<li><a href="' + esc(franchisePath(x)) + '">' + esc(x.h1 || x.name + ' movies in order') + '</a></li>').join('')}</ul>
  </section>
  <section>
    <h2>Other franchises</h2>
    <ul class="pill-links">${others.map((x) => '<li><a href="' + esc(franchisePath(x)) + '">' + esc(x.h1 || x.name + ' movies in order') + '</a></li>').join('')}
      <li><a href="${FRANCHISE_INDEX_PATH}">All franchises</a></li></ul>
  </section>
</div>`;

  const canonicalPath = franchisePath(f);
  const itemList = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: h1,
    itemListOrder: 'https://schema.org/ItemListOrderAscending',
    numberOfItems: n,
    itemListElement: movies.map((m, i) => ({ '@type': 'ListItem', position: i + 1, url: SITE_URL + detailPath('movie', m), name: titleOf(m) }))
  };
  const faqSchema = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: faq.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } }))
  };
  const heroImage = (latest || movies[0] || {}).backdrop_path;

  return renderShell({
    title: franchiseTitle(f, n),
    description,
    canonicalPath,
    ogImage: heroImage ? IMG_OG + heroImage : OG_IMAGE,
    schemas: [itemList, faqSchema],
    breadcrumbs: [
      { name: 'Home', path: '/' },
      { name: 'Franchises', path: FRANCHISE_INDEX_PATH },
      { name: h1 }
    ],
    body
  });
}

/**
 * A title that belongs to a franchise links to its "all parts in order" hub:
 * Golmaal 3's page points at /collection/golmaal-all-parts. TMDB puts the
 * collection on the movie record; series are matched by their tv id.
 */
function franchiseLinkFor(item, kind, title) {
  const cid = item && item.belongs_to_collection && item.belongs_to_collection.id;
  const f = FRANCHISES.find((x) => kind === 'tv'
    ? (x.tv || []).indexOf(item.id) !== -1
    : cid && (x.collections || []).indexOf(cid) !== -1);
  if (!f) return '';
  return '<section><h2>Part of ' + esc(f.short || f.name) + '</h2>'
    + '<p class="lede">' + esc(title) + ' is part of the ' + esc(f.short || f.name) + ' series. '
    + '<a href="' + esc(franchisePath(f)) + '">See ' + esc(f.h1 || 'all ' + f.name + ' movies in order') + '</a>, with every part, its year and rating.</p></section>';
}

/*  The homepage carries the 16 highest-demand hubs (India search volume, Oct
    2026), not all of them: index.html is inside the first-paint byte budget,
    and /collection is one hop away for the rest. */
const HOME_FRANCHISES = ['marvel-movies-in-order', 'shinchan-movies', 'harry-potter-all-parts', 'fast-and-furious-all-parts',
  'chhota-bheem-movies', 'doraemon-movies', 'ben-10-movies', 'motu-patlu-movies', 'mission-impossible-all-parts',
  'conjuring-movies-in-order', 'dhamaal-all-parts', 'golmaal-all-parts', 'housefull-all-parts', 'hera-pheri-all-parts',
  'baahubali-all-parts', 'kgf-all-parts'];

/** The homepage link block's franchise section. */
function homeFranchiseSection() {
  return '<section class="mz-ssr-sec" aria-labelledby="mz-ssr-fr-h">'
    + '<h2 id="mz-ssr-fr-h">Movie franchises in order</h2>'
    + '<ul class="mz-ssr-cats">'
    + HOME_FRANCHISES.map((slug) => FRANCHISE_BY_SLUG[slug]).filter(Boolean).map((f) => '<li><a href="' + esc(franchisePath(f)) + '">' + esc(f.h1 || f.name + ' movies in order') + '</a></li>').join('')
    + '<li><a href="' + FRANCHISE_INDEX_PATH + '">All franchises</a></li></ul></section>';
}

function renderFranchiseIndex() {
  const groups = Object.keys(FRANCHISE_GROUPS).map((g) => {
    const list = FRANCHISES.filter((f) => f.group === g);
    return '<section><h2>' + esc(FRANCHISE_GROUPS[g]) + '</h2><ul class="pill-links">'
      + list.map((f) => '<li><a href="' + esc(franchisePath(f)) + '">' + esc(f.h1 || f.name + ' movies in order') + '</a></li>').join('')
      + '</ul></section>';
  }).join('');
  const body = `
<div class="wrap">
  <section style="margin-top:26px">
    <h1>Movie Franchises &amp; Series in Order</h1>
    <p class="lede">Every part of ${FRANCHISES.length} film franchises and cartoon series in release order: Golmaal, Housefull, Marvel, Harry Potter, Shinchan, Doraemon, Chhota Bheem, Ben 10 and more. Open one to see each film with its year, rating and where to watch it.</p>
  </section>
  ${groups}
</div>`;
  return renderShell({
    title: 'Movie Franchises in Order: All Parts Lists | ' + SITE_NAME,
    description: truncate('All parts in order for ' + FRANCHISES.length + ' franchises: Golmaal, Housefull, Marvel, Harry Potter, Shinchan, Doraemon, Chhota Bheem, Ben 10 and more, with years and ratings.', 158),
    canonicalPath: FRANCHISE_INDEX_PATH,
    ogImage: OG_IMAGE,
    schemas: [{
      '@context': 'https://schema.org',
      '@type': 'CollectionPage',
      name: 'Movie franchises in order',
      url: SITE_URL + FRANCHISE_INDEX_PATH,
      isPartOf: { '@type': 'WebSite', name: SITE_NAME, url: SITE_URL + '/' }
    }],
    breadcrumbs: [{ name: 'Home', path: '/' }, { name: 'Franchises' }],
    body
  });
}

module.exports = {
  registerSeoRoutes,
  // Franchise hubs, shared with worker.js.
  FRANCHISES,
  FRANCHISE_BY_SLUG,
  FRANCHISE_INDEX_PATH,
  franchisePath,
  loadFranchise,
  renderFranchisePage,
  renderFranchiseIndex,
  homeFranchiseSection,
  // Shared with worker.js so both runtimes fetch the same "new this month" rail.
  ottLatestParams,
  registerHomeSsr,
  renderBrowseIndexPage,
  renderWatchPage,
  // Exposed for ad-gate-check.js: the container id invoke.js looks up, so the
  // test asserts against the real value instead of a copy of it.
  AD_NATIVE_CONTAINER,
  adSlot,
  WATCH_SOURCES,
  renderBrowseLetterPage,
  renderHomeLinkBlock,
  injectHomeLinks,
  // Shared with scripts/inject-home-links.js so the build-time and request-time
  // copies of the homepage link block cannot disagree about what belongs in it.
  pickHomeLinks,
  homeLinkSeriesQuery,
  optimizeHomeHead,
  injectHeroSlide,
  readSitemapCache,
  releaseLastmod,
  browseLetterOf,
  buildBrowseSitemap,
  pageHref,
  watchProvidersIN,
  buildFaq,
  BROWSE_LETTERS,
  BROWSE_PER_PAGE,
  SITEMAP_CHUNK_SIZE,
  SITEMAP_FALLBACK_DATE,
  SITEMAP_MIN_LASTMOD,
  isCalendarDate,
  // exported for tests
  esc,
  escXml,
  jsonLdScript,
  slugify,
  parseIdSlug,
  truncate,
  isoDuration,
  detailPath,
  categoryPath,
  resolveKind,
  buildDetailDescription,
  buildDetailTitle,
  buildAboutParagraph,
  renderDetailPage,
  renderCategoryPage,
  renderEditorial,
  renderFaqBlock,
  faqSchemaFor,
  renderShell,
  buildSitemapIndex,
  buildStaticSitemap,
  buildMediaSitemap,
  collectSitemapItems,
  CATEGORIES,
  MOVIE_CATEGORY_SLUGS,
  SERIES_CATEGORY_SLUGS,
  SITE_URL
};
