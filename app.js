import { SAMPLE_CSV, cleanCSV, parseCSV } from './csv-engine.js';

const PREVIEW_ROW_LIMIT = 50;
const API_BASE = String(window.SHEETTIDY_CONFIG?.API_BASE || '').replace(/\/+$/, '');

// Random per-tab session ID held in RAM ONLY (never persisted, not a unique user ID)
const SESSION_ID =
  typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID().slice(0, 12)
    : `s_${Math.random().toString(36).slice(2, 12)}`;

const ALLOWED_ERROR_CODES = new Set([
  'parse_error',
  'clean_error',
  'file_too_large',
  'file_read_error',
  'export_blob_error',
  'clipboard_denied',
  'unknown',
]);

let rawInputText = '';
let lastOutputCsv = '';
let activeView = 'cleaned'; // 'cleaned' | 'raw'
let sourceKind = 'none'; // 'sample' | 'upload'
let surveyShownThisSession = false;
let selectedSurveyFreq = '';
let selectedSurveyPrice = '';

const el = (id) => document.getElementById(id);

const fileInput = el('fileInput');
const dropzone = el('dropzone');
const loadedFileLabel = el('loadedFileLabel');
const previewContainer = el('previewContainer');
const previewSummary = el('previewSummary');
const runTiming = el('runTiming');
const warningsBox = el('warningsBox');
const downloadCsvBtn = el('downloadCsvBtn');
const copyCsvBtn = el('copyCsvBtn');
const surveyModal = el('surveyModal');
const surveyForm = el('surveyForm');
const surveyStepFreq = el('surveyStepFreq');
const surveyStepPower = el('surveyStepPower');
const surveyStepLight = el('surveyStepLight');
const submitSurveyBtn = el('submitSurveyBtn');
const surveyStatus = el('surveyStatus');

// Best-effort fire-and-forget sender: prioritizes navigator.sendBeacon so events/feedback
// are not dropped on early tab close, falling back to fetch(..., { keepalive: true }).
function sendBestEffort(endpoint, payload) {
  if (!API_BASE) return;
  if (window.location.protocol === 'https:' && API_BASE.startsWith('http://')) {
    console.warn('SheetTidy: Skipped telemetry POST (Mixed Content: HTTPS page cannot call HTTP API).');
    return;
  }

  const url = `${API_BASE}${endpoint}`;
  const bodyStr = JSON.stringify(payload);

  try {
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      const blob = new Blob([bodyStr], { type: 'application/json' });
      if (navigator.sendBeacon(url, blob)) return;
    }
  } catch {
    // fallback to fetch keepalive below
  }

  try {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 3500) : null;
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: bodyStr,
      keepalive: true,
      signal: controller ? controller.signal : undefined,
    })
      .catch(() => {})
      .finally(() => {
        if (timer) clearTimeout(timer);
      });
  } catch {
    // strictly non-blocking; never disrupt Clean/Download UX
  }
}

// Best-effort anonymous usage/error telemetry (NEVER includes CSV contents, headers, filenames, or raw errors)
function trackEvent(eventName, meta = {}) {
  const errorCode = meta.error_code
    ? (ALLOWED_ERROR_CODES.has(meta.error_code) ? meta.error_code : 'unknown')
    : undefined;
  sendBestEffort('/api/event', {
    event: eventName,
    session_id: SESSION_ID,
    source_kind: sourceKind,
    row_bucket: meta.row_bucket || undefined,
    error_code: errorCode,
  });
}

function getRowBucket(count) {
  if (count <= 0) return '0';
  if (count <= 100) return '1-100';
  if (count <= 1000) return '101-1k';
  if (count <= 10000) return '1k-10k';
  return '10k+';
}

function readOptions() {
  return {
    delimiter: el('delimiterSelect').value,
    headerMode: el('headerModeSelect').value,
    hasHeader: el('optHasHeader').checked,
    trimWhitespace: el('optTrim').checked,
    collapseSpaces: el('optTrim').checked,
    replaceNewlinesInCells: el('optNewlines').checked,
    removeEmptyRows: el('optEmptyRows').checked,
    removeEmptyCols: el('optEmptyCols').checked,
    deduplicateHeaders: el('optDedupHeaders').checked,
    deduplicateRows: el('optDedupRows').checked,
    dedupCaseInsensitive: el('optDedupCI').checked,
    normalizeDates: el('optNormalizeDates').checked,
    cleanCurrency: el('optCleanCurrency').checked,
    formulaGuard: el('optFormulaGuard').checked,
    addBomOnExport: el('optExportBom').checked,
  };
}

// 100% safe DOM table rendering using textContent ONLY (never innerHTML!)
function renderTable(headers, rows) {
  previewContainer.textContent = '';

  if (!headers.length && !rows.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const h = document.createElement('h3');
    h.textContent = 'No rows detected';
    const p = document.createElement('p');
    p.textContent = 'Check your delimiter selection or upload a non-empty CSV file.';
    empty.append(h, p);
    previewContainer.appendChild(empty);
    return;
  }

  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const headTr = document.createElement('tr');
  const idxTh = document.createElement('th');
  idxTh.className = 'row-num';
  idxTh.textContent = '#';
  headTr.appendChild(idxTh);

  for (const h of headers) {
    const th = document.createElement('th');
    th.textContent = h || '(empty)';
    th.title = h || '(empty)';
    headTr.appendChild(th);
  }
  thead.appendChild(headTr);

  const tbody = document.createElement('tbody');
  const shown = rows.slice(0, PREVIEW_ROW_LIMIT);
  for (let i = 0; i < shown.length; i++) {
    const tr = document.createElement('tr');
    const numTd = document.createElement('td');
    numTd.className = 'row-num';
    numTd.textContent = String(i + 1);
    tr.appendChild(numTd);
    for (let c = 0; c < headers.length; c++) {
      const td = document.createElement('td');
      const val = String(shown[i][c] ?? '');
      td.textContent = val;
      td.title = val;
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }

  table.append(thead, tbody);
  previewContainer.appendChild(table);
}

function runClean(emitEvent = false) {
  if (!rawInputText) return;
  try {
    const opts = readOptions();
    const result = cleanCSV(rawInputText, opts);
    lastOutputCsv = result.outputCsv;

    const s = result.stats;
    el('statRows').textContent = `${s.inputRows} → ${s.outputRows}`;
    el('statEmpty').textContent = `${s.emptyRowsRemoved}r · ${s.emptyColsRemoved}c`;
    el('statDupes').textContent = String(s.duplicateRowsRemoved);
    el('statTrimmed').textContent = String(s.cellsTrimmed);
    el('statGuarded').textContent = String(s.formulasGuarded);

    const delimLabel = s.detectedDelimiter === '\t' ? 'Tab' : s.detectedDelimiter;
    runTiming.textContent = `Delimiter: ${delimLabel}${s.hadBom ? ' · BOM stripped' : ''} · ${s.durationMs}ms`;

    if (result.warnings.length > 0) {
      warningsBox.hidden = false;
      warningsBox.textContent = result.warnings.join(' ');
    } else {
      warningsBox.hidden = true;
      warningsBox.textContent = '';
    }

    if (activeView === 'cleaned') {
      renderTable(result.headers, result.rows);
      previewSummary.textContent =
        result.rows.length > PREVIEW_ROW_LIMIT
          ? `Showing first ${PREVIEW_ROW_LIMIT} of ${result.rows.length.toLocaleString()} cleaned rows. Export includes all rows.`
          : `Showing all ${result.rows.length.toLocaleString()} cleaned rows (${result.headers.length} columns).`;
    } else {
      const rawParsed = parseCSV(rawInputText, opts.delimiter);
      const rHeaders = opts.hasHeader && rawParsed.rows.length > 0 ? rawParsed.rows[0] : Array.from({ length: rawParsed.rows[0]?.length || 0 }, (_, i) => `col_${i + 1}`);
      const rData = opts.hasHeader ? rawParsed.rows.slice(1) : rawParsed.rows;
      renderTable(rHeaders, rData);
      previewSummary.textContent =
        rData.length > PREVIEW_ROW_LIMIT
          ? `Showing first ${PREVIEW_ROW_LIMIT} of ${rData.length.toLocaleString()} raw rows.`
          : `Showing all ${rData.length.toLocaleString()} raw rows.`;
    }

    downloadCsvBtn.disabled = result.outputCsv.length === 0;
    copyCsvBtn.disabled = result.outputCsv.length === 0;

    if (emitEvent) {
      trackEvent('clean_executed', { row_bucket: getRowBucket(s.inputRows) });
    }
  } catch (err) {
    lastOutputCsv = '';
    downloadCsvBtn.disabled = true;
    copyCsvBtn.disabled = true;
    warningsBox.hidden = false;
    warningsBox.textContent = 'Could not clean this file. Check the delimiter or verify it is a plain UTF-8 CSV/TSV.';
    const code = err instanceof TypeError ? 'parse_error' : 'clean_error';
    trackEvent('clean_failed', { error_code: code });
  }
}

function loadSample() {
  rawInputText = SAMPLE_CSV;
  sourceKind = 'sample';
  loadedFileLabel.textContent = 'Loaded built-in sample (12 messy lead rows with BOM, dupes, newlines, formula).';
  activeView = 'cleaned';
  updateTabs();
  trackEvent('sample_loaded', { row_bucket: '1-100' });
  runClean(true);
}

function handleFile(file) {
  if (!file) return;
  if (file.size > 25 * 1024 * 1024) {
    warningsBox.hidden = false;
    warningsBox.textContent = 'File is larger than 25 MB. Split it into smaller chunks to keep browser memory responsive.';
    trackEvent('clean_failed', { error_code: 'file_too_large' });
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    rawInputText = String(reader.result || '');
    sourceKind = 'upload';
    loadedFileLabel.textContent = `Loaded local file (${(file.size / 1024).toFixed(1)} KB) — processed locally in your browser.`;
    activeView = 'cleaned';
    updateTabs();
    trackEvent('file_loaded_local', { row_bucket: 'unknown' });
    runClean(true);
  };
  reader.onerror = () => {
    warningsBox.hidden = false;
    warningsBox.textContent = 'Could not read that file in the browser. Please verify it is a plain text CSV/TSV file.';
    trackEvent('clean_failed', { error_code: 'file_read_error' });
  };
  reader.readAsText(file, 'utf-8');
}

function updateTabs() {
  const cBtn = el('tabCleaned');
  const rBtn = el('tabRaw');
  cBtn.classList.toggle('active', activeView === 'cleaned');
  cBtn.setAttribute('aria-selected', String(activeView === 'cleaned'));
  rBtn.classList.toggle('active', activeView === 'raw');
  rBtn.setAttribute('aria-selected', String(activeView === 'raw'));
}

// Event bindings
el('loadSampleBtn').addEventListener('click', loadSample);
el('emptySampleBtn').addEventListener('click', loadSample);
fileInput.addEventListener('change', (e) => {
  handleFile(e.target.files?.[0]);
  fileInput.value = '';
});

['dragenter', 'dragover'].forEach((evt) =>
  dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.classList.add('drag-over');
  })
);
['dragleave', 'drop'].forEach((evt) =>
  dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.classList.remove('drag-over');
  })
);
dropzone.addEventListener('drop', (e) => {
  handleFile(e.dataTransfer?.files?.[0]);
});

const controlIds = [
  'delimiterSelect', 'headerModeSelect', 'optHasHeader', 'optTrim', 'optNewlines',
  'optEmptyRows', 'optEmptyCols', 'optDedupHeaders', 'optDedupRows', 'optDedupCI',
  'optNormalizeDates', 'optCleanCurrency', 'optFormulaGuard', 'optExportBom',
];
for (const cid of controlIds) {
  el(cid).addEventListener('change', () => runClean(false));
}

el('tabCleaned').addEventListener('click', () => { activeView = 'cleaned'; updateTabs(); runClean(false); });
el('tabRaw').addEventListener('click', () => { activeView = 'raw'; updateTabs(); runClean(false); });

function maybeShowSurveyOnce() {
  if (surveyShownThisSession) return;
  surveyShownThisSession = true;
  selectedSurveyFreq = '';
  selectedSurveyPrice = '';
  surveyStepFreq.hidden = false;
  surveyStepPower.hidden = true;
  surveyStepLight.hidden = true;
  submitSurveyBtn.hidden = true;
  surveyStatus.textContent = '';
  surveyStatus.className = 'form-status';
  surveyModal.hidden = false;
}

function closeSurveyModal() {
  surveyModal.hidden = true;
}

downloadCsvBtn.addEventListener('click', () => {
  if (!lastOutputCsv) return;
  try {
    const blob = new Blob([lastOutputCsv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'cleaned-export.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    trackEvent('csv_downloaded');
    setTimeout(maybeShowSurveyOnce, 650);
  } catch {
    warningsBox.hidden = false;
    warningsBox.textContent = 'Export failed in this browser. Try Copy CSV instead.';
    trackEvent('export_failed', { error_code: 'export_blob_error' });
  }
});

copyCsvBtn.addEventListener('click', async () => {
  if (!lastOutputCsv) return;
  try {
    await navigator.clipboard.writeText(lastOutputCsv);
    const prev = copyCsvBtn.textContent;
    copyCsvBtn.textContent = 'Copied';
    setTimeout(() => { copyCsvBtn.textContent = prev; }, 1400);
    trackEvent('csv_copied');
    setTimeout(maybeShowSurveyOnce, 650);
  } catch {
    warningsBox.hidden = false;
    warningsBox.textContent = 'Clipboard permission denied. Use Download clean CSV instead.';
    trackEvent('export_failed', { error_code: 'clipboard_denied' });
  }
});

// Adaptive survey modal bindings (max once per session, fully skippable)
el('closeSurveyBtn').addEventListener('click', closeSurveyModal);
el('skipSurveyBtn').addEventListener('click', closeSurveyModal);
surveyModal.addEventListener('click', (e) => {
  if (e.target === surveyModal) closeSurveyModal();
});

document.querySelectorAll('.freq-option').forEach((btn) => {
  btn.addEventListener('click', () => {
    selectedSurveyFreq = btn.getAttribute('data-freq') || '';
    document.querySelectorAll('.freq-option').forEach((b) => b.classList.toggle('selected', b === btn));
    const isPower = selectedSurveyFreq === 'daily' || selectedSurveyFreq === 'weekly';
    surveyStepFreq.hidden = true;
    surveyStepPower.hidden = !isPower;
    surveyStepLight.hidden = isPower;
    submitSurveyBtn.hidden = false;
  });
});

document.querySelectorAll('.survey-price-opt').forEach((btn) => {
  btn.addEventListener('click', () => {
    selectedSurveyPrice = btn.getAttribute('data-sprice') || '';
    document.querySelectorAll('.survey-price-opt').forEach((b) => b.classList.toggle('selected', b === btn));
  });
});

surveyForm.addEventListener('submit', (e) => {
  e.preventDefault();
  if (!selectedSurveyFreq) {
    closeSurveyModal();
    return;
  }
  const isPower = selectedSurveyFreq === 'daily' || selectedSurveyFreq === 'weekly';
  const painPoints = isPower
    ? [...document.querySelectorAll('input[name="pain"]:checked')].map((c) => c.value)
    : [];
  const comment = (isPower ? el('surveyPowerComment').value : el('surveyLightComment').value).trim().slice(0, 200);
  const payload = {
    frequency: selectedSurveyFreq,
    pain_points: painPoints,
    expected_price: isPower ? selectedSurveyPrice : '',
    comment,
    session_id: SESSION_ID,
  };

  submitSurveyBtn.disabled = true;
  sendBestEffort('/api/feedback', payload);
  surveyStatus.textContent = 'Thanks for the quick feedback!';
  surveyStatus.className = 'form-status ok';
  setTimeout(() => {
    submitSurveyBtn.disabled = false;
    closeSurveyModal();
  }, 700);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !surveyModal.hidden) {
    closeSurveyModal();
  }
});
