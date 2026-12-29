/**
 * SheetTidy CSV Engine — Zero-dependency, RFC 4180 + messy-world CSV parser & cleaner.
 * Works identically in browser ES modules and Node.js test runner.
 */

export const SAMPLE_CSV = `\uFEFF  Full Name  , Email ,Signup Date,Amount ($),,Notes,Email
"  Nguyen, An  ",an.nguyen@example.com,03/15/2026,"$1,250.50",,"  VIP lead\nFollow up next week  ",an.nguyen@example.com
"  Tran  Minh ",MINH@EXAMPLE.COM,2026/03/16,"$ 890.00",,"Asked for invoice",minh@example.com
,,,,,,
"  Nguyen, An  ",an.nguyen@example.com,03/15/2026,"$1,250.50",,"  VIP lead\nFollow up next week  ",an.nguyen@example.com
"Le Thi Hoa",hoa.le@example.vn,2026-03-17,"420",,"=cmd|' /C calc'!A0",hoa.le@example.vn
"  Pham   Duc",duc@acme.io,17-03-2026,"$2,100",,"Imported from ""old CRM""",duc@acme.io
"O'Brien, Sam",sam@example.org,03/18/2026,"$75.25",,"  Phone: +1 555-0100  ",
   ,   ,   ,   ,   ,   ,
"Đặng Hoàng",hoang@startup.vn,2026-03-19,"€1,500",,"Emoji 🚀 OK",hoang@startup.vn
"  Tran  Minh ",MINH@EXAMPLE.COM,2026/03/16,"$ 890.00",,"Asked for invoice",minh@example.com
"Kim, Ji-hoon",jihoon@example.kr,03/20/2026,"$ 310.00",,"Paid via Stripe",jihoon@example.kr
"Maria Garcia",maria@example.es,21/03/2026,"99.90",,"+1-555-2233",maria@example.es
`;

export function stripBom(text) {
  if (typeof text !== 'string') return { text: '', hadBom: false };
  if (text.charCodeAt(0) === 0xfeff) {
    return { text: text.slice(1), hadBom: true };
  }
  return { text, hadBom: false };
}

/**
 * Detect most likely CSV delimiter by scanning first ~20 non-empty lines outside quotes.
 */
export function detectDelimiter(rawText) {
  const candidates = [',', ';', '\t', '|'];
  const sample = rawText.slice(0, 65536);
  const lines = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < sample.length && lines.length < 20; i++) {
    const ch = sample[i];
    if (ch === '"') {
      if (inQuotes && sample[i + 1] === '"') { cur += '""'; i++; continue; }
      inQuotes = !inQuotes;
      cur += ch;
    } else if ((ch === '\n' || ch === '\r') && !inQuotes) {
      if (ch === '\r' && sample[i + 1] === '\n') i++;
      if (cur.trim().length > 0) lines.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim().length > 0 && lines.length < 20) lines.push(cur);
  if (lines.length === 0) return ',';

  let bestDelim = ',';
  let bestScore = -1;
  for (const delim of candidates) {
    const counts = lines.map((line) => {
      let c = 0;
      let q = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          if (q && line[i + 1] === '"') { i++; continue; }
          q = !q;
        } else if (ch === delim && !q) {
          c++;
        }
      }
      return c;
    });
    const nonZero = counts.filter((n) => n > 0);
    if (nonZero.length === 0) continue;
    const avg = nonZero.reduce((a, b) => a + b, 0) / counts.length;
    const freq = new Map();
    for (const n of nonZero) freq.set(n, (freq.get(n) || 0) + 1);
    const maxSame = Math.max(...freq.values());
    const consistency = maxSame / counts.length;
    const score = avg * (0.4 + consistency * 0.6);
    if (score > bestScore) {
      bestScore = score;
      bestDelim = delim;
    }
  }
  return bestDelim;
}

/**
 * Robust RFC 4180 parser with graceful handling for unclosed quotes and ragged rows.
 */
export function parseCSV(input, forcedDelimiter = 'auto') {
  if (typeof input !== 'string') {
    throw new TypeError('CSV input must be a string.');
  }
  const warnings = [];
  const { text, hadBom } = stripBom(input);
  if (text.length === 0) {
    return { rows: [], delimiter: ',', hadBom, warnings: ['Empty input'], unclosedQuote: false };
  }
  const delimiter = forcedDelimiter && forcedDelimiter !== 'auto' ? forcedDelimiter : detectDelimiter(text);

  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let fieldStart = true;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"' && fieldStart) {
      inQuotes = true;
      fieldStart = false;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
      fieldStart = true;
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      fieldStart = true;
    } else {
      field += ch;
      fieldStart = false;
    }
  }

  let unclosedQuote = false;
  if (inQuotes) {
    unclosedQuote = true;
    warnings.push('Detected an unclosed quote at end of file; closed gracefully.');
  }
  // Push final field/row if non-empty or if line had delimiters
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  // Normalize ragged rows to max column count (preserve data, never crash)
  let maxCols = 0;
  let raggedCount = 0;
  for (const r of rows) {
    if (r.length > maxCols) maxCols = r.length;
  }
  for (const r of rows) {
    if (r.length < maxCols) {
      raggedCount++;
      while (r.length < maxCols) r.push('');
    }
  }
  if (raggedCount > 0) {
    warnings.push(`Padded ${raggedCount} uneven row(s) to ${maxCols} columns.`);
  }

  return { rows, delimiter, hadBom, warnings, unclosedQuote };
}

function normalizeHeaderToken(raw, mode, idx) {
  let h = String(raw ?? '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!h) h = `column_${idx + 1}`;
  if (mode === 'snake_case') {
    h = h
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/Đ/g, 'D')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (!h) h = `column_${idx + 1}`;
  } else if (mode === 'title') {
    h = h
      .replace(/[_-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/\b\w/g, (c) => c.toUpperCase());
  }
  return h;
}

function tryNormalizeDate(val) {
  const s = val.trim();
  // YYYY/MM/DD or YYYY.MM.DD or YYYY-M-D
  let m = s.match(/^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})$/);
  if (m) {
    const [, y, mo, d] = m;
    const mi = Number(mo);
    const di = Number(d);
    if (mi >= 1 && mi <= 12 && di >= 1 && di <= 31) {
      return `${y}-${String(mi).padStart(2, '0')}-${String(di).padStart(2, '0')}`;
    }
  }
  // Unambiguous MM/DD/YYYY (day > 12) or DD/MM/YYYY (first > 12)
  m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    const y = m[3];
    if (a >= 1 && a <= 12 && b > 12 && b <= 31) {
      return `${y}-${String(a).padStart(2, '0')}-${String(b).padStart(2, '0')}`;
    }
    if (b >= 1 && b <= 12 && a > 12 && a <= 31) {
      return `${y}-${String(b).padStart(2, '0')}-${String(a).padStart(2, '0')}`;
    }
  }
  return null;
}

function tryCleanCurrencyNumber(val) {
  const s = val.trim();
  if (!/^(?:[$€£¥]\s*|\-\s*[$€£¥]\s*)?\d{1,3}(?:,\d{3})*(?:\.\d+)?$/.test(s)) return null;
  if (!/[$€£¥,]/.test(s)) return null;
  const cleaned = s.replace(/[$€£¥,\s]/g, '');
  return Number.isFinite(Number(cleaned)) ? cleaned : null;
}

function neutralizeFormula(val) {
  if (typeof val !== 'string' || val.length === 0) return val;
  const rawFirst = val[0];
  if (rawFirst === '\t' || rawFirst === '\r') {
    return `'${val}`;
  }
  const trimmed = val.trimStart();
  if (trimmed.length === 0) return val;
  const first = trimmed[0];
  const core = trimmed.trimEnd();
  // Safe: leave negative numbers/currency (e.g. -42, -1,250.50, -$12.50) and phone numbers (+1-555-2233) untouched
  if (first === '-' && /^-\s*(?:[$€£¥]\s*)?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(core)) return val;
  if (first === '+' && /^\+[\d\s\-().]{6,}$/.test(core)) return val;
  if (first === '=' || first === '+' || first === '-' || first === '@' || first === '\t' || first === '\r') {
    return `'${val}`;
  }
  return val;
}

export const DEFAULT_OPTIONS = {
  delimiter: 'auto',
  hasHeader: true,
  trimWhitespace: true,
  collapseSpaces: true,
  replaceNewlinesInCells: true,
  removeEmptyRows: true,
  removeEmptyCols: true,
  deduplicateRows: true,
  dedupCaseInsensitive: false,
  headerMode: 'snake_case', // 'keep' | 'snake_case' | 'title'
  deduplicateHeaders: true,
  normalizeDates: false,
  cleanCurrency: false,
  formulaGuard: true,
  addBomOnExport: true,
};

/**
 * Clean parsed CSV rows and compute exact diff stats.
 */
export function cleanCSV(input, userOptions = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...userOptions };
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const parsed = parseCSV(input, opts.delimiter);
  const warnings = [...parsed.warnings];

  const stats = {
    inputRows: 0,
    inputCols: 0,
    outputRows: 0,
    outputCols: 0,
    detectedDelimiter: parsed.delimiter,
    hadBom: parsed.hadBom,
    emptyRowsRemoved: 0,
    emptyColsRemoved: 0,
    duplicateRowsRemoved: 0,
    cellsTrimmed: 0,
    newlinesFlattened: 0,
    headersRenamed: 0,
    datesNormalized: 0,
    numbersCleaned: 0,
    formulasGuarded: 0,
    durationMs: 0,
  };

  if (parsed.rows.length === 0) {
    return { headers: [], rows: [], stats, warnings, outputCsv: '' };
  }

  let headers = [];
  let dataRows = [];
  if (opts.hasHeader) {
    headers = [...parsed.rows[0]];
    dataRows = parsed.rows.slice(1);
  } else {
    const colCount = parsed.rows[0].length;
    headers = Array.from({ length: colCount }, (_, i) => `column_${i + 1}`);
    dataRows = parsed.rows;
  }

  stats.inputRows = dataRows.length;
  stats.inputCols = headers.length;

  // Step 1: Trim whitespace / collapse internal spaces / flatten embedded newlines
  const cleanCell = (raw) => {
    let val = String(raw ?? '');
    const orig = val;
    if (opts.replaceNewlinesInCells && /[\r\n]/.test(val)) {
      val = val.replace(/\r\n|\r|\n/g, ' ');
      stats.newlinesFlattened++;
    }
    if (opts.trimWhitespace) {
      val = val.trim();
    }
    if (opts.collapseSpaces) {
      val = val.replace(/ {2,}/g, ' ');
    }
    if (val !== orig) stats.cellsTrimmed++;
    return val;
  };

  headers = headers.map((h) => String(h ?? '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim());
  let cleanedRows = dataRows.map((row) => row.map(cleanCell));

  // Step 2: Remove completely empty rows
  if (opts.removeEmptyRows) {
    const before = cleanedRows.length;
    cleanedRows = cleanedRows.filter((row) => row.some((cell) => cell !== ''));
    stats.emptyRowsRemoved = before - cleanedRows.length;
  }

  // Step 3: Remove completely empty columns (empty header AND all cells empty)
  if (opts.removeEmptyCols && headers.length > 0) {
    const keepIdx = [];
    for (let c = 0; c < headers.length; c++) {
      const hasData = headers[c] !== '' || cleanedRows.some((r) => (r[c] ?? '') !== '');
      if (hasData) keepIdx.push(c);
    }
    stats.emptyColsRemoved = headers.length - keepIdx.length;
    if (stats.emptyColsRemoved > 0) {
      headers = keepIdx.map((c) => headers[c]);
      cleanedRows = cleanedRows.map((r) => keepIdx.map((c) => r[c] ?? ''));
    }
  }

  // Step 4: Normalize & deduplicate header names
  const seenHeaders = new Map();
  headers = headers.map((origH, i) => {
    let next = opts.headerMode === 'keep' ? (origH || `column_${i + 1}`) : normalizeHeaderToken(origH, opts.headerMode, i);
    if (opts.deduplicateHeaders) {
      const key = next.toLowerCase();
      const count = seenHeaders.get(key) || 0;
      seenHeaders.set(key, count + 1);
      if (count > 0) next = `${next}_${count + 1}`;
    }
    if (next !== origH) stats.headersRenamed++;
    return next;
  });

  // Step 5: Optional safe date & currency normalization
  if (opts.normalizeDates || opts.cleanCurrency) {
    for (let r = 0; r < cleanedRows.length; r++) {
      const row = cleanedRows[r];
      for (let c = 0; c < row.length; c++) {
        const val = row[c];
        if (!val) continue;
        if (opts.normalizeDates) {
          const d = tryNormalizeDate(val);
          if (d && d !== val) { row[c] = d; stats.datesNormalized++; continue; }
        }
        if (opts.cleanCurrency) {
          const n = tryCleanCurrencyNumber(val);
          if (n !== null && n !== val) { row[c] = n; stats.numbersCleaned++; }
        }
      }
    }
  }

  // Step 6: Deduplicate exact rows
  if (opts.deduplicateRows) {
    const seen = new Set();
    const deduped = [];
    for (const row of cleanedRows) {
      const sig = JSON.stringify(opts.dedupCaseInsensitive ? row.map((v) => v.toLowerCase()) : row);
      if (seen.has(sig)) {
        stats.duplicateRowsRemoved++;
      } else {
        seen.add(sig);
        deduped.push(row);
      }
    }
    cleanedRows = deduped;
  }

  // Step 7: Optional formula-injection neutralization (headers + data cells)
  if (opts.formulaGuard) {
    for (let c = 0; c < headers.length; c++) {
      const guarded = neutralizeFormula(headers[c]);
      if (guarded !== headers[c]) {
        headers[c] = guarded;
        stats.formulasGuarded++;
      }
    }
    for (let r = 0; r < cleanedRows.length; r++) {
      const row = cleanedRows[r];
      for (let c = 0; c < row.length; c++) {
        const guarded = neutralizeFormula(row[c]);
        if (guarded !== row[c]) {
          row[c] = guarded;
          stats.formulasGuarded++;
        }
      }
    }
  }

  stats.outputRows = cleanedRows.length;
  stats.outputCols = headers.length;
  const outputCsv = serializeCSV(headers, cleanedRows, opts.addBomOnExport);
  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  stats.durationMs = Math.round((t1 - t0) * 100) / 100;

  return { headers, rows: cleanedRows, stats, warnings, outputCsv };
}

export function serializeCSV(headers, rows, addBom = true) {
  const escape = (val) => {
    const s = String(val ?? '');
    if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  };
  const lines = new Array(rows.length + 1);
  lines[0] = headers.map(escape).join(',');
  for (let i = 0; i < rows.length; i++) {
    lines[i + 1] = rows[i].map(escape).join(',');
  }
  return (addBom ? '\uFEFF' : '') + lines.join('\r\n');
}
