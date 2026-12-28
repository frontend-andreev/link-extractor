// @ts-check
/**
 * The visit counter of the home page and the guides, in every language (Daniil, 2026-11-30;
 * EDGE_CASES "Счётчик посещений сайта"). Another one than count.js of /welcome/, /uninstall/ and
 * /feedback/: it keeps no ID. Nothing is stored in the browser — no localStorage,
 * sessionStorage, cookies or le_id — and the one thing read is the team's mark ('le-team',
 * teamMark: written only by a `?team=1` link of the owner, 2026-12-08). distinct_id is a random
 * UUID in memory, a new one on every page load, so two pages of one person cannot be joined.
 *
 * One fetch with keepalive per event to PostHog's capture endpoint; its answer is not awaited and
 * errors are swallowed, so nothing on the page waits for it or depends on it. Silent unless all
 * of these hold:
 * - the page is on the published site (COUNTED_ORIGIN): a local copy or a file counts nothing;
 * - its address is a home page, a list of guides or a guide (PAGE);
 * - body[data-posthog-key] and body[data-posthog-host] are set;
 * - navigator.webdriver is not true (the bug of 2026-11-02: tests sent false events);
 * - neither Do Not Track nor Global Privacy Control is on.
 *
 * Properties of every event, and no others:
 *   page_path      "/de/guides/export-links-to-csv/": no query, no hash
 *   page_type      "home", "guides" (the list of guides) or the guide's slug
 *   page_language  the page's own language ("pt-BR")
 *   referrer_host  a host name only; "internal" — from another page of the site, "direct" — none,
 *                  "return" — the page was reloaded or come back to: its source is counted already
 *   utm_source, utm_medium, utm_campaign   from the address, if plain (UTM_VALUE) and not a "return";
 *                  else left out
 *   team           true, only while the team's mark is set (teamMark); else left out
 * Events and what each adds:
 *   site_pageview     nothing; once per load, when the page is first seen: not while prerendered
 *                     or in a background tab, not again after back/forward (bfcache)
 *   site_store_click  place: the link's data-place as it is, if plain (PLACE) — "hero" and
 *                     "bottom" on a home page, "guides_top" on a list of guides, "guide_top" and "guide_text_N" on a guide
 *                     (scripts/site-languages.ts, scripts/site-guide.ts) — or, without one,
 *                     "link_N": the N-th store link of the page, from 1
 *   site_link_click   target_path: a click on a link to such a page (PAGE; language links too)
 *   site_scroll       depth: 25, 50, 75 or 100, the deepest part of the page seen; once, when the
 *                     page is first left
 * A robot that runs JavaScript (robotName) sends none of these, but one event per load:
 *   site_bot_pageview   page_path, page_type, page_language and bot: a name from ROBOTS,
 *                       "headless" or "other". The user agent itself is never sent.
 * There is no event for opening a question: the FAQ is plain text, always open (no <details>).
 *
 * The tags, the CSP and data-place are put into the pages by scripts/site-languages.ts
 * (data-place of a guide's text links: scripts/site-guide.ts).
 */
(function () {
  'use strict';

  /** The one address whose visits count. */
  const COUNTED_ORIGIN = 'https://link-extractor.com';
  const STORE_HOST = 'chromewebstore.google.com';
  /** A home page, a list of guides or a guide, in any language: "guides", then the guide's slug. */
  const PAGE = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:(guides)\/(?:([a-z0-9-]+)\/)?)?$/;
  const UTM = ['utm_source', 'utm_medium', 'utm_campaign'];
  const UTM_VALUE = /^[A-Za-z0-9._-]{1,60}$/;
  const PLACE = /^[a-z0-9_]{1,30}$/;
  const DEPTHS = [100, 75, 50, 25];
  /** The names `bot` may have and what stands for each in a user agent; the first match wins. */
  const ROBOTS = Object.entries({
    Googlebot: /\bgooglebot/i,
    Bingbot: /\bbingbot/i,
    Applebot: /\bapplebot/i,
    GPTBot: /\bgptbot/i,
    'OAI-SearchBot': /\boai-searchbot/i,
    'ChatGPT-User': /\bchatgpt-user/i,
    ClaudeBot: /\bclaudebot/i,
    'Claude-User': /\bclaude-user/i,
    'Claude-SearchBot': /\bclaude-searchbot/i,
    PerplexityBot: /\bperplexitybot/i,
    'Perplexity-User': /\bperplexity-user/i,
    Bytespider: /\bbytespider/i,
    // YandexBot, YandexMobileBot, YandexRenderResourcesBot; not YandexSearch, an app for people.
    YandexBot: /\byandex[a-z]*bot/i,
    // Not "DuckDuckGo/" or "Ddg/", a browser for people.
    DuckDuckBot: /\bduckduckbot/i,
    AhrefsBot: /\bahrefs(?:bot|siteaudit)/i,
    SemrushBot: /\b(?:semrushbot|siteauditbot)/i,
    headless: /\bheadless|\bphantomjs\b|\bpuppeteer\b|\bplaywright\b/i,
    // "bot" ends a word ("AdsBot-Google", "archive.org_bot", "TelegramBot/1.0", ".../bot.html").
    other:
      /(?:bot|spider|crawler)s?(?![a-z])|\b(?:slurp|google-inspectiontool|googleother|mediapartners-google|chrome-lighthouse|ptst|bingpreview|facebookexternalhit|meta-external(?:agent|fetcher)|mistralai-user|screaming frog|gtmetrix|pingdom)/i,
  });
  /** Phones whose name ends in "bot"; their browser is for people. */
  const PHONES = /cubot/gi;

  // team mark: begin
  /**
   * The team's own visits (owner's decision 2026-12-08, EDGE_CASES U34): `?team=1` on a page
   * of the site marks this browser, `?team=0` takes the mark away, and the parameter leaves
   * the address before anything is counted. While the mark is there, every event says
   * `team: true`, so the owner's own installs, removals and checks can be left out of the
   * counts. Without `?team=1` nothing is written; the mark is only read. Since 1.2.0 the
   * parameter is also told to the extension (tellExtension), so its usage events carry the
   * mark too. The same block is in count.js and visit.js
   * (tests/unit/site-usage-team.test.ts keeps them equal): a page loads one or the other.
   * @returns {boolean}
   */
  function teamMark() {
    const key = 'le-team';
    const query = new URLSearchParams(location.search);
    const asked = query.get('team');
    if (asked !== null) {
      if (asked === '1' || asked === '0') tellExtension(asked === '1', query.get('id'));
      try {
        if (asked === '1') localStorage.setItem(key, '1');
        else if (asked === '0') localStorage.removeItem(key);
      } catch {
        // storage closed: no mark, the page works as before
      }
      query.delete('team');
      const rest = query.toString();
      try {
        const path = location.pathname + (rest ? '?' + rest : '') + location.hash;
        history.replaceState(history.state, '', path);
      } catch {
        // a page opened from a file may refuse; the mark holds anyway
      }
    }
    try {
      return localStorage.getItem(key) === '1';
    } catch {
      return false;
    }
  }
  /**
   * `{type: 'teamMark', team}` to the extension (docs/analytics-events.md). chrome.runtime is
   * on this page only when an installed extension lists the site in externally_connectable;
   * without one, or if the extension is not there, nothing happens and nothing is logged.
   * Sent to the store's ID and to the link's `id` (a developer-mode install has its own).
   * @param {boolean} team
   * @param {string | null} fromLink
   */
  function tellExtension(team, fromLink) {
    try {
      const chromeObject = /** @type {{ chrome?: { runtime?: Record<string, unknown> } }} */ (
        /** @type {unknown} */ (window)
      ).chrome;
      const runtime = chromeObject && chromeObject.runtime;
      const sendMessage = runtime && runtime.sendMessage;
      if (!runtime || typeof sendMessage !== 'function') return;
      const ids = ['jhkaajdkjhnfgllboflfppkhaaclfagg'];
      if (fromLink !== null && /^[a-p]{32}$/.test(fromLink) && !ids.includes(fromLink)) {
        ids.push(fromLink);
      }
      for (const id of ids) {
        // Reading lastError keeps Chrome from logging "Unchecked runtime.lastError".
        sendMessage.call(runtime, id, { type: 'teamMark', team }, () => void runtime.lastError);
      }
    } catch {
      // an old Chrome or a refused ID: the mark on the site holds anyway
    }
  }
  // team mark: end

  /** Read once, before anything is counted; `?team=` leaves the address here. */
  const team = teamMark();

  /** Counting is never a reason for the page to fail. @param {() => void} count */
  function quietly(count) {
    try {
      count();
    } catch {
      // the page works as before
    }
  }

  /** "/index.html" is the same page as "/". @param {string} path */
  const plainPath = (path) => path.replace(/index\.html$/, '');

  /** Asked not to be counted: Global Privacy Control (not in the DOM typings yet) or DNT. */
  function optedOut() {
    const gpc = /** @type {{ globalPrivacyControl?: boolean }} */ (navigator).globalPrivacyControl;
    return gpc === true || navigator.doNotTrack === '1' || navigator.doNotTrack === 'yes';
  }

  /** Where to send, or null when the page must stay silent (see the header). */
  function counter() {
    if (location.origin !== COUNTED_ORIGIN) return null;
    if (navigator.webdriver === true) return null;
    if (optedOut()) return null;
    const key = document.body.dataset.posthogKey || '';
    const host = document.body.dataset.posthogHost || '';
    return key && host ? { key, host } : null;
  }

  /** The robot's name, or null for a browser of people. @param {string} userAgent */
  function robotName(userAgent) {
    const plain = userAgent.replace(PHONES, '');
    return ROBOTS.find(([, pattern]) => pattern.test(plain))?.[0] ?? null;
  }

  /**
   * Reloaded, or come back to (back, forward, a restored tab): document.referrer and utm_* are
   * those of the first time. From the timeline and not from the Navigation API: every browser
   * has it.
   */
  function returned() {
    const [entry] = performance.getEntriesByType('navigation');
    const type = /** @type {PerformanceNavigationTiming | undefined} */ (entry)?.type;
    return type === 'reload' || type === 'back_forward';
  }

  function referrerHost() {
    if (returned()) return 'return';
    if (document.referrer) {
      const host = new URL(document.referrer).hostname;
      return host === location.hostname ? 'internal' : host;
    }
    // Our pages send no referrer (meta no-referrer), not even to each other. The tab's previous
    // page is `from` only if it is of the same site, and its address is hidden (url is null).
    // Without the Navigation API a link of the site is "direct".
    return window.navigation?.activation?.from ? 'internal' : 'direct';
  }

  /** What a visit adds to the properties of the page: where it came from. */
  function sourceProperties() {
    /** @type {Record<string, string>} */
    const properties = { referrer_host: referrerHost() };
    if (properties.referrer_host === 'return') return properties;
    const query = new URLSearchParams(location.search);
    for (const name of UTM) {
      const value = query.get(name);
      if (value !== null && UTM_VALUE.test(value)) properties[name] = value;
    }
    return properties;
  }

  /**
   * @param {string} type  page_type: "home", "guides" or the guide's slug
   * @param {string | null} robot
   */
  function start(type, robot) {
    const page = {
      page_path: plainPath(location.pathname),
      page_type: type,
      // Taken once, at the start: a translator built into the browser changes it later.
      page_language: document.documentElement.lang,
      ...(robot ? { bot: robot } : sourceProperties()),
    };
    const id = crypto.randomUUID();

    /** @param {string} event @param {Record<string, unknown>} [own] */
    function send(event, own) {
      const target = counter();
      if (!target) return;
      const body = JSON.stringify({
        api_key: target.key,
        event,
        distinct_id: id,
        properties: {
          ...page,
          ...own,
          ...(team ? { team: true } : {}),
          $process_person_profile: false,
        },
      });
      // eslint-disable-next-line no-restricted-globals -- the visit counter, its one request
      fetch(target.host + '/i/v0/e/', {
        method: 'POST',
        keepalive: true,
        credentials: 'omit',
        headers: { 'Content-Type': 'application/json' },
        body,
      }).catch(() => undefined);
    }

    if (robot) {
      send('site_bot_pageview');
      return;
    }

    /** @param {HTMLAnchorElement} link */
    function placeOf(link) {
      const place = link.dataset.place || '';
      if (PLACE.test(place)) return place;
      const stores = [...document.links].filter((other) => other.hostname === STORE_HOST);
      return `link_${stores.indexOf(link) + 1}`;
    }

    /** `click` is the left button and the keyboard, `auxclick` the middle one. @param {MouseEvent} event */
    function onClick(event) {
      // The second click of a double click is the same click; the right button opens a menu, the
      // side buttons (3, 4) are "back" and "forward".
      if (event.detail > 1 || event.button > 1) return;
      const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if (!(link instanceof HTMLAnchorElement)) return;
      if (link.hostname === STORE_HOST) send('site_store_click', { place: placeOf(link) });
      else if (link.origin === location.origin && PAGE.test(plainPath(link.pathname))) {
        send('site_link_click', { target_path: plainPath(link.pathname) });
      }
    }

    let deepest = 0;
    function look() {
      const { scrollTop, clientHeight, scrollHeight } = document.documentElement;
      // A pixel of slack: scrollTop is fractional on a zoomed page and never reaches the end.
      const seen = ((scrollTop + clientHeight + 1) / scrollHeight) * 100;
      deepest = Math.max(deepest, DEPTHS.find((depth) => seen >= depth) ?? 0);
    }

    let left = false;
    function leave() {
      if (left) return;
      left = true;
      if (deepest > 0) send('site_scroll', { depth: deepest });
    }

    for (const type of /** @type {const} */ (['click', 'auxclick'])) {
      document.addEventListener(type, (event) => quietly(() => onClick(event)), { capture: true });
    }
    addEventListener('scroll', () => quietly(look), { passive: true });
    addEventListener('pagehide', () => quietly(leave));
    look();
    send('site_pageview');
  }

  /** Nobody sees the page yet: prerendered by the browser, or opened in a background tab. */
  function unseen() {
    const { prerendering } = /** @type {{ prerendering?: boolean }} */ (
      /** @type {unknown} */ (document)
    );
    return prerendering === true || document.visibilityState === 'hidden';
  }

  let started = false;
  function startWhenSeen() {
    if (started) return;
    const robot = robotName(navigator.userAgent);
    // A robot's page need not be shown to be read.
    if (!robot && unseen()) return;
    started = true;
    document.removeEventListener('prerenderingchange', begin);
    document.removeEventListener('visibilitychange', begin);
    const match = PAGE.exec(plainPath(location.pathname));
    if (match && counter()) start(match[2] ?? match[1] ?? 'home', robot);
  }
  const begin = () => quietly(startWhenSeen);

  document.addEventListener('prerenderingchange', begin);
  document.addEventListener('visibilitychange', begin);
  begin();
})();
