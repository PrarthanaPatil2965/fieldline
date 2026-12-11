(function () {
  'use strict';

  const SELECTOR = '#languageSelect';
  const STATUS = '#languageStatus';
  const CACHE_PREFIX = 'fieldline:i18n:';
  const SKIP = [
    '.icon-sprite', '.language-control', '.team-list', '.team-row', '.workspace-switcher',
    '.profile-avatar', '.profile-copy strong', '.alert-strip',
    '.location-confirm strong', '.location-confirm small',
    '#queueList', '#reportRows', '#attentionRows', '#insightRows', '#mapPins',
    '#activityList', '#traceList', '#outboxList', '#modalContent', '#mapCanvas',
    '.chart-area', '.chart-callout'
  ].join(',');
  const RTL = new Set(['ks-IN', 'sd-IN', 'ur-IN']);
  const originals = new WeakMap();
  const attributeOriginals = new WeakMap();
  const textRecords = new Set();
  const attributeRecords = new Set();
  let language = 'en-IN';
  let generation = 0;
  let observer;
  let scanTimer = 0;

  function getSavedCache(target) {
    try { return JSON.parse(localStorage.getItem(CACHE_PREFIX + target) || '{}'); }
    catch (_) { return {}; }
  }

  function saveCache(target, cache) {
    try { localStorage.setItem(CACHE_PREFIX + target, JSON.stringify(cache)); }
    catch (_) { /* Translation still works for this visit if local storage is full. */ }
  }

  function status(message, isError) {
    const node = document.querySelector(STATUS);
    if (!node) return;
    node.textContent = message || '';
    node.classList.toggle('is-error', !!isError);
  }

  function ignored(element) {
    if (!element || !element.closest) return true;
    if (element.closest('[hidden], [aria-hidden="true"], ' + SKIP)) return true;
    const view = element.closest('.view');
    if (view && !view.classList.contains('active')) return true;
    const style = window.getComputedStyle(element);
    return style.display === 'none' || style.visibility === 'hidden';
  }

  function collectEntries() {
    const entries = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent || ignored(parent) || /^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA|OPTION|CODE|KBD)$/.test(parent.tagName)) continue;
      const current = node.nodeValue || '';
      if (!current.trim() || !/[A-Za-z]/.test(current)) continue;
      if (!originals.has(node)) {
        originals.set(node, current);
        textRecords.add(node);
      } else if (language !== 'en-IN' && !current.includes(originals.get(node))) {
        // The app sometimes replaces a live label in place after a network update.
        originals.set(node, current);
      }
      const source = originals.get(node);
      const leading = (source.match(/^\s*/) || [''])[0];
      const trailing = (source.match(/\s*$/) || [''])[0];
      entries.push({ kind: 'text', node: node, source: source.trim(), leading: leading, trailing: trailing });
    }

    document.querySelectorAll('[placeholder], [title], [aria-label], [data-title]').forEach(function (element) {
      if (ignored(element) || element.matches(SELECTOR)) return;
      ['placeholder', 'title', 'aria-label', 'data-title'].forEach(function (attribute) {
        if (!element.hasAttribute(attribute)) return;
        let saved = attributeOriginals.get(element);
        if (!saved) { saved = {}; attributeOriginals.set(element, saved); }
        const current = element.getAttribute(attribute) || '';
        if (!Object.prototype.hasOwnProperty.call(saved, attribute)) {
          saved[attribute] = current;
          attributeRecords.add({ element: element, attribute: attribute, source: current });
        } else if (language !== 'en-IN' && current !== saved[attribute]) {
          const known = getSavedCache(language)[saved[attribute]];
          if (current !== known) saved[attribute] = current;
        }
        const source = saved[attribute];
        if (source && /[A-Za-z]/.test(source)) {
          entries.push({ kind: 'attribute', element: element, attribute: attribute, source: source });
        }
      });
    });
    return entries;
  }

  function applyEntry(entry, translated) {
    if (entry.kind === 'text') {
      if (entry.node.isConnected) entry.node.nodeValue = entry.leading + translated + entry.trailing;
    } else if (entry.element.isConnected) {
      entry.element.setAttribute(entry.attribute, translated);
    }
  }

  function applyTranslations(entries, cache) {
    entries.forEach(function (entry) {
      if (cache[entry.source]) applyEntry(entry, cache[entry.source]);
    });
  }

  function restoreEnglish() {
    textRecords.forEach(function (node) {
      if (node.isConnected && originals.has(node)) node.nodeValue = originals.get(node);
      else if (!node.isConnected) textRecords.delete(node);
    });
    attributeRecords.forEach(function (record) {
      if (record.element.isConnected) record.element.setAttribute(record.attribute, record.source);
      else attributeRecords.delete(record);
    });
  }

  async function requestTranslations(target, phrases, cache, turn) {
    for (let offset = 0; offset < phrases.length; offset += 60) {
      const batch = phrases.slice(offset, offset + 60);
      const response = await fetch('./api/i18n/translate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetLanguageCode: target, texts: batch }),
        cache: 'no-store'
      });
      const body = await response.json().catch(function () { return {}; });
      if (!response.ok) throw new Error(body.detail || 'Translation failed. Check the Sarvam key and try again.');
      if (turn !== generation) return;
      batch.forEach(function (phrase, index) { cache[phrase] = body.translations[index] || phrase; });
      saveCache(target, cache);
    }
  }

  async function applyVisible(turn) {
    if (language === 'en-IN' || turn !== generation) return;
    const entries = collectEntries();
    const cache = getSavedCache(language);
    applyTranslations(entries, cache);
    const needed = Array.from(new Set(entries.map(function (entry) { return entry.source; })))
      .filter(function (phrase) { return !cache[phrase]; });
    if (!needed.length) return;
    status('Translating interface…', false);
    await requestTranslations(language, needed, cache, turn);
    if (turn !== generation) return;
    applyTranslations(entries, cache);
    status('', false);
  }

  async function setLanguage(target) {
    const select = document.querySelector(SELECTOR);
    if (!select || !target) return;
    const turn = ++generation;
    language = target;
    restoreEnglish();
    document.documentElement.lang = target;
    document.documentElement.dir = RTL.has(target) ? 'rtl' : 'ltr';
    if (target === 'en-IN') {
      localStorage.setItem('fieldline:language', target);
      status('', false);
      return;
    }
    status('Translating interface…', false);
    try {
      const cache = getSavedCache(target);
      const entries = collectEntries();
      applyTranslations(entries, cache);
      const needed = Array.from(new Set(entries.map(function (entry) { return entry.source; })))
        .filter(function (phrase) { return !cache[phrase]; });
      await requestTranslations(target, needed, cache, turn);
      if (turn !== generation) return;
      applyTranslations(collectEntries(), cache);
      localStorage.setItem('fieldline:language', target);
      status('', false);
    } catch (error) {
      if (turn !== generation) return;
      language = 'en-IN';
      document.documentElement.lang = 'en';
      document.documentElement.dir = 'ltr';
      restoreEnglish();
      select.value = 'en-IN';
      localStorage.setItem('fieldline:language', 'en-IN');
      status(error.message || 'Translation failed. English is still available.', true);
    }
  }

  function scheduleScan() {
    window.clearTimeout(scanTimer);
    scanTimer = window.setTimeout(function () {
      const turn = generation;
      applyVisible(turn).catch(function (error) { status(error.message, true); });
    }, 120);
  }

  function init() {
    const select = document.querySelector(SELECTOR);
    if (!select) return;
    const saved = localStorage.getItem('fieldline:language') || 'en-IN';
    select.value = Array.from(select.options).some(function (option) { return option.value === saved; }) ? saved : 'en-IN';
    select.addEventListener('change', function () { setLanguage(select.value); });
    observer = new MutationObserver(function (records) {
      records.forEach(function (record) {
        if (record.type === 'characterData') {
          const node = record.target;
          const original = originals.get(node);
          const cached = original && getSavedCache(language)[original.trim()];
          if (language !== 'en-IN' && cached && node.nodeValue.includes(cached)) return;
          if (language !== 'en-IN' && node.nodeValue.trim()) originals.set(node, node.nodeValue);
        }
      });
      scheduleScan();
    });
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      characterDataOldValue: true,
      attributes: true,
      attributeFilter: ['class', 'aria-label', 'title', 'placeholder', 'data-title']
    });
    if (select.value !== 'en-IN') setLanguage(select.value);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
}());
