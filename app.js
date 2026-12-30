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
let detectedEncodingLabel = '';
let detectedEncodingNote = '';

// 2. UI flow & locks
let uiState = 'empty'; // 'empty' | 'completed'
let activeView = 'cleaned'; // 'cleaned' | 'raw'
let isProcessing = false;

// 3. Last applied rules & corresponding result (preview + download always reflect these)
let appliedOptions = null;
let appliedResult = null;
let lastOutputCsv = '';

// 4. Survey state (v8.1)
const SURVEY_STORAGE_KEY = 'sheettidy_survey_status';
let surveyShownThisSession = false;
let surveyTimerId = null;
let selectedSurveyFreq = '';
let selectedSurveyWorkaround = '';
let selectedSurveyFeature = '';
let selectedSurveyPrice = '';

const el = (id) => document.getElementById(id);

const fileInput = el('fileInput');
const dropzone = el('dropzone');
const globalAlert = el('globalAlert');
const stateEmpty = el('stateEmpty');
const stateCompleted = el('stateCompleted');

const completedRulesDrawer = el('completedRulesDrawer');
const appliedRulesSummary = el('appliedRulesSummary');
const quickDelimiterSelect = el('quickDelimiterSelect');
const delimiterSelect = el('delimiterSelect');
const encodingNoticeBox = el('encodingNoticeBox');
const warningsBox = el('warningsBox');
const exportFeedback = el('exportFeedback');
const changesDetailsBox = el('changesDetailsBox');
const changesSummaryText = el('changesSummaryText');
const issuesList = el('issuesList');
const previewContainer = el('previewContainer');
const previewSummary = el('previewSummary');
const runTiming = el('runTiming');
const downloadCsvBtn = el('downloadCsvBtn');
const copyCsvBtn = el('copyCsvBtn');

const surveyCard = el('surveyCard');
const surveyForm = el('surveyForm');
const surveyStepFreq = el('surveyStepFreq');
const surveyBranchShared = el('surveyBranchShared');
const surveyBranchPower = el('surveyBranchPower');
const painOtherCheckbox = el('painOtherCheckbox');
const painOtherWrap = el('painOtherWrap');
const painOtherInput = el('painOtherInput');
const featureOtherWrap = el('featureOtherWrap');
const featureOtherInput = el('featureOtherInput');
const submitSurveyBtn = el('submitSurveyBtn');
const surveyStatus = el('surveyStatus');

// Best-effort fire-and-forget sender: uses fetch(..., { keepalive: true, credentials: 'omit' })
// so cross-origin telemetry works cleanly without cookies or credentialed CORS preflight issues.
function sendBestEffort(endpoint, payload) {
  if (!API_BASE) return;
  if (window.location.protocol === 'https:' && API_BASE.startsWith('http://')) {
    console.warn('SheetTidy: Skipped telemetry POST (Mixed Content: HTTPS page cannot call HTTP API).');
    return;
  }

  const url = `${API_BASE}${endpoint}`;
  const bodyStr = JSON.stringify(payload);

  try {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 3500) : null;
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: bodyStr,
      keepalive: true,
      credentials: 'omit',
      signal: controller ? controller.signal : undefined,
    })
      .catch(() => {})
      .finally(() => {
        if (timer) clearTimeout(timer);
      });
    return;
  } catch {
    // fallback below
  }

  try {
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      const blob = new Blob([bodyStr], { type: 'text/plain;charset=UTF-8' });
      navigator.sendBeacon(url, blob);
    }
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
  if (typeof globalAlert.scrollIntoView === 'function') {
    globalAlert.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

function setUIState(nextState) {
  uiState = nextState;
  stateEmpty.hidden = nextState !== 'empty';
  stateCompleted.hidden = nextState !== 'completed';

  const order = ['empty', 'completed'];
  const activeIdx = order.indexOf(nextState);
  document.querySelectorAll('#stepTrail .step-item').forEach((item) => {
    const idx = order.indexOf(item.getAttribute('data-step'));
    item.classList.toggle('active', idx === activeIdx);
    item.classList.toggle('done', idx < activeIdx);
  });
}

function goHome() {
  if (isProcessing) return;
  clearSurveyTimer();
  rawInputText = '';
  sourceKind = 'none';
  currentFileTitle = '';
  currentFileSizeLabel = '';
  detectedEncodingLabel = '';
  detectedEncodingNote = '';
  appliedOptions = null;
  appliedResult = null;
  lastOutputCsv = '';
  activeView = 'cleaned';
  updateTabs();
  setGlobalError('');
  encodingNoticeBox.hidden = true;
  encodingNoticeBox.textContent = '';
  warningsBox.hidden = true;
  warningsBox.textContent = '';
  exportFeedback.hidden = true;
  exportFeedback.textContent = '';
  changesDetailsBox.open = false;
  surveyCard.hidden = true;
  downloadCsvBtn.disabled = true;
  copyCsvBtn.disabled = true;
  setUIState('empty');
  window.scrollTo({ top: 0, behavior: 'smooth' });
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

// 100% safe DOM table rendering using textContent ONLY (never innerHTML!)
function renderTableInto(container, headers, rows) {
  container.textContent = '';

  if (!headers.length && !rows.length) {
    const empty = document.createElement('div');
    empty.className = 'table-empty';
    empty.textContent = 'No rows detected. Try changing the Separator dropdown or uploading a non-empty CSV file.';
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

function looksLikeSpreadsheetMarkup(text) {
  const head = text.replace(/^\uFEFF/, '').trimStart().slice(0, 500).toLowerCase();
  if (head.startsWith('<!doctype html') || head.startsWith('<html') || head.startsWith('<table')) {
    return true;
  }
  if (
    head.startsWith('<?xml') &&
    (head.includes('excel.sheet') ||
      head.includes('schemas-microsoft-com:office:spreadsheet') ||
      head.includes('<workbook'))
  ) {
    return true;
  }
  return false;
}

function decodeLegacyAnsi(bytes) {
  const cand1258 = new TextDecoder('windows-1258').decode(bytes);
  const validCombining = (cand1258.match(/[aeiouyâêôăơư][\u0300\u0301\u0303\u0309\u0323]/gi) || []).length;
  const misplacedCombining = (cand1258.match(/(?:^|[^aeiouyâêôăơư])[\u0300\u0301\u0303\u0309\u0323]/gi) || []).length;
  const vnUnique = (cand1258.match(/[ăĂđĐơƠưƯ₫]/g) || []).length;

  if (misplacedCombining === 0 && (validCombining > 0 || vnUnique > 0)) {
    return {
      text: cand1258.normalize('NFC'),
      encodingLabel: 'Windows-1258',
    };
  }
  return {
    text: new TextDecoder('windows-1252').decode(bytes),
    encodingLabel: 'Windows-1252',
  };
}

function decodeUploadedBytes(bytes, fileName = '') {
  if (!bytes || bytes.length === 0) {
    return {
      ok: false,
      error: 'This file is empty (0 bytes). Please choose a non-empty CSV, TSV, or TXT file.',
    };
  }

  const excelBinaryTip =
    'This looks like an Excel workbook (.xlsx / .xls), which cannot be cleaned directly as plain text. In Excel, choose File → Save As → CSV UTF-8 (Comma delimited) (.csv) — or CSV (.csv) — and upload that exported file.';

  // ZIP-based spreadsheets (.xlsx, .xlsm, .xlsb, .ods, .numbers)
  const isZip =
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x01);
  if (isZip) {
    return { ok: false, error: excelBinaryTip };
  }

  // Legacy OLE2 Compound Binary (.xls 97-2003)
  const isOle2 =
    bytes.length >= 8 &&
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0 &&
    bytes[4] === 0xa1 &&
    bytes[5] === 0xb1 &&
    bytes[6] === 0x1a &&
    bytes[7] === 0xe1;
  if (isOle2) {
    return { ok: false, error: excelBinaryTip };
  }

  // PDF files
  const isPdf =
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d;
  if (isPdf) {
    return {
      ok: false,
      error: 'PDF files cannot be cleaned here. Export your table from Excel or Google Sheets as CSV (.csv) and upload it instead.',
    };
  }

  // UTF-16LE / UTF-16BE with BOM (common for Excel "Unicode Text (.txt)" and Mac CSV UTF-16 exports)
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    const body = bytes.subarray(2, bytes.length - ((bytes.length - 2) % 2));
    const text = new TextDecoder('utf-16le').decode(body);
    if (looksLikeSpreadsheetMarkup(text)) {
      return { ok: false, error: excelBinaryTip };
    }
    return {
      ok: true,
      text,
      encodingLabel: 'UTF-16LE',
      notice:
        'Detected UTF-16 encoding (common in Excel “Unicode Text” exports) and converted it to readable UTF-8 for preview and download.',
    };
  }

  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const body = bytes.subarray(2, bytes.length - ((bytes.length - 2) % 2));
    const text = new TextDecoder('utf-16be').decode(body);
    if (looksLikeSpreadsheetMarkup(text)) {
      return { ok: false, error: excelBinaryTip };
    }
    return {
      ok: true,
      text,
      encodingLabel: 'UTF-16BE',
      notice:
        'Detected UTF-16BE encoding and converted it to readable UTF-8 for preview and download.',
    };
  }

  // Heuristic UTF-16 without BOM
  const hasUtf8Bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  if (!hasUtf8Bom && bytes.length >= 8) {
    const sampleEnd = Math.min(bytes.length, 512) & ~1;
    let evenZeros = 0;
    let oddZeros = 0;
    const pairs = sampleEnd / 2;
    for (let i = 0; i < sampleEnd; i += 2) {
      if (bytes[i] === 0) evenZeros += 1;
      if (bytes[i + 1] === 0) oddZeros += 1;
    }
    if (pairs > 0 && oddZeros / pairs > 0.35 && evenZeros / pairs < 0.05) {
      const body = bytes.subarray(0, bytes.length - (bytes.length % 2));
      const text = new TextDecoder('utf-16le').decode(body);
      if (looksLikeSpreadsheetMarkup(text)) {
        return { ok: false, error: excelBinaryTip };
      }
      return {
        ok: true,
        text,
        encodingLabel: 'UTF-16LE',
        notice:
          'Detected UTF-16 encoding and converted it to readable UTF-8 for preview and download.',
      };
    }
    if (pairs > 0 && evenZeros / pairs > 0.35 && oddZeros / pairs < 0.05) {
      const body = bytes.subarray(0, bytes.length - (bytes.length % 2));
      const text = new TextDecoder('utf-16be').decode(body);
      if (looksLikeSpreadsheetMarkup(text)) {
        return { ok: false, error: excelBinaryTip };
      }
      return {
        ok: true,
        text,
        encodingLabel: 'UTF-16BE',
        notice:
          'Detected UTF-16BE encoding and converted it to readable UTF-8 for preview and download.',
      };
    }
  }

  // Binary control-byte guard (after ruling out UTF-16)
  const checkSample = bytes.subarray(0, Math.min(bytes.length, 2048));
  let hasNull = false;
  let ctrlCount = 0;
  for (let i = 0; i < checkSample.length; i++) {
    const b = checkSample[i];
    if (b === 0) {
      hasNull = true;
      ctrlCount += 1;
    } else if (b < 0x09 || (b >= 0x0e && b <= 0x1f)) {
      ctrlCount += 1;
    }
  }
  const hasBinaryExt = /\.(xlsx|xlsm|xlsb|xls|ods|numbers|pdf|zip)$/i.test(fileName);
  if ((hasBinaryExt && (hasNull || ctrlCount > 2)) || hasNull || ctrlCount / checkSample.length > 0.03) {
    return {
      ok: false,
      error: hasBinaryExt
        ? excelBinaryTip
        : 'This appears to be a binary file rather than plain CSV/TSV text. If it came from Excel, choose File → Save As → CSV UTF-8 (.csv) and upload the exported file.',
    };
  }

  // Strict UTF-8 first (preserving BOM so csv-engine records hadBom cleanly)
  try {
    const utf8Text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (looksLikeSpreadsheetMarkup(utf8Text)) {
      return { ok: false, error: excelBinaryTip };
    }
    return {
      ok: true,
      text: utf8Text,
      encodingLabel: '',
      notice: '',
    };
  } catch {
    // Non-UTF-8 bytes (e.g. Excel "CSV (Comma delimited)" Windows ANSI export)
    const legacy = decodeLegacyAnsi(bytes);
    if (looksLikeSpreadsheetMarkup(legacy.text)) {
      return { ok: false, error: excelBinaryTip };
    }
    return {
      ok: true,
      text: legacy.text,
      encodingLabel: legacy.encodingLabel,
      notice: `Detected legacy Excel encoding (${legacy.encodingLabel}) and converted accented characters to UTF-8 automatically. Your download will be saved as standard UTF-8 CSV.`,
    };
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

function renderChangesDetails(s) {
  issuesList.textContent = '';
  const items = [];

  if (detectedEncodingLabel) {
    items.push({
      title: `Converted legacy Excel encoding (${detectedEncodingLabel}) to UTF-8`,
      detail: 'Accented characters were decoded automatically and will export as clean UTF-8 CSV.',
    });
  }
  if (s.hadBom) {
    items.push({
      title: 'Removed hidden encoding marker (BOM) from start of file',
      detail: 'Keeps the first column header clean while allowing optional UTF-8 BOM on export.',
    });
  }
  if (s.emptyRowsRemoved > 0 || s.emptyColsRemoved > 0) {
    const parts = [];
    if (s.emptyRowsRemoved > 0) parts.push(plural(s.emptyRowsRemoved, 'blank row'));
    if (s.emptyColsRemoved > 0) parts.push(plural(s.emptyColsRemoved, 'blank column'));
    items.push({
      title: `Removed ${parts.join(' and ')}`,
      detail: 'Completely empty rows and columns were cleared out.',
    });
  }
  if (s.duplicateRowsRemoved > 0) {
    items.push({
      title: `Dropped ${plural(s.duplicateRowsRemoved, 'duplicate row')}`,
      detail: 'Kept the first occurrence and removed repeated rows.',
    });
  }
  if (s.newlinesFlattened > 0) {
    items.push({
      title: `Flattened line breaks inside ${plural(s.newlinesFlattened, 'cell')}`,
      detail: 'Prevents multi-line notes from splitting into broken spreadsheet rows.',
    });
  }
  if (s.cellsTrimmed > 0) {
    items.push({
      title: `Trimmed extra spacing in ${plural(s.cellsTrimmed, 'cell')}`,
      detail: 'Cleaned up leading, trailing, and repeated internal spaces.',
    });
  }
  if (s.headersRenamed > 0) {
    items.push({
      title: `Standardized ${plural(s.headersRenamed, 'column header')}`,
      detail: 'Applied your selected column name style and resolved duplicate/blank names.',
    });
  }
  if (s.formulasGuarded > 0) {
    const verb = s.formulasGuarded === 1 ? 'starts' : 'start';
    items.push({
      title: `Protected ${plural(s.formulasGuarded, 'cell')} that ${verb} with =, +, -, or @`,
      detail: "Added a leading ' prefix so Excel treats text and phone numbers safely instead of running them as formulas.",
      tone: 'warn',
    });
  }
  if (s.datesNormalized > 0) {
    items.push({
      title: `Standardized ${plural(s.datesNormalized, 'unambiguous date')} to YYYY-MM-DD`,
      detail: 'Left ambiguous dates untouched to avoid swapping day and month.',
    });
  }
  if (s.numbersCleaned > 0) {
    items.push({
      title: `Simplified ${plural(s.numbersCleaned, 'currency value')}`,
      detail: 'Removed currency symbols and thousand commas for numeric formulas.',
    });
  }

  if (items.length === 0) {
    changesSummaryText.textContent = 'What changed (no messy issues detected — file already clean)';
    issuesList.appendChild(
      createIssueRow(
        'No changes needed under the active rules',
        'Toggle any rule on the left if you want to adjust headers, dates, or currency.',
        'clean'
      )
    );
  } else {
    const summaryParts = [plural(items.length, 'adjustment')];
    if (s.formulasGuarded > 0) {
      summaryParts.push(`${plural(s.formulasGuarded, 'cell')} protected with ' for Excel`);
    }
    changesSummaryText.textContent = `What changed (${summaryParts.join(' · ')})`;
    for (const item of items) {
      issuesList.appendChild(createIssueRow(item.title, item.detail, item.tone || 'normal'));
    }
  }
}

function renderCompletedPreview() {
  if (!appliedResult || !appliedOptions) return;

  const s = appliedResult.stats;
  el('statRows').textContent = `${s.inputRows.toLocaleString()} → ${s.outputRows.toLocaleString()}`;
  el('statEmpty').textContent = `${plural(s.emptyRowsRemoved, 'row')} · ${plural(s.emptyColsRemoved, 'col')}`;
  el('statDupes').textContent = String(s.duplicateRowsRemoved.toLocaleString());
  el('statFixed').textContent = `${plural(s.cellsTrimmed, 'cell')} · ${s.formulasGuarded.toLocaleString()} guarded`;

  const fileParts = [currentFileTitle];
  if (currentFileSizeLabel) fileParts.push(currentFileSizeLabel);
  if (detectedEncodingLabel) fileParts.push(`Converted from ${detectedEncodingLabel}`);
  fileParts.push(`${plural(s.inputRows, 'row')} → ${plural(s.outputRows, 'clean row')} (${plural(s.outputCols, 'column')})`);
  el('completedLead').textContent = fileParts.join(' · ');

  appliedRulesSummary.textContent = formatAppliedRulesSummary(appliedOptions);
  runTiming.textContent = `${formatDelimiterLabel(s.detectedDelimiter)}${detectedEncodingLabel ? ` · ${detectedEncodingLabel} → UTF-8` : ''}${s.hadBom ? ' · BOM stripped' : ''} · ${s.durationMs}ms`;

  if (detectedEncodingNote) {
    encodingNoticeBox.hidden = false;
    encodingNoticeBox.textContent = detectedEncodingNote;
  } else {
    encodingNoticeBox.hidden = true;
    encodingNoticeBox.textContent = '';
  }

  if (appliedResult.warnings.length > 0) {
    warningsBox.hidden = false;
    warningsBox.textContent = appliedResult.warnings.join(' ');
  } else {
    warningsBox.hidden = true;
    warningsBox.textContent = '';
  }

  renderChangesDetails(s);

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
}

function applyCleaningFromOriginal(emitEvent = false) {
  if (!rawInputText || isProcessing) return;
  isProcessing = true;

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
    setGlobalError('Could not apply those settings cleanly. Please check the Separator dropdown or verify the file is a valid CSV/TSV.');
    const code = err instanceof TypeError ? 'parse_error' : 'clean_error';
    trackEvent('clean_failed', { error_code: code });
  } finally {
    isProcessing = false;
  }
}

function loadSample() {
  if (isProcessing) return;
  clearSurveyTimer();
  rawInputText = SAMPLE_CSV;
  detectedEncodingLabel = '';
  detectedEncodingNote = '';
  appliedOptions = null;
  appliedResult = null;
  lastOutputCsv = '';
  completedRulesDrawer.open = true;
  changesDetailsBox.open = false;
  sourceKind = 'sample';
  currentFileTitle = 'Sample messy leads (.csv)';
  currentFileSizeLabel = 'Built-in example';
  activeView = 'cleaned';
  updateTabs();
  trackEvent('sample_loaded', { row_bucket: '1-100' });
  applyCleaningFromOriginal(true);
}

function handleFile(file) {
  if (!file || isProcessing) return;
  clearSurveyTimer();
  if (file.size > 25 * 1024 * 1024) {
    setGlobalError('File is larger than 25 MB. Split it into smaller chunks to keep browser memory responsive.');
    trackEvent('clean_failed', { error_code: 'file_too_large' });
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    const bytes = reader.result instanceof ArrayBuffer ? new Uint8Array(reader.result) : new Uint8Array();
    const decoded = decodeUploadedBytes(bytes, file.name);
    if (!decoded.ok) {
      setGlobalError(decoded.error);
      trackEvent('clean_failed', { error_code: 'parse_error' });
      return;
    }

    rawInputText = decoded.text;
    detectedEncodingLabel = decoded.encodingLabel || '';
    detectedEncodingNote = decoded.notice || '';
    appliedOptions = null;
    appliedResult = null;
    lastOutputCsv = '';
    completedRulesDrawer.open = true;
    changesDetailsBox.open = false;
    sourceKind = 'upload';
    currentFileTitle = 'Local CSV file';
    currentFileSizeLabel = `${(file.size / 1024).toFixed(1)} KB`;
    activeView = 'cleaned';
    updateTabs();
    trackEvent('file_loaded_local', { row_bucket: 'unknown' });
    applyCleaningFromOriginal(true);
  };
  reader.onerror = () => {
    setGlobalError('Could not read that file in the browser. Please verify it is a plain text CSV/TSV file.');
    trackEvent('clean_failed', { error_code: 'file_read_error' });
  };
  reader.readAsArrayBuffer(file);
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
el('backHomeBtn').addEventListener('click', goHome);

el('brandHomeLink').addEventListener('click', (e) => {
  if (uiState !== 'empty') {
    e.preventDefault();
    goHome();
  }
});
el('navCleanerLink').addEventListener('click', (e) => {
  if (uiState !== 'empty') {
    e.preventDefault();
    goHome();
  }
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

// Two-way sync between Quick Separator in table toolbar and Advanced delimiterSelect
quickDelimiterSelect.addEventListener('change', () => {
  delimiterSelect.value = quickDelimiterSelect.value;
  if (uiState === 'completed') {
    applyCleaningFromOriginal(false);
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
    if (uiState === 'completed') {
      // Immediately re-run from immutable original rawInputText (no auto-download)
      applyCleaningFromOriginal(false);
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

function getSurveyStatus() {
  try {
    const val = window.localStorage.getItem(SURVEY_STORAGE_KEY);
    return val === 'completed' || val === 'dismissed' ? val : '';
  } catch {
    return '';
  }
}

function setSurveyStatus(status) {
  if (status !== 'completed' && status !== 'dismissed') return;
  try {
    window.localStorage.setItem(SURVEY_STORAGE_KEY, status);
  } catch {
    // non-fatal if storage is blocked
  }
}

function clearSurveyTimer() {
  if (surveyTimerId !== null) {
    clearTimeout(surveyTimerId);
    surveyTimerId = null;
  }
}

function resetSurveyFormUI() {
  selectedSurveyFreq = '';
  selectedSurveyWorkaround = '';
  selectedSurveyFeature = '';
  selectedSurveyPrice = '';
  surveyForm.reset();
  document.querySelectorAll('.freq-option, .workaround-option, .feature-option, .survey-price-opt').forEach((b) => {
    b.classList.remove('selected');
    b.setAttribute('aria-pressed', 'false');
  });
  surveyStepFreq.hidden = false;
  surveyBranchShared.hidden = true;
  surveyBranchPower.hidden = true;
  painOtherWrap.hidden = true;
  painOtherInput.value = '';
  featureOtherWrap.hidden = true;
  featureOtherInput.value = '';
  submitSurveyBtn.hidden = true;
  submitSurveyBtn.disabled = false;
  surveyStatus.textContent = '';
  surveyStatus.className = 'form-status';
}

function showInlineSurveyOnce() {
  surveyTimerId = null;
  if (surveyShownThisSession) return;
  if (uiState !== 'completed' || stateCompleted.hidden) return;
  if (getSurveyStatus()) return;

  resetSurveyFormUI();
  surveyCard.hidden = false;

  // Verify the inline card actually rendered cleanly before emitting 'survey_shown' (max once per session)
  const isRendered =
    !surveyCard.hidden &&
    !stateCompleted.hidden &&
    typeof surveyCard.getClientRects === 'function' &&
    surveyCard.getClientRects().length > 0;
  if (isRendered) {
    surveyShownThisSession = true;
    trackEvent('survey_shown');
  }
}

function scheduleSurveyOnce() {
  if (surveyShownThisSession || surveyTimerId !== null) return;
  if (getSurveyStatus()) return;
  surveyTimerId = setTimeout(showInlineSurveyOnce, 1500);
}

function dismissSurvey() {
  clearSurveyTimer();
  setSurveyStatus('dismissed');
  surveyCard.hidden = true;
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
    scheduleSurveyOnce();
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
    scheduleSurveyOnce();
  } catch {
    setGlobalError('Clipboard permission denied. Use Download clean CSV instead.');
    trackEvent('export_failed', { error_code: 'clipboard_denied' });
  }
});

// Inline survey card bindings (explicit Skip/× or Submit only — no Escape/click-outside dismissal)
el('closeSurveyBtn').addEventListener('click', dismissSurvey);
el('skipSurveyBtn').addEventListener('click', dismissSurvey);

document.querySelectorAll('.freq-option').forEach((btn) => {
  btn.addEventListener('click', () => {
    selectedSurveyFreq = btn.getAttribute('data-freq') || '';
    document.querySelectorAll('.freq-option').forEach((b) => {
      const active = b === btn;
      b.classList.toggle('selected', active);
      b.setAttribute('aria-pressed', String(active));
    });
    const isPower = selectedSurveyFreq === 'daily' || selectedSurveyFreq === 'weekly';
    surveyBranchShared.hidden = false;
    surveyBranchPower.hidden = !isPower;
    submitSurveyBtn.hidden = false;
  });
});

painOtherCheckbox.addEventListener('change', () => {
  const checked = painOtherCheckbox.checked;
  painOtherWrap.hidden = !checked;
  if (!checked) {
    painOtherInput.value = '';
  }
});

document.querySelectorAll('.workaround-option').forEach((btn) => {
  btn.addEventListener('click', () => {
    const val = btn.getAttribute('data-workaround') || '';
    selectedSurveyWorkaround = selectedSurveyWorkaround === val ? '' : val;
    document.querySelectorAll('.workaround-option').forEach((b) => {
      const active = (b.getAttribute('data-workaround') || '') === selectedSurveyWorkaround && selectedSurveyWorkaround !== '';
      b.classList.toggle('selected', active);
      b.setAttribute('aria-pressed', String(active));
    });
  });
});

document.querySelectorAll('.feature-option').forEach((btn) => {
  btn.addEventListener('click', () => {
    const val = btn.getAttribute('data-feature') || '';
    selectedSurveyFeature = selectedSurveyFeature === val ? '' : val;
    document.querySelectorAll('.feature-option').forEach((b) => {
      const active = (b.getAttribute('data-feature') || '') === selectedSurveyFeature && selectedSurveyFeature !== '';
      b.classList.toggle('selected', active);
      b.setAttribute('aria-pressed', String(active));
    });
    const isOther = selectedSurveyFeature === 'other';
    featureOtherWrap.hidden = !isOther;
    if (!isOther) {
      featureOtherInput.value = '';
    }
  });
});

document.querySelectorAll('.survey-price-opt').forEach((btn) => {
  btn.addEventListener('click', () => {
    const val = btn.getAttribute('data-sprice') || '';
    selectedSurveyPrice = selectedSurveyPrice === val ? '' : val;
    document.querySelectorAll('.survey-price-opt').forEach((b) => {
      const active = (b.getAttribute('data-sprice') || '') === selectedSurveyPrice && selectedSurveyPrice !== '';
      b.classList.toggle('selected', active);
      b.setAttribute('aria-pressed', String(active));
    });
  });
});

surveyForm.addEventListener('submit', (e) => {
  e.preventDefault();
  if (!selectedSurveyFreq) return;

  const isPower = selectedSurveyFreq === 'daily' || selectedSurveyFreq === 'weekly';
  const painPoints = [...document.querySelectorAll('input[name="pain"]:checked')].map((c) => c.value);
  const painPointOther = painPoints.includes('other') ? painOtherInput.value.trim().slice(0, 120) : '';
  const featurePriority = isPower ? selectedSurveyFeature : '';
  const featureOther = isPower && featurePriority === 'other' ? featureOtherInput.value.trim().slice(0, 120) : '';
  const expectedPrice = isPower ? selectedSurveyPrice : '';

  const payload = {
    frequency: selectedSurveyFreq,
    pain_points: painPoints,
    pain_point_other: painPointOther,
    current_workaround: selectedSurveyWorkaround,
    feature_priority: featurePriority,
    feature_other: featureOther,
    expected_price: expectedPrice,
    comment: '',
    session_id: SESSION_ID,
  };

  submitSurveyBtn.disabled = true;
  setSurveyStatus('completed');
  sendBestEffort('/api/feedback', payload);
  surveyStatus.textContent = 'Thanks — your feedback was saved.';
  surveyStatus.className = 'form-status ok';
  setTimeout(() => {
    submitSurveyBtn.disabled = false;
    surveyCard.hidden = true;
  }, 700);
});

setUIState('empty');
