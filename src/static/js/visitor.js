/*
 * Copyright (C) 2026-Present ComiCine
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Section 7 additional terms apply when the work is used under GNU AGPL v3.
 * See ADDITIONAL_TERMS.txt.
 */

/**
 * Visitor dashboard.
 *
 * Status filters and additional pages are loaded on demand.
 *
 * Clicking a row requests /api/visitors/<hash>/ip to decrypt its full IP; the list endpoint only returns hashes.
 * On success, open https://ipinfo.io/<ip> in a new tab.
 *
 * Each load aborts after REQUEST_TIMEOUT_MS. A failed refresh keeps the last good table and reports
 * the failure class in the status row, where the retry button reuses refresh().
 */

import { classifyFailure, REQUEST_TIMEOUT_MS } from './visitor-request.js';

// Data and request state.
let allMarkers = [];
let canRevealIp = false;
let statusCounts = {};
let currentStatus = 'all';
let loadedStatus = 'all';
let hasMore = false;
let pageSize = 500;
let inFlight = false;
let dataLoaded = false;
let lastLoadedAt = 0;
// Failure class of the latest request (null when it succeeded), shown in the status line.
let lastFailure = null;

// base.js exposes the translator through a classic script, whose execution order relative to modules can vary by browser.
// This adapter falls back to the key until the translator is ready, without causing a ReferenceError.
function t(key, params) {
  const translator = typeof window !== 'undefined'
    ? window.comicineTranslate
    : undefined;
  return typeof translator === 'function' ? translator(key, params) : key;
}

// Dashboard.
function showDashboard() {
  const dash = document.getElementById('dashboard');
  dash.classList.remove('hidden');
  requestAnimationFrame(() => {
    dash.classList.add('visible');
  });
  refresh();
}

function handleLogout() {
  const next = encodeURIComponent(location.href);
  location.href = '/logout?next=' + next;
}

// Data.
function showLoading() {
  const container = document.getElementById('visitor-list');
  if (container) {
    container.innerHTML = '<div class="loading-indicator">' +
      '<div class="loading-dot"></div><div class="loading-dot"></div><div class="loading-dot"></div>' +
      '</div>';
  }
}

function showError() {
  const container = document.getElementById('visitor-list');
  if (container) {
    container.innerHTML = '<div class="loading-indicator dim">' + esc(t('load_failed')) + '</div>';
  }
}

function updateStats(stats) {
  const safe = stats || {};
  document.getElementById('stat-ips').textContent = Number(safe.total_ips || 0).toLocaleString();
  document.getElementById('stat-requests').textContent = Number(safe.total_requests || 0).toLocaleString();
  document.getElementById('stat-countries').textContent = Number(safe.countries || 0).toLocaleString();
  document.getElementById('stat-statuses').textContent = Object.keys(statusCounts).length.toLocaleString();
}

// Status line: only the current failure reason. The refresh timestamp was removed on request
// because it duplicated the browser's own timing and added noise above the list.
const FAILURE_COPY_KEYS = {
  timeout: 'visitor_error_timeout',
  network: 'visitor_error_network',
  auth: 'visitor_error_auth',
  forbidden: 'visitor_error_forbidden',
  server: 'visitor_error_server',
};

function renderStatus() {
  const status = document.getElementById('visitor-status');
  const retry = document.getElementById('visitor-retry');
  const failed = lastFailure !== null;

  if (status) {
    status.textContent = failed ? t(FAILURE_COPY_KEYS[lastFailure] || 'load_failed') : '';
    status.classList.toggle('error', failed);
  }

  if (retry) retry.hidden = !failed;
}

async function refresh(append = false) {
  if (inFlight) return;
  inFlight = true;
  const requestStatus = currentStatus;
  const offset = append ? allMarkers.length : 0;
  let refreshed = false;
  let responseStatus;
  let timedOut = false;

  // A hanging connection must not leave inFlight true forever. The local flag, not the exception
  // name, identifies the timeout once the aborted fetch rejects (browsers disagree on that name).
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);

  try {
    if (!dataLoaded) showLoading();

    const params = new URLSearchParams();
    if (requestStatus !== 'all') params.set('status', requestStatus);
    if (offset) params.set('offset', String(offset));
    const resp = await fetch('/api/visitors' + (params.size ? '?' + params.toString() : ''), {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    responseStatus = resp.status;
    if (resp.status === 401) {
      // Redirect to login without flashing an error message over the dashboard.
      window.location.href = '/login?next=' + encodeURIComponent(location.href);
      return;
    }
    if (resp.status === 403) {
      const container = document.getElementById('visitor-list');
      if (container) {
        container.innerHTML =
          '<div class="loading-indicator dim">' + esc(t('no_permission')) + '</div>';
      }
      lastFailure = 'forbidden';
      return;
    }
    if (!resp.ok) throw new Error('HTTP ' + resp.status);

    const data = await resp.json();
    if (requestStatus !== currentStatus) return;
    const markers = Array.isArray(data.markers) ? data.markers : [];
    allMarkers = append ? allMarkers.concat(markers) : markers;
    pageSize = Number(data.max_markers) || 500;
    hasMore = markers.length === pageSize;
    loadedStatus = requestStatus;
    canRevealIp = data.can_reveal_ip === true;
    statusCounts = data.status_counts || {};
    dataLoaded = true;
    lastLoadedAt = Date.now();
    lastFailure = null;
    updateStats(data.stats);
    refreshed = true;
  } catch (error) {
    console.error('Failed to load:', error);
    // Keep the last good table visible: a transient refresh failure must not blank the
    // dashboard for up to ten minutes until the next poll succeeds.
    lastFailure = classifyFailure({ status: responseStatus, error, timedOut });
    if (!dataLoaded || loadedStatus !== requestStatus) showError();
  } finally {
    clearTimeout(timeoutId);
    inFlight = false;
    if (refreshed) applyFilter();
    renderStatus();
    if (requestStatus !== currentStatus) refresh();
  }
}

// The API returns UTC timestamps (`2026-01-02T00:00:00Z` or Unix seconds); historical values may be bare UTC strings.
// Parse them as Date values and format with local-time getters so each admin sees their own wall-clock time.
// Treat values without a timezone (`YYYY-MM-DD HH:MM:SS`) as UTC because that is their source timezone.
function toDate(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    const fromNumber = new Date(value * 1000);
    return Number.isNaN(fromNumber.getTime()) ? null : fromNumber;
  }
  const str = String(value).trim();
  if (/^\d+$/.test(str)) {
    const fromEpoch = new Date(Number(str) * 1000);
    return Number.isNaN(fromEpoch.getTime()) ? null : fromEpoch;
  }
  const legacy = str.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  const date = legacy
    ? new Date(Date.UTC(
      Number(legacy[1]), Number(legacy[2]) - 1, Number(legacy[3]),
      Number(legacy[4]), Number(legacy[5]), Number(legacy[6] || 0),
    ))
    : new Date(str);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatTime(value) {
  const date = toDate(value);
  if (!date) return value ? String(value) : '';
  const pad = (n) => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
    ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

// Hover shows the full timestamp with its timezone offset and relative age instead of an unexplained number.
function timeTitle(value) {
  const date = toDate(value);
  if (!date) return '';
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin < 0 ? '-' : '+';
  const abs = Math.abs(offsetMin);
  const offset = 'UTC' + sign + pad(Math.floor(abs / 60)) + ':' + pad(abs % 60);
  const diffSec = Math.round((date.getTime() - Date.now()) / 1000);
  const absSec = Math.abs(diffSec);
  let relative;
  if (absSec < 60) relative = t('time_just_now');
  else if (absSec < 3600) relative = t('time_minutes_ago', { n: Math.round(absSec / 60) });
  else if (absSec < 86400) relative = t('time_hours_ago', { n: Math.round(absSec / 3600) });
  else relative = t('time_days_ago', { n: Math.round(absSec / 86400) });
  return formatTime(value) + ' ' + offset + ' · ' + relative;
}

function statusClass(code) {
  if (code === '444') return 's444';
  if (code.charAt(0) === '5') return 's5';
  if (code.charAt(0) === '4') return 's4';
  if (code.charAt(0) === '3') return 's3';
  return 's2';
}

function renderList(markers) {
  const container = document.getElementById('visitor-list');
  if (!markers.length) {
    container.innerHTML = '<div class="loading-indicator dim">' + esc(t('no_records')) + '</div>';
    return;
  }

  container.innerHTML = markers.map((m) => {
    const markerId = m.ip_hash || '';
    const hasGeo = !!(m.country || m.city);
    let locHtml;
    if (hasGeo) {
      const sameLoc = m.country && m.city &&
        m.country.trim().toLowerCase() === m.city.trim().toLowerCase();
      if (sameLoc) {
        locHtml = '<div class="loc">' + esc(m.country) + '</div>';
      } else {
        locHtml = (m.country ? '<div class="loc">' + esc(m.country) + '</div>' : '') +
                  (m.city ? '<div class="loc-city">' + esc(m.city) + '</div>' : '');
      }
    } else {
      locHtml = '<div class="loc">' + esc(t('unknown')) + '</div>';
    }

    const lines = [];
    if (canRevealIp) lines.push('IP: ' + esc(m.ip || t('unknown')));
    if (m.isp) lines.push('ISP: ' + esc(m.isp));
    if (m.asn) lines.push('AS: ' + esc(m.asn));
    const badges = Object.keys(m.statuses || {})
      .sort((a, b) => Number(a) - Number(b))
      .map((c) => '<span class="badge ' + statusClass(c) + '">' + esc(c) + '×' +
        Number(m.statuses[c]) + '</span>')
      .join('');

    const rowAttributes = canRevealIp
      ? ' role="button" tabindex="0" data-hash="' + esc(markerId) + '" title="' + esc(t('ip_view_hint')) + '"'
      : ' aria-readonly="true"';
    return '<div class="visitor-row' + (canRevealIp ? '' : ' read-only') + '"' + rowAttributes + '>' +
      '<div class="dot ' + (hasGeo ? 'geo' : 'nogeo') + '"></div>' +
      '<div class="info">' + locHtml +
      '<div class="detail">' + lines.join(' · ') + '</div>' +
      (badges ? '<div class="badges">' + badges + '</div>' : '') +
      '</div><div class="time-col">' +
      '<div class="time-text" title="' + esc(timeTitle(m.last_time)) + '">' +
      esc(formatTime(m.last_time)) + '</div>' +
      '<div class="count-text">' + t('times', { count: m.count }) + '</div>' +
      '</div></div>';
  }).join('');
}

function renderChips(counts) {
  const bar = document.getElementById('filter-bar');
  if (!bar) return;
  const codes = Object.keys(counts || {}).sort((a, b) => Number(a) - Number(b));
  let html = chipHtml('all', t('filter_all'), null);
  codes.forEach((c) => {
    html += chipHtml(c, c, counts[c]);
  });
  bar.innerHTML = html;
}

function chipHtml(status, label, count) {
  const active = currentStatus === status ? ' active' : '';
  const countHtml = count != null ? '<span class="cnt">' + count + '</span>' : '';
  return '<button class="chip' + active + '" data-status="' + esc(status) + '">' +
    esc(label) + countHtml + '</button>';
}

function applyFilter() {
  if (!dataLoaded || inFlight) return;
  renderChips(statusCounts);

  if (loadedStatus === currentStatus) renderList(allMarkers);
}

document.getElementById('filter-bar').addEventListener('click', (event) => {
  const btn = event.target.closest('.chip');
  if (!btn) return;
  if (currentStatus === btn.dataset.status) return;
  currentStatus = btn.dataset.status;
  renderChips(statusCounts);
  showLoading();
  refresh();
});

// Clicking a visitor row decrypts that IP and opens ipinfo.io.
// The list endpoint returns only ip_hash; decrypt one IP on demand through
// functions/api/visitors/[hash]/ip.ts instead of decrypting 500 rows on every poll.
const IP_LITERAL_RE = /^[0-9a-fA-F:.]{3,45}$/;

let toastTimer = null;
function toast(message) {
  if (!message) return;
  let el = document.getElementById('visitor-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'visitor-toast';
    el.className = 'toast';
    // Transient feedback is announced politely, without moving focus away from the list.
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    document.body.appendChild(el);
  }
  el.textContent = message;
  void el.offsetWidth; // Restart the transition so repeated clicks still provide feedback.
  el.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.classList.remove('show'); }, 3000);
}

async function openIpInfo(hash, row) {
  if (!hash) {
    toast(t('ip_unavailable'));
    return;
  }

  // Mark the clicked row as busy for assistive technology while its IP is decrypted.
  // The finally below clears it on every path, including the early returns.
  const rowEl = row && typeof row.setAttribute === 'function' ? row : null;
  if (rowEl) rowEl.setAttribute('aria-busy', 'true');

  // Reserve the new tab synchronously during the click. Calling window.open after await is
  // treated by Safari/Chrome as a popup without a user gesture and is blocked.
  // noopener must be set afterward because it prevents access to the window needed to change its URL.
  // Open about:blank first, then clear opener to prevent reverse tabnabbing.
  const tab = window.open('', '_blank');
  if (tab) tab.opener = null;
  const fail = () => {
    if (tab) tab.close();
    toast(t('ip_unavailable'));
  };

  try {
    let resp;
    try {
      resp = await fetch('/api/visitors/' + encodeURIComponent(hash) + '/ip', {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });
    } catch (e) {
      fail();
      return;
    }
    if (!resp.ok) {
      // Map missing historical ciphertext (404), missing keys (503), and other failures to one notice without exposing details.
      fail();
      return;
    }
    let data;
    try {
      data = await resp.json();
    } catch (e) {
      fail();
      return;
    }
    const ip = typeof data.ip === 'string' ? data.ip.trim() : '';
    if (!IP_LITERAL_RE.test(ip)) {
      fail();
      return;
    }

    const url = 'https://ipinfo.io/' + ip;
    if (tab) {
      tab.location.replace(url);
    } else {
      // If the placeholder is blocked, such as when popups are disabled, fall back to the current tab.
      location.href = url;
    }
  } finally {
    if (rowEl) rowEl.removeAttribute('aria-busy');
  }
}

document.getElementById('visitor-list').addEventListener('click', (event) => {
  if (!canRevealIp) return;
  const row = event.target.closest('.visitor-row');
  if (!row) return;
  openIpInfo(row.dataset.hash, row);
});

document.getElementById('visitor-list').addEventListener('keydown', (event) => {
  if (!canRevealIp) return;
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const row = event.target.closest('.visitor-row');
  if (!row) return;
  event.preventDefault();
  openIpInfo(row.dataset.hash, row);
});

function esc(value) {
  // Escape quotes as well: the result is interpolated into HTML attributes such as
  // data-hash and title, where textContent-based escaping is not sufficient.
  return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch]);
}


function loadMoreOnScroll() {
  if (!dataLoaded || inFlight || !hasMore || loadedStatus !== currentStatus) return;
  const list = document.getElementById('visitor-list');
  const mobile = window.matchMedia('(max-width: 767px)').matches;
  const nearEnd = mobile
    ? window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 240
    : list.scrollTop + list.clientHeight >= list.scrollHeight - 240;
  if (nearEnd) refresh(true);
}
document.getElementById('visitor-list').addEventListener('scroll', loadMoreOnScroll, { passive: true });
window.addEventListener('scroll', loadMoreOnScroll, { passive: true });

// Pause auto-refresh while the page is hidden to avoid background requests; refresh once when it becomes
// visible again if the data is stale.
//
// The 10-minute interval limits the cost of /api/visitors, the site's heaviest D1 query over a 30-day window.
// Polling every 60 seconds can read millions of rows per day; on 2026-09-17 it hit the free-plan 5M daily
// limit and disabled all D1 endpoints for a day. A 5-minute interval allows 288 requests/day; 10 minutes
// halves that to 144. Visitor statistics are operational data viewed by day, so this delay is acceptable.
// Use the page's refresh button when the newest data is needed immediately.
const REFRESH_INTERVAL_MS = 600000;
let refreshTimer = null;
function startAutoRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(() => { refresh(); }, REFRESH_INTERVAL_MS);
}
function stopAutoRefresh() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopAutoRefresh();
  } else {
    startAutoRefresh();
    if (dataLoaded && Date.now() - lastLoadedAt > REFRESH_INTERVAL_MS) refresh();
  }
});

// A language change only affects labels; markers carry no localized text. Re-render the status
// line and the cached list instead of re-running the 30-day aggregate query (the site's heaviest
// D1 read). The status line is rebuilt even before the first load so a failure reason is translated.
document.addEventListener('languagechange', () => {
  renderStatus();
  if (dataLoaded) applyFilter();
});

// Template onclick handlers still call refresh() and handleLogout(). Expose these module-scoped functions
// on window to preserve the behavior of the previous classic script.
window.refresh = refresh;
window.handleLogout = handleLogout;

function start() {
  if (!document.hidden) startAutoRefresh();
  showDashboard();
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', start, { once: true });
} else {
  start();
}
