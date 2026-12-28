(function () {
  "use strict";

  const SUPPORTED_LANGUAGES = [
    { code: "en", nativeName: "English", dir: "ltr" },
    { code: "hi", nativeName: "हिन्दी", dir: "ltr" },
    { code: "es", nativeName: "Español", dir: "ltr" },
    { code: "fr", nativeName: "Français", dir: "ltr" },
    { code: "de", nativeName: "Deutsch", dir: "ltr" },
    { code: "pt", nativeName: "Português", dir: "ltr" },
    { code: "ar", nativeName: "العربية", dir: "rtl" },
    { code: "ja", nativeName: "日本語", dir: "ltr" },
    { code: "ko", nativeName: "한국어", dir: "ltr" },
    { code: "zh", nativeName: "简体中文", dir: "ltr" },
    { code: "ru", nativeName: "Русский", dir: "ltr" },
    { code: "id", nativeName: "Bahasa Indonesia", dir: "ltr" },
    { code: "tr", nativeName: "Türkçe", dir: "ltr" },
    { code: "sw", nativeName: "Kiswahili", dir: "ltr" }
  ];
  const LANG_MAP = new Map(SUPPORTED_LANGUAGES.map((l) => [l.code, l]));
  const LS_LANG_KEY = "rr_lang";
  const LS_TZ_KEY = "rr_tz";

  let currentLang = "en";
  let currentTz = "auto";
  let dict = {};
  let fallbackDict = {};
  let detectedRegion = null;
  let listeners = [];

  function detectBrowserLang() {
    try {
      const list = Array.isArray(navigator.languages) && navigator.languages.length
        ? navigator.languages
        : [navigator.language || "en"];
      for (const raw of list) {
        const base = String(raw || "").toLowerCase().split("-")[0];
        if (LANG_MAP.has(base)) return base;
      }
    } catch {}
    return "en";
  }

  function getBrowserTimeZone() {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    } catch {
      return "UTC";
    }
  }

  function getEffectiveTimeZone() {
    if (currentTz && currentTz !== "auto") {
      try {
        Intl.DateTimeFormat(undefined, { timeZone: currentTz });
        return currentTz;
      } catch {}
    }
    return getBrowserTimeZone();
  }

  function formatUtcOffset(tz) {
    try {
      const now = new Date();
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        timeZoneName: "shortOffset"
      }).formatToParts(now);
      const off = parts.find((p) => p.type === "timeZoneName");
      return off ? off.value.replace(/^GMT/, "UTC") : "UTC";
    } catch {
      return "UTC";
    }
  }

  function listTimezones() {
    const detected = getBrowserTimeZone();
    const common = [
      "UTC", "America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles",
      "America/Sao_Paulo", "America/Mexico_City", "Europe/London", "Europe/Paris", "Europe/Berlin",
      "Europe/Madrid", "Europe/Istanbul", "Europe/Moscow", "Africa/Lagos", "Africa/Johannesburg",
      "Africa/Nairobi", "Africa/Cairo", "Asia/Dubai", "Asia/Kolkata", "Asia/Singapore",
      "Asia/Jakarta", "Asia/Shanghai", "Asia/Seoul", "Asia/Tokyo", "Australia/Sydney"
    ];
    const items = [{ value: "auto", label: t("topbar.tzAuto", { tz: detected + " (" + formatUtcOffset(detected) + ")" }) }];
    const unique = Array.from(new Set([detected, ...common]));
    for (const tz of unique) {
      items.push({ value: tz, label: tz + " (" + formatUtcOffset(tz) + ")" });
    }
    return items;
  }

  async function fetchLocale(code) {
    const res = await fetch("/locales/" + encodeURIComponent(code) + ".json", { cache: "no-cache" });
    if (!res.ok) throw new Error("Failed to load locale " + code);
    return res.json();
  }

  function applyDirection() {
    const meta = LANG_MAP.get(currentLang) || SUPPORTED_LANGUAGES[0];
    document.documentElement.lang = meta.code;
    document.documentElement.dir = meta.dir;
  }

  function interpolate(template, vars) {
    const s = String(template || "");
    if (!vars || typeof vars !== "object") return s;
    return s.replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : ""));
  }

  function t(key, vars) {
    const raw = (dict && Object.prototype.hasOwnProperty.call(dict, key))
      ? dict[key]
      : ((fallbackDict && Object.prototype.hasOwnProperty.call(fallbackDict, key)) ? fallbackDict[key] : key);
    return interpolate(raw, vars);
  }

  function translateError(codeOrMsg) {
    if (!codeOrMsg) return t("error.INTERNAL_ERROR");
    const upper = String(codeOrMsg).trim().toUpperCase();
    const key = "error." + upper;
    if ((dict && dict[key]) || (fallbackDict && fallbackDict[key])) return t(key);
    return String(codeOrMsg);
  }

  function formatDate(isoOrMs, opts) {
    if (!isoOrMs) return "—";
    try {
      const d = new Date(isoOrMs);
      if (isNaN(d.getTime())) return "—";
      const tz = getEffectiveTimeZone();
      return new Intl.DateTimeFormat(currentLang, Object.assign({
        timeZone: tz,
        dateStyle: "medium",
        timeStyle: "short"
      }, opts || {})).format(d);
    } catch {
      return "—";
    }
  }

  function formatRelative(isoOrMs) {
    if (!isoOrMs) return "—";
    try {
      const ms = Date.now() - new Date(isoOrMs).getTime();
      const mins = Math.floor(ms / 60000);
      if (mins < 1) return t("common.justNow");
      if (mins < 60) return t("common.minsAgo", { n: formatNumber(mins) });
      const hrs = Math.floor(mins / 60);
      if (hrs < 24) return t("common.hrsAgo", { n: formatNumber(hrs) });
      return t("common.daysAgo", { n: formatNumber(Math.floor(hrs / 24)) });
    } catch {
      return "—";
    }
  }

  function formatNumber(n, opts) {
    const v = Number(n);
    if (!Number.isFinite(v)) return "0";
    try {
      return new Intl.NumberFormat(currentLang, opts || {}).format(v);
    } catch {
      return String(v);
    }
  }

  function formatBytes(n) {
    const v = Number(n || 0);
    if (!Number.isFinite(v) || v <= 0) return formatNumber(0) + " B";
    if (v >= 1073741824) return formatNumber(v / 1073741824, { maximumFractionDigits: 2 }) + " GB";
    if (v >= 1048576) return formatNumber(v / 1048576, { maximumFractionDigits: 1 }) + " MB";
    if (v >= 1024) return formatNumber(v / 1024, { maximumFractionDigits: 1 }) + " KB";
    return formatNumber(Math.round(v)) + " B";
  }

  function applyDom(root) {
    const scope = root || document;
    scope.querySelectorAll("[data-i18n]").forEach((el) => {
      const k = el.getAttribute("data-i18n");
      if (k) el.textContent = t(k);
    });
    scope.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
      const k = el.getAttribute("data-i18n-placeholder");
      if (k) el.setAttribute("placeholder", t(k));
    });
    scope.querySelectorAll("[data-i18n-aria]").forEach((el) => {
      const k = el.getAttribute("data-i18n-aria");
      if (k) el.setAttribute("aria-label", t(k));
    });
  }

  async function syncProfilePrefs(patch) {
    try {
      await fetch("/api/auth/preferences", {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-Requested-With": "RedRelayUI" },
        body: JSON.stringify(patch)
      });
    } catch {}
  }

  async function setLanguage(code, opts) {
    const o = opts || {};
    const base = String(code || "en").toLowerCase().split("-")[0];
    const valid = LANG_MAP.has(base) ? base : "en";
    if (!Object.keys(fallbackDict).length) {
      try { fallbackDict = await fetchLocale("en"); } catch {}
    }
    try {
      dict = valid === "en" ? fallbackDict : await fetchLocale(valid);
    } catch {
      dict = fallbackDict;
    }
    currentLang = valid;
    try { localStorage.setItem(LS_LANG_KEY, valid); } catch {}
    applyDirection();
    applyDom(document);
    if (o.syncServer !== false) syncProfilePrefs({ language: valid });
    document.querySelectorAll("select[data-rr-lang-select]").forEach((sel) => {
      if (sel.value !== valid) sel.value = valid;
    });
    for (const fn of listeners) {
      try { fn({ language: currentLang, timezone: currentTz, dir: (LANG_MAP.get(currentLang) || {}).dir || "ltr" }); } catch {}
    }
    return currentLang;
  }

  function setTimezone(tz, opts) {
    const o = opts || {};
    const clean = (typeof tz === "string" && tz.trim()) ? tz.trim() : "auto";
    if (clean !== "auto") {
      try { Intl.DateTimeFormat(undefined, { timeZone: clean }); } catch { return currentTz; }
    }
    currentTz = clean;
    try { localStorage.setItem(LS_TZ_KEY, clean); } catch {}
    if (o.syncServer !== false) syncProfilePrefs({ timezone: clean });
    for (const fn of listeners) {
      try { fn({ language: currentLang, timezone: currentTz, dir: (LANG_MAP.get(currentLang) || {}).dir || "ltr" }); } catch {}
    }
    return currentTz;
  }

  function createLanguageSelect(className) {
    const sel = document.createElement("select");
    sel.setAttribute("data-rr-lang-select", "1");
    sel.setAttribute("aria-label", t("topbar.language"));
    sel.className = className || "rr-lang-select";
    for (const lang of SUPPORTED_LANGUAGES) {
      const opt = document.createElement("option");
      opt.value = lang.code;
      opt.textContent = lang.nativeName;
      if (lang.code === currentLang) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.addEventListener("change", () => setLanguage(sel.value, { syncServer: true }));
    return sel;
  }

  function createTimezoneSelect(className) {
    const sel = document.createElement("select");
    sel.setAttribute("data-rr-tz-select", "1");
    sel.setAttribute("aria-label", t("topbar.timezone"));
    sel.className = className || "rr-tz-select";
    for (const item of listTimezones()) {
      const opt = document.createElement("option");
      opt.value = item.value;
      opt.textContent = item.label;
      if (item.value === currentTz) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.addEventListener("change", () => setTimezone(sel.value, { syncServer: true }));
    return sel;
  }

  async function loadDetectedRegion() {
    try {
      const res = await fetch("/api/mesh/region", { cache: "no-cache" });
      if (!res.ok) return null;
      const data = await res.json();
      if (data && data.ok) {
        detectedRegion = data;
        return data;
      }
    } catch {}
    return null;
  }

  function renderRegionBadge(targetEl) {
    if (!targetEl) return;
    const draw = (info) => {
      const reg = info && info.detectedRegion ? info.detectedRegion.toUpperCase() : "GLOBAL";
      const rtt = info && info.nearestRelay && typeof info.nearestRelay.rttMs === "number"
        ? (formatNumber(Math.round(info.nearestRelay.rttMs)) + "ms")
        : "Auto";
      targetEl.textContent = t("topbar.regionBadge", { region: reg, rtt });
      targetEl.classList.remove("hidden");
    };
    if (detectedRegion) draw(detectedRegion);
    else loadDetectedRegion().then((info) => draw(info));
  }

  async function init(opts) {
    const o = opts || {};
    let savedLang = "";
    let savedTz = "";
    try {
      savedLang = localStorage.getItem(LS_LANG_KEY) || "";
      savedTz = localStorage.getItem(LS_TZ_KEY) || "";
    } catch {}
    if (savedTz) currentTz = savedTz;
    const initialLang = o.language || (LANG_MAP.has(savedLang) ? savedLang : detectBrowserLang());
    await setLanguage(initialLang, { syncServer: false });

    // Pull account-synced language/timezone when signed in (only if caller didn't override)
    if (o.fetchAccountPrefs !== false) {
      try {
        const res = await fetch("/api/user/preferences", { credentials: "same-origin", headers: { "X-Requested-With": "RedRelayUI" } });
        if (res.ok) {
          const data = await res.json();
          const prefs = data && data.preferences;
          if (prefs) {
            if (!savedLang && prefs.language && LANG_MAP.has(prefs.language) && prefs.language !== currentLang) {
              await setLanguage(prefs.language, { syncServer: false });
            }
            if (!savedTz && prefs.timezone && prefs.timezone !== currentTz) {
              setTimezone(prefs.timezone, { syncServer: false });
            }
          }
        }
      } catch {}
    }
    return { language: currentLang, timezone: currentTz };
  }

  function onChange(fn) {
    if (typeof fn === "function") listeners.push(fn);
    return () => { listeners = listeners.filter((x) => x !== fn); };
  }

  window.RRI18n = {
    SUPPORTED_LANGUAGES,
    init,
    setLanguage,
    setTimezone,
    getLanguage: () => currentLang,
    getTimezone: () => currentTz,
    getEffectiveTimeZone,
    listTimezones,
    t,
    translateError,
    formatDate,
    formatRelative,
    formatNumber,
    formatBytes,
    applyDom,
    createLanguageSelect,
    createTimezoneSelect,
    loadDetectedRegion,
    renderRegionBadge,
    getDetectedRegion: () => detectedRegion,
    onChange
  };
})();
