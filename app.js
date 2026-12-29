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

// Separate state domains for strict data integrity:
// 1. Original file input (immutable for the loaded file)
let rawInputText = '';
let sourceKind = 'none'; // 'sample' | 'upload'
let currentFileTitle = '';
let currentFileSizeLabel = '';

// 2. UI flow & locks
let uiState = 'empty'; // 'empty' | 'uploaded' | 'review' | 'completed'
let activeView = 'cleaned'; // 'cleaned' | 'raw'
let isProcessing = false;

// 3. Last applied rules & corresponding result (preview + download always reflect these)
let appliedOptions = null;
let appliedResult = null;
let lastOutputCsv = '';

// 4. Survey state
let surveyShownThisSession = false;
let selectedSurveyFreq = '';
let selectedSurveyPrice = '';

const el = (id) => document.getElementById(id);

const fileInput = el('fileInput');
const dropzone = el('dropzone');
const globalAlert = el('globalAlert');
const stateEmpty = el('stateEmpty');
const stateUploaded = el('stateUploaded');
const stateReview = el('stateReview');
const stateCompleted = el('stateCompleted');

const rulesFormBody = el('rulesFormBody');
const reviewRulesSlot = el('reviewRulesSlot');
const completedRulesSlot = el('completedRulesSlot');
const completedRulesDrawer = el('completedRulesDrawer');
const appliedRulesSummary = el('appliedRulesSummary');
const unsavedRulesIndicator = el('unsavedRulesIndicator');
const rulesDirtyHint = el('rulesDirtyHint');
const applyRulesBtn = el('applyRulesBtn');
const resetRulesBtn = el('resetRulesBtn');
const staleResultNotice = el('staleResultNotice');

const quickDelimiterSelect = el('quickDelimiterSelect');
const delimiterSelect = el('delimiterSelect');
const uploadedPreviewContainer = el('uploadedPreviewContainer');
const uploadedPreviewSummary = el('uploadedPreviewSummary');
const reviewWarningsBox = el('reviewWarningsBox');
const issuesList = el('issuesList');
const previewContainer = el('previewContainer');
const previewSummary = el('previewSummary');
const runTiming = el('runTiming');
const warningsBox = el('warningsBox');
const exportFeedback = el('exportFeedback');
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

function formatDelimiterLabel(delim) {
  if (delim === ',') return 'Comma (,)';
  if (delim === ';') return 'Semicolon (;)';
  if (delim === '\t') return 'Tab';
  if (delim === '|') return 'Pipe (|)';
  return delim || 'Comma (,)';
}

function plural(count, singular, pluralWord = `${singular}s`) {
  return `${count.toLocaleString()} ${count === 1 ? singular : pluralWord}`;
}

function setGlobalError(message) {
  if (!message) {
    globalAlert.hidden = true;
    globalAlert.textContent = '';
    return;
  }
  globalAlert.hidden = false;
  globalAlert.textContent = message;
}

function setUIState(nextState) {
  uiState = nextState;
  stateEmpty.hidden = nextState !== 'empty';
  stateUploaded.hidden = nextState !== 'uploaded';
  stateReview.hidden = nextState !== 'review';
  stateCompleted.hidden = nextState !== 'completed';

  // Keep the single shared #rulesFormBody mounted in the active rules container
  if (nextState === 'completed') {
    if (rulesFormBody.parentElement !== completedRulesSlot) {
      completedRulesSlot.appendChild(rulesFormBody);
    }
  } else if (rulesFormBody.parentElement !== reviewRulesSlot) {
    reviewRulesSlot.appendChild(rulesFormBody);
  }

  const order = ['empty', 'uploaded', 'review', 'completed'];
  const activeIdx = order.indexOf(nextState);
  document.querySelectorAll('#stepTrail .step-item').forEach((item) => {
    const idx = order.indexOf(item.getAttribute('data-step'));
    item.classList.toggle('active', idx === activeIdx);
    item.classList.toggle('done', idx < activeIdx);
  });
}

function readOptions() {
  return {
    delimiter: delimiterSelect.value,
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

function writeOptions(opts) {
  if (!opts) return;
  delimiterSelect.value = opts.delimiter;
  quickDelimiterSelect.value = opts.delimiter;
  el('headerModeSelect').value = opts.headerMode;
  el('optHasHeader').checked = Boolean(opts.hasHeader);
  el('optTrim').checked = Boolean(opts.trimWhitespace);
  el('optNewlines').checked = Boolean(opts.replaceNewlinesInCells);
  el('optEmptyRows').checked = Boolean(opts.removeEmptyRows);
  el('optEmptyCols').checked = Boolean(opts.removeEmptyCols);
  el('optDedupHeaders').checked = Boolean(opts.deduplicateHeaders);
  el('optDedupRows').checked = Boolean(opts.deduplicateRows);
  el('optDedupCI').checked = Boolean(opts.dedupCaseInsensitive);
  el('optNormalizeDates').checked = Boolean(opts.normalizeDates);
  el('optCleanCurrency').checked = Boolean(opts.cleanCurrency);
  el('optFormulaGuard').checked = Boolean(opts.formulaGuard);
  el('optExportBom').checked = Boolean(opts.addBomOnExport);
}

function areOptionsEqual(a, b) {
  if (!a || !b) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const k of keys) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

function formatAppliedRulesSummary(opts) {
  if (!opts) return '—';
  const parts = [];
  if (opts.headerMode === 'snake_case') parts.push('snake_case headers');
  else if (opts.headerMode === 'title') parts.push('Title Case headers');
  else parts.push('Original headers');

  if (opts.trimWhitespace) parts.push('Spaces trimmed');
  if (opts.replaceNewlinesInCells) parts.push('Line breaks flattened');
  if (opts.removeEmptyRows || opts.removeEmptyCols) {
    if (opts.removeEmptyRows && opts.removeEmptyCols) parts.push('Blanks removed');
    else if (opts.removeEmptyRows) parts.push('Blank rows removed');
    else parts.push('Blank columns removed');
  }
  if (opts.deduplicateRows) {
    parts.push(opts.dedupCaseInsensitive ? 'Duplicates dropped (case-insensitive)' : 'Duplicates dropped');
  }
  if (opts.normalizeDates) parts.push('Dates normalized');
  if (opts.cleanCurrency) parts.push('Currency stripped');
  if (opts.formulaGuard) parts.push('Excel protected');
  return parts.join(' · ');
}

function syncDirtyState() {
  if (uiState !== 'completed' || !appliedOptions) return;
  const draft = readOptions();
  const isDirty = !areOptionsEqual(draft, appliedOptions);

  unsavedRulesIndicator.hidden = !isDirty;
  staleResultNotice.hidden = !isDirty;
  resetRulesBtn.hidden = !isDirty;
  applyRulesBtn.disabled = !isDirty || isProcessing;
  rulesDirtyHint.classList.toggle('is-dirty', isDirty);
  rulesDirtyHint.textContent = isDirty
    ? 'Settings modified — click Apply changes to refresh your preview and download from the original file.'
    : 'Preview and download match these applied rules. Changes re-run from the original file.';
}

// 100% safe DOM table rendering using textContent ONLY (never innerHTML!)
function renderTableInto(container, headers, rows) {
  container.textContent = '';

  if (!headers.length && !rows.length) {
    const empty = document.createElement('div');
    empty.className = 'table-empty';
    empty.textContent = 'No rows detected. Try changing the separator or uploading a non-empty CSV file.';
    container.appendChild(empty);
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
  container.appendChild(table);
}

function renderUploadedState() {
  if (!rawInputText || isProcessing) return;
  try {
    setGlobalError('');
    const parsed = parseCSV(rawInputText, delimiterSelect.value);
    const hasHeader = el('optHasHeader').checked;
    const rawHeaders =
      hasHeader && parsed.rows.length > 0
        ? parsed.rows[0]
        : Array.from({ length: parsed.rows[0]?.length || 0 }, (_, i) => `Column ${i + 1}`);
    const rawData = hasHeader ? parsed.rows.slice(1) : parsed.rows;

    el('uploadedFileName').textContent = currentFileTitle;
    const parts = [
      plural(rawData.length, 'data row'),
      plural(rawHeaders.length, 'column'),
      formatDelimiterLabel(parsed.delimiter),
    ];
    if (currentFileSizeLabel) parts.push(currentFileSizeLabel);
    if (parsed.hadBom) parts.push('Hidden UTF-8 BOM detected');
    el('uploadedFileMeta').textContent = parts.join(' · ');

    renderTableInto(uploadedPreviewContainer, rawHeaders, rawData);
    uploadedPreviewSummary.textContent =
      rawData.length > PREVIEW_ROW_LIMIT
        ? `Showing first ${PREVIEW_ROW_LIMIT} of ${rawData.length.toLocaleString()} raw rows.`
        : `Showing all ${rawData.length.toLocaleString()} raw rows (${rawHeaders.length} columns).`;

    setUIState('uploaded');
  } catch {
    setGlobalError('Could not read this file as CSV/TSV. Please verify it is a plain text table file.');
    trackEvent('clean_failed', { error_code: 'parse_error' });
  }
}

function createIssueRow(title, detail, tone = 'normal') {
  const li = document.createElement('li');
  li.className = `issue-row${tone === 'warn' ? ' is-warn' : tone === 'clean' ? ' is-clean' : ''}`;

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'issue-icon');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');

  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  if (tone === 'warn') {
    path.setAttribute('d', 'M10 6v4m0 3.5h.01M3.5 16h13L10 3.5 3.5 16Z');
  } else {
    path.setAttribute('d', 'M4.5 10.2 8.2 14l7.3-7.6');
  }
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.6');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);

  const textWrap = document.createElement('div');
  textWrap.className = 'issue-text';
  const strong = document.createElement('strong');
  strong.textContent = title;
  textWrap.appendChild(strong);
  if (detail) {
    const span = document.createElement('span');
    span.textContent = detail;
    textWrap.appendChild(span);
  }

  li.append(svg, textWrap);
  return li;
}

function renderReviewState() {
  if (!rawInputText || isProcessing) return;
  try {
    setGlobalError('');
    const opts = readOptions();
    const res = cleanCSV(rawInputText, opts);
    const s = res.stats;

    el('reviewFileMeta').textContent = `${currentFileTitle} · ${plural(s.inputRows, 'row')} → ${plural(s.outputRows, 'clean row')} (${plural(s.outputCols, 'column')}) · ${formatDelimiterLabel(s.detectedDelimiter)}`;

    if (res.warnings.length > 0) {
      reviewWarningsBox.hidden = false;
      reviewWarningsBox.textContent = res.warnings.join(' ');
    } else {
      reviewWarningsBox.hidden = true;
      reviewWarningsBox.textContent = '';
    }

    issuesList.textContent = '';
    const items = [];

    if (s.hadBom) {
      items.push({
        title: 'Hidden encoding marker (BOM) at start of file',
        detail: 'Will be removed before parsing so the first column name stays clean.',
      });
    }
    if (s.emptyRowsRemoved > 0 || s.emptyColsRemoved > 0) {
      const parts = [];
      if (s.emptyRowsRemoved > 0) parts.push(plural(s.emptyRowsRemoved, 'blank row'));
      if (s.emptyColsRemoved > 0) parts.push(plural(s.emptyColsRemoved, 'blank column'));
      items.push({
        title: `${parts.join(' and ')} found`,
        detail: 'Completely empty rows and columns will be removed.',
      });
    }
    if (s.duplicateRowsRemoved > 0) {
      items.push({
        title: `${plural(s.duplicateRowsRemoved, 'duplicate row')} detected`,
        detail: 'Repeated rows will be dropped, keeping the first occurrence.',
      });
    }
    if (s.newlinesFlattened > 0) {
      items.push({
        title: `${plural(s.newlinesFlattened, 'cell')} with line breaks inside`,
        detail: 'Line breaks will be flattened so records stay on a single row.',
      });
    }
    if (s.cellsTrimmed > 0) {
      items.push({
        title: `${plural(s.cellsTrimmed, 'cell')} with extra spacing`,
        detail: 'Leading, trailing, and repeated spaces will be tidied.',
      });
    }
    if (s.headersRenamed > 0) {
      items.push({
        title: `${plural(s.headersRenamed, 'column header')} will be standardized`,
        detail: 'Tidies spacing and resolves any blank or duplicate column names.',
      });
    }
    if (s.formulasGuarded > 0) {
      const verb = s.formulasGuarded === 1 ? 'starts' : 'start';
      items.push({
        title: `${plural(s.formulasGuarded, 'cell')} ${verb} with =, +, -, or @`,
        detail: 'Will be prefixed safely so Excel does not evaluate text or phone numbers as formulas.',
        tone: 'warn',
      });
    }
    if (s.datesNormalized > 0) {
      items.push({
        title: `${plural(s.datesNormalized, 'unambiguous date')} can be standardized`,
        detail: 'Converted to YYYY-MM-DD while leaving ambiguous dates untouched.',
      });
    }
    if (s.numbersCleaned > 0) {
      items.push({
        title: `${plural(s.numbersCleaned, 'currency value')} can be simplified`,
        detail: 'Currency symbols and thousand commas removed for numeric use.',
      });
    }

    if (items.length === 0) {
      el('reviewFindingsLead').textContent = 'No major issues detected — your file already looks clean.';
      issuesList.appendChild(
        createIssueRow(
          'Ready to export as-is or apply formatting preferences',
          'Use the rules on the right if you want to standardize column names, dates, or currency.',
          'clean'
        )
      );
    } else {
      el('reviewFindingsLead').textContent = `${plural(items.length, 'item')} ready to clean across ${plural(s.inputRows, 'row')}. Nothing has been modified yet.`;
      for (const item of items) {
        issuesList.appendChild(createIssueRow(item.title, item.detail, item.tone || 'normal'));
      }
    }

    setUIState('review');
  } catch (err) {
    setGlobalError('Could not inspect this file. Check the separator or verify it is a plain UTF-8 CSV/TSV.');
    const code = err instanceof TypeError ? 'parse_error' : 'clean_error';
    trackEvent('clean_failed', { error_code: code });
  }
}

function renderCompletedPreview() {
  if (!appliedResult || !appliedOptions) return;

  const s = appliedResult.stats;
  el('statRows').textContent = `${s.inputRows.toLocaleString()} → ${s.outputRows.toLocaleString()}`;
  el('statEmpty').textContent = `${plural(s.emptyRowsRemoved, 'row')} · ${plural(s.emptyColsRemoved, 'col')}`;
  el('statDupes').textContent = String(s.duplicateRowsRemoved.toLocaleString());
  el('statFixed').textContent = `${plural(s.cellsTrimmed, 'cell')} · ${s.formulasGuarded.toLocaleString()} guarded`;

  const summaryBits = [`${plural(s.inputRows, 'row')} cleaned to ${plural(s.outputRows, 'row')} (${plural(s.outputCols, 'column')})`];
  if (s.emptyRowsRemoved + s.emptyColsRemoved > 0) {
    summaryBits.push(`${s.emptyRowsRemoved + s.emptyColsRemoved} blanks removed`);
  }
  if (s.duplicateRowsRemoved > 0) {
    summaryBits.push(`${plural(s.duplicateRowsRemoved, 'duplicate')} dropped`);
  }
  if (s.formulasGuarded > 0) {
    summaryBits.push(`${plural(s.formulasGuarded, 'cell')} protected for Excel`);
  }
  el('completedLead').textContent = summaryBits.join(' · ');

  appliedRulesSummary.textContent = formatAppliedRulesSummary(appliedOptions);
  runTiming.textContent = `${formatDelimiterLabel(s.detectedDelimiter)}${s.hadBom ? ' · BOM stripped' : ''} · ${s.durationMs}ms`;

  if (appliedResult.warnings.length > 0) {
    warningsBox.hidden = false;
    warningsBox.textContent = appliedResult.warnings.join(' ');
  } else {
    warningsBox.hidden = true;
    warningsBox.textContent = '';
  }

  if (activeView === 'cleaned') {
    renderTableInto(previewContainer, appliedResult.headers, appliedResult.rows);
    previewSummary.textContent =
      appliedResult.rows.length > PREVIEW_ROW_LIMIT
        ? `Showing first ${PREVIEW_ROW_LIMIT} of ${appliedResult.rows.length.toLocaleString()} cleaned rows. Download includes all rows.`
        : `Showing all ${appliedResult.rows.length.toLocaleString()} cleaned rows (${plural(appliedResult.headers.length, 'column')}).`;
  } else {
    const rawParsed = parseCSV(rawInputText, appliedOptions.delimiter);
    const rHeaders =
      appliedOptions.hasHeader && rawParsed.rows.length > 0
        ? rawParsed.rows[0]
        : Array.from({ length: rawParsed.rows[0]?.length || 0 }, (_, i) => `Column ${i + 1}`);
    const rData = appliedOptions.hasHeader ? rawParsed.rows.slice(1) : rawParsed.rows;
    renderTableInto(previewContainer, rHeaders, rData);
    previewSummary.textContent =
      rData.length > PREVIEW_ROW_LIMIT
        ? `Showing first ${PREVIEW_ROW_LIMIT} of ${rData.length.toLocaleString()} original rows.`
        : `Showing all ${rData.length.toLocaleString()} original rows.`;
  }

  downloadCsvBtn.disabled = lastOutputCsv.length === 0;
  copyCsvBtn.disabled = lastOutputCsv.length === 0;
  syncDirtyState();
}

function applyCleaningFromOriginal(emitEvent = false) {
  if (!rawInputText || isProcessing) return;
  isProcessing = true;
  applyRulesBtn.disabled = true;
  el('runCleanBtn').disabled = true;

  try {
    setGlobalError('');
    exportFeedback.hidden = true;
    exportFeedback.textContent = '';

    // CRITICAL: Always re-run cleaning from the immutable original rawInputText
    const nextOptions = readOptions();
    const nextResult = cleanCSV(rawInputText, nextOptions);

    // Commit state atomically only after cleanCSV succeeds
    appliedOptions = { ...nextOptions };
    appliedResult = nextResult;
    lastOutputCsv = nextResult.outputCsv;

    setUIState('completed');
    renderCompletedPreview();

    if (emitEvent) {
      trackEvent('clean_executed', { row_bucket: getRowBucket(nextResult.stats.inputRows) });
    }
  } catch (err) {
    // Keep previous valid result & rawInputText intact on processing error
    setGlobalError('Could not apply those settings cleanly. Your original file and previous valid result are still intact.');
    const code = err instanceof TypeError ? 'parse_error' : 'clean_error';
    trackEvent('clean_failed', { error_code: code });
  } finally {
    isProcessing = false;
    el('runCleanBtn').disabled = false;
    syncDirtyState();
  }
}

function loadSample() {
  if (isProcessing) return;
  rawInputText = SAMPLE_CSV;
  appliedOptions = null;
  appliedResult = null;
  lastOutputCsv = '';
  completedRulesDrawer.open = false;
  sourceKind = 'sample';
  currentFileTitle = 'Sample messy leads (.csv)';
  currentFileSizeLabel = 'Built-in example';
  activeView = 'cleaned';
  updateTabs();
  trackEvent('sample_loaded', { row_bucket: '1-100' });
  renderUploadedState();
}

function handleFile(file) {
  if (!file || isProcessing) return;
  if (file.size > 25 * 1024 * 1024) {
    setGlobalError('File is larger than 25 MB. Split it into smaller chunks to keep browser memory responsive.');
    trackEvent('clean_failed', { error_code: 'file_too_large' });
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    rawInputText = String(reader.result || '');
    appliedOptions = null;
    appliedResult = null;
    lastOutputCsv = '';
    completedRulesDrawer.open = false;
    sourceKind = 'upload';
    currentFileTitle = 'Local CSV file';
    currentFileSizeLabel = `${(file.size / 1024).toFixed(1)} KB`;
    activeView = 'cleaned';
    updateTabs();
    trackEvent('file_loaded_local', { row_bucket: 'unknown' });
    renderUploadedState();
  };
  reader.onerror = () => {
    setGlobalError('Could not read that file in the browser. Please verify it is a plain text CSV/TSV file.');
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

// Navigation & Upload bindings
document.querySelectorAll('[data-upload-trigger]').forEach((btn) => {
  btn.addEventListener('click', () => fileInput.click());
});
el('loadSampleBtn').addEventListener('click', loadSample);
el('inspectBtn').addEventListener('click', renderReviewState);
el('backToUploadedBtn').addEventListener('click', renderUploadedState);
el('runCleanBtn').addEventListener('click', () => {
  activeView = 'cleaned';
  updateTabs();
  completedRulesDrawer.open = false;
  applyCleaningFromOriginal(true);
});

applyRulesBtn.addEventListener('click', () => {
  activeView = 'cleaned';
  updateTabs();
  applyCleaningFromOriginal(true);
});

resetRulesBtn.addEventListener('click', () => {
  if (!appliedOptions || isProcessing) return;
  writeOptions(appliedOptions);
  syncDirtyState();
});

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

// Sync quick delimiter in Uploaded state with Advanced delimiterSelect
quickDelimiterSelect.addEventListener('change', () => {
  delimiterSelect.value = quickDelimiterSelect.value;
  if (uiState === 'uploaded') {
    renderUploadedState();
  } else if (uiState === 'completed') {
    syncDirtyState();
  }
});

delimiterSelect.addEventListener('change', () => {
  quickDelimiterSelect.value = delimiterSelect.value;
});

const controlIds = [
  'delimiterSelect', 'headerModeSelect', 'optHasHeader', 'optTrim', 'optNewlines',
  'optEmptyRows', 'optEmptyCols', 'optDedupHeaders', 'optDedupRows', 'optDedupCI',
  'optNormalizeDates', 'optCleanCurrency', 'optFormulaGuard', 'optExportBom',
];
for (const cid of controlIds) {
  el(cid).addEventListener('change', () => {
    if (uiState === 'review') {
      renderReviewState();
    } else if (uiState === 'completed') {
      // Do NOT auto-download or overwrite stale appliedResult until Apply changes is clicked
      syncDirtyState();
    }
  });
}

el('tabCleaned').addEventListener('click', () => {
  activeView = 'cleaned';
  updateTabs();
  renderCompletedPreview();
});
el('tabRaw').addEventListener('click', () => {
  activeView = 'raw';
  updateTabs();
  renderCompletedPreview();
});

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
    exportFeedback.hidden = false;
    exportFeedback.textContent = 'Downloaded cleaned-export.csv — ready to open in Excel or Google Sheets.';
    trackEvent('csv_downloaded');
    setTimeout(maybeShowSurveyOnce, 650);
  } catch {
    setGlobalError('Export failed in this browser. Try Copy CSV instead.');
    trackEvent('export_failed', { error_code: 'export_blob_error' });
  }
});

copyCsvBtn.addEventListener('click', async () => {
  if (!lastOutputCsv) return;
  try {
    await navigator.clipboard.writeText(lastOutputCsv);
    const prev = copyCsvBtn.textContent;
    copyCsvBtn.textContent = 'Copied';
    setTimeout(() => {
      copyCsvBtn.textContent = prev;
    }, 1400);
    trackEvent('csv_copied');
    setTimeout(maybeShowSurveyOnce, 650);
  } catch {
    setGlobalError('Clipboard permission denied. Use Download clean CSV instead.');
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

setUIState('empty');
