// @ts-check
/**
 * Shared by the site's answer pages, /uninstall/ and /feedback/ (docs/ARCHITECTURE.md §18,
 * EDGE_CASES U3–U6): the PostHog counter and the "one click" answer card.
 *
 * The counter: one anonymous event per call, a fetch with keepalive to PostHog's capture
 * endpoint, like the install counter of the welcome page. distinct_id is a random UUID kept in
 * this site's localStorage ('le_id'), so the pages of one person in one profile share it.
 * Since 1.2.0 the extension opens /welcome/ and /uninstall/ with its own anonymous ID
 * (`aid=<uuid>`, docs/analytics-events.md); a valid one is the distinct_id of that page's
 * events, so the install, the extension's usage events and the removal are one chain in
 * PostHog. It is taken from the current address only and never saved: with the statistics
 * off the extension sends no aid, and a saved one would join the removal to it anyway. Silent — no request, nothing stored — unless
 * all of these hold:
 * - the page is on the published site (COUNTED_ORIGIN): a local copy, a dev server or a file
 *   opened by hand counts nothing;
 * - body[data-posthog-key] and body[data-posthog-host] are set;
 * - navigator.webdriver is not true: Playwright and any other automated Chrome never count
 *   (the bug of 2026-11-02: tests sent 20 false events). Page tests of the counter set it to
 *   false on purpose.
 * Errors are swallowed: whatever goes wrong, the page works as before.
 * With the team's mark (teamMark, `?team=1`), every event also says `team: true`.
 *
 * The answer card (setupAnswers): body[data-step] is "ask" (reason buttons), "got" (the reason
 * is in, an optional comment) or "sent" (thanks). A click on a reason is the answer: it is
 * sent at once. "Change" goes back to the buttons; a new click sends a new answer with the
 * same answer_id (random per page load), and the last one per answer_id is the one that
 * counts. Without JS the page stays on "ask": the question is there, nothing breaks.
 * A double click is one click: the card keeps its height on every step (answers.css), and
 * the second click of a double click on a button or a link does nothing.
 *
 * A plain script, not a module: modules do not load from file://. It defines one global,
 * window.LinkExtractorSite, read by the page's own script that loads after it. Nothing from
 * the link is ever written into the page as HTML; texts go in with textContent.
 */

/**
 * @typedef {{
 *   send: (event: string, properties: Record<string, unknown>) => boolean,
 *   sendOnce: (mark: string, event: string, properties: Record<string, unknown>) => void,
 *   languageTag: (value: string | null) => string | null,
 *   pickLanguage: (hl: string | null, browserLanguage: string | undefined) => string,
 *   applyLanguage: (language: string, table: unknown) => void,
 *   setupAnswers: (options: AnswerOptions) => void,
 * }} LinkExtractorSite
 */
/**
 * @typedef {{
 *   reasonEvent: string,
 *   commentEvent: string,
 *   properties: Record<string, unknown>,
 * }} AnswerOptions
 */

(function () {
  'use strict';

  /** The one address whose visits count; every page that loads this file shares it. */
  const COUNTED_ORIGIN = 'https://link-extractor.com';
  const ID_KEY = 'le_id';
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const LANGUAGE_TAG = /^[a-z]{2,3}([-_][a-z0-9]{1,8})*$/i;
  /**
   * Languages with texts (the same list in ../welcome/welcome.js); others get English. A page
   * whose strings.js has only some of them (/feedback/: ru) stays English in the rest.
   */
  const LANGUAGES = [
    'en',
    'cs',
    'de',
    'es',
    'fr',
    'it',
    'ja',
    'nl',
    'pl',
    'pt',
    'ru',
    'tr',
    'uk',
    'vi',
    'zh',
  ];
  /**
   * What the texts are written in, where the code of the table does not say it: Brazilian
   * Portuguese, Simplified Chinese (html lang).
   * @type {Record<string, string>}
   */
  const HTML_LANGS = { pt: 'pt-BR', zh: 'zh-CN' };
  /** Traditional Chinese: our texts are in Simplified, so these tags get English. */
  const TRADITIONAL_CHINESE = /^zh\b(?=.*-(hant|tw|hk|mo)\b)(?!.*-hans\b)/;
  /** The comment field's limit (also its maxlength). */
  const MAX_TEXT = 2000;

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

  /** Read once, before the page's own script sends anything. */
  const team = teamMark();

  /**
   * The extension's anonymous ID from the link (`aid`), when it is a UUID; else null. The
   * extension leaves it out when its statistics are off, and then the site's own ID is used.
   */
  const fromExtension = (function () {
    const aid = new URLSearchParams(location.search).get('aid');
    return aid !== null && UUID.test(aid) ? aid : null;
  })();

  /**
   * The browser's random ID on this site (pseudonymous, not anonymous: docs/PRIVACY.md).
   * The extension's ID from this page's link wins, and is not saved (review RA-1): a page
   * opened without it (statistics off) must not be joined to the extension's events. Else
   * the saved le_id, missing or not a UUID — a new one, saved. Storage closed — a new one on
   * every call: the event still counts, only unlinked (U5).
   */
  function anonId() {
    if (fromExtension !== null) return fromExtension;
    try {
      const saved = localStorage.getItem(ID_KEY);
      if (saved !== null && UUID.test(saved)) return saved;
      const id = crypto.randomUUID();
      localStorage.setItem(ID_KEY, id);
      return id;
    } catch {
      return crypto.randomUUID();
    }
  }

  /** Where to send, or null when the page must stay silent (see the header). */
  function counter() {
    if (location.origin !== COUNTED_ORIGIN) return null;
    if (navigator.webdriver === true) return null;
    const key = document.body.dataset.posthogKey || '';
    const host = document.body.dataset.posthogHost || '';
    return key && host ? { key, host } : null;
  }

  /**
   * One event. True when it went out (its answer is not awaited), false when the page is
   * silent or the browser refused.
   * @param {string} event
   * @param {Record<string, unknown>} properties
   */
  function send(event, properties) {
    const target = counter();
    if (!target) return false;
    try {
      const body = JSON.stringify({
        api_key: target.key,
        event,
        distinct_id: anonId(),
        properties: {
          ...properties,
          ...(team ? { team: true } : {}),
          $process_person_profile: false,
          $host: location.host,
        },
      });
      // eslint-disable-next-line no-restricted-globals -- the site's counter, its one request
      fetch(target.host + '/i/v0/e/', {
        method: 'POST',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body,
      }).catch(() => undefined);
      return true;
    } catch {
      return false; // no fetch or no crypto.randomUUID (not a secure context)
    }
  }

  /**
   * One event per tab: `mark` in sessionStorage keeps a reload, or a tab restored after a
   * restart of Chrome, from counting twice (U4). Storage blocked — counted anyway.
   * @param {string} mark
   * @param {string} event
   * @param {Record<string, unknown>} properties
   */
  function sendOnce(mark, event, properties) {
    if (!counter()) return;
    try {
      if (sessionStorage.getItem(mark)) return;
      sessionStorage.setItem(mark, '1');
    } catch {
      // storage blocked: count anyway; a reload may then count twice, which is rare
    }
    send(event, properties);
  }

  /** @param {string | null} value a language tag from the link, or null when it is junk */
  function languageTag(value) {
    return value !== null && LANGUAGE_TAG.test(value) ? value : null;
  }

  /**
   * `hl` (the extension's UI language); without a usable one — the browser's language. The
   * texts go by the first part of the tag, whatever the region (es-419, pt-PT), except
   * Traditional Chinese; a language without texts — English. The same in ../welcome/welcome.js.
   * @param {string | null} hl
   * @param {string | undefined} browserLanguage
   */
  function pickLanguage(hl, browserLanguage) {
    const tag = (languageTag(hl) || browserLanguage || '').toLowerCase().replaceAll('_', '-');
    if (TRADITIONAL_CHINESE.test(tag)) return 'en';
    const primary = tag.split('-')[0] || '';
    return LANGUAGES.includes(primary) ? primary : 'en';
  }

  /**
   * English is the markup itself; another language replaces texts and placeholders from the
   * page's table. No table for it — the page stays English as a whole, not half-translated.
   * @param {string} language
   * @param {unknown} table `{ <language>: { <key>: <text> } }` from strings.js
   */
  function applyLanguage(language, table) {
    if (language !== 'en' && typeof table === 'object' && table !== null && language in table) {
      const strings = /** @type {Record<string, unknown>} */ (table)[language];
      if (typeof strings === 'object' && strings !== null) {
        const texts = /** @type {Record<string, unknown>} */ (strings);
        document.documentElement.lang = HTML_LANGS[language] || language;
        for (const element of document.querySelectorAll('[data-i18n]')) {
          const text = texts[element.getAttribute('data-i18n') || ''];
          if (typeof text === 'string') element.textContent = text;
        }
        for (const element of document.querySelectorAll('[data-i18n-placeholder]')) {
          const text = texts[element.getAttribute('data-i18n-placeholder') || ''];
          if (typeof text === 'string') element.setAttribute('placeholder', text);
        }
      }
    }
    const title = document.querySelector('h1');
    if (title && title.textContent) document.title = title.textContent;
  }

  /** @param {string} step */
  function showStep(step) {
    document.body.dataset.step = step;
  }

  /**
   * Wires the answer card (see the header). `properties` go with every answer, as is.
   * @param {AnswerOptions} options
   */
  function setupAnswers(options) {
    const field = document.querySelector('[data-comment]');
    const sendButton = document.querySelector('[data-send]');
    const chosen = document.querySelector('[data-chosen]');
    const gotTitle = document.querySelector('[data-got-title]');
    const got = gotTitle ? gotTitle.closest('.got') : null;
    const sent = document.querySelector('[data-sent]');
    if (!(field instanceof HTMLTextAreaElement) || !(sendButton instanceof HTMLButtonElement)) {
      return;
    }
    /** One per page load: every answer and the comment of this visit share it. */
    let answerId = '';
    try {
      answerId = crypto.randomUUID();
    } catch {
      // not a secure context: then nothing is sent either (send needs randomUUID too)
    }
    /** @type {string | null} */
    let reason = null;
    let done = false;

    const syncSend = () => {
      sendButton.disabled = done || field.value.trim() === '';
    };

    for (const button of document.querySelectorAll('button[data-reason]')) {
      button.addEventListener('click', () => {
        if (done) return;
        reason = button.getAttribute('data-reason');
        send(options.reasonEvent, { ...options.properties, reason, answer_id: answerId });
        const label = button.querySelector('[data-i18n]');
        if (chosen) chosen.textContent = label ? label.textContent : button.textContent;
        showStep('got');
        // "Something else" says nothing by itself: straight to the field. It is the last reason,
        // so the page is scrolled down to it and the focus alone would leave the answer above the
        // screen (U26): scroll to the field, then to the answer, which wins when both do not fit.
        // At once, no animation, so nothing to reduce for prefers-reduced-motion.
        if (reason === 'other') {
          field.focus({ preventScroll: true });
          field.scrollIntoView({ block: 'nearest' });
          if (got) got.scrollIntoView({ block: 'nearest' });
        } else if (gotTitle instanceof HTMLElement) gotTitle.focus();
      });
    }

    const change = document.querySelector('[data-change]');
    if (change) {
      change.addEventListener('click', () => {
        if (done) return;
        showStep('ask');
        const current = document.querySelector(`button[data-reason="${reason || ''}"]`);
        const target = current || document.querySelector('button[data-reason]');
        if (target instanceof HTMLElement) target.focus();
      });
    }

    // The second click of a double click (detail 2 and up) is never a second action: it would
    // land on whatever the first click put under the pointer — "Change", the "Send" of the
    // next step, the store link. The first click has already done what was meant; keyboard
    // presses (detail 0) and fields (a triple click selects a line) are not touched.
    document.addEventListener(
      'click',
      (event) => {
        if (event.detail < 2) return;
        const target = event.target;
        if (target instanceof Element && target.closest('button, a[href]')) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      },
      true,
    );

    field.addEventListener('input', syncSend);
    sendButton.addEventListener('click', () => {
      const text = field.value.trim().slice(0, MAX_TEXT);
      if (done || text === '') return;
      done = true;
      send(options.commentEvent, { ...options.properties, reason, text, answer_id: answerId });
      syncSend();
      showStep('sent');
      if (sent instanceof HTMLElement) sent.focus();
    });
    syncSend();
  }

  /** @type {LinkExtractorSite} */
  const api = {
    send,
    sendOnce,
    languageTag,
    pickLanguage,
    applyLanguage,
    setupAnswers,
  };
  /** @type {{ LinkExtractorSite?: LinkExtractorSite }} */ (
    /** @type {unknown} */ (window)
  ).LinkExtractorSite = api;
})();
