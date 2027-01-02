import fs from 'node:fs';
import path from 'node:path';
import './env.js';

const LOCAL_DB_PATH = path.resolve('output/local-demo-db.json');

const DEFAULT_LOCAL_DB = {
  'Content Queue': [
    {
      _rowNumber: 2,
      'Content ID': 'AJ-001',
      'Seed Topic': 'Mahabhagya Yoga: The Rare Day vs. Night Birth Formula',
      'Category': 'Transits & Yogas',
      'Language': 'Hinglish',
      'Visual Format': 'Carousel (5-7 Slides)',
      'Verified Source Notes': 'Phaladeepika Ch. VI, Slokas 14-15: Male day-birth with Sun, Moon, Lagna in odd signs (1,3,5,7,9,11); Female night-birth with Sun, Moon, Lagna in even signs (2,4,6,8,10,12). Results depend on planetary dignity & running Dasha.',
      'Content Angle': 'Quick self-check hook + logical probability framing for LinkedIn',
      'Target Audience': 'Astrology learners & working professionals',
      'Publish Date': '2027-01-05',
      'Publish Time (IST)': '09:00',
      'AI Gen Status': 'Queued',
      'Asset Render Status': 'Not Rendered',
      'Preview Gallery URL': '',
      'Blog Approval': 'No',
      'LinkedIn Approval': 'No',
      'Instagram Approval': 'No',
      'Facebook Approval': 'No',
      'Blog Status': 'Not Started',
      'LinkedIn Status': 'Not Started',
      'Instagram Status': 'Not Started',
      'Facebook Status': 'Not Started',
      'Blog URL': '',
      'LinkedIn Post ID / URL': '',
      'Instagram Post ID / URL': '',
      'Facebook Post ID / URL': '',
      'Last Error / Notes': ''
    }
  ],
  'Content Library': [],
  '30-Day Calendar': []
};

export function isBridgeConfigured() {
  const url = (process.env.SHEET_BRIDGE_URL || '').trim();
  return url.startsWith('https://script.google.com/macros/s/');
}

function loadLocalDb() {
  if (!fs.existsSync(LOCAL_DB_PATH)) {
    fs.mkdirSync(path.dirname(LOCAL_DB_PATH), { recursive: true });
    fs.writeFileSync(LOCAL_DB_PATH, JSON.stringify(DEFAULT_LOCAL_DB, null, 2), 'utf8');
  }
  return JSON.parse(fs.readFileSync(LOCAL_DB_PATH, 'utf8'));
}

function saveLocalDb(db) {
  fs.mkdirSync(path.dirname(LOCAL_DB_PATH), { recursive: true });
  fs.writeFileSync(LOCAL_DB_PATH, JSON.stringify(db, null, 2), 'utf8');
}

async function callBridge(payload) {
  const url = (process.env.SHEET_BRIDGE_URL || '').trim();
  const secret = (process.env.BRIDGE_SECRET || '').trim();
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ ...payload, secret }),
    redirect: 'follow',
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('Sheet Bridge did not return JSON. Make sure Apps Script Web App access is set to "Anyone".');
  }
  if (!json.ok) {
    throw new Error(json.error || 'Sheet Bridge returned an error');
  }
  return json;
}

export async function pingBridge() {
  return await callBridge({ action: 'ping' });
}

export async function findCalendarTabName() {
  if (!isBridgeConfigured()) return '30-Day Calendar';
  const info = await pingBridge();
  const sheets = Array.isArray(info.sheets) ? info.sheets : [];
  return (
    sheets.find((s) => /30[\s-]*day/i.test(s)) ||
    sheets.find((s) => /calendar/i.test(s)) ||
    null
  );
}

export async function readTab(tabName) {
  if (!isBridgeConfigured()) {
    const db = loadLocalDb();
    const items = db[tabName] || [];
    const headers = items.length ? Object.keys(items[0]).filter((k) => k !== '_rowNumber') : [];
    return { headers, items };
  }
  return await callBridge({ action: 'readTab', tabName });
}

const QUEUE_COL_MAP = {
  K: 'AI Gen Status',
  L: 'Asset Render Status',
  M: 'Preview Gallery URL',
  N: 'Blog Approval',
  O: 'LinkedIn Approval',
  P: 'Instagram Approval',
  Q: 'Facebook Approval',
  R: 'Blog Status',
  S: 'LinkedIn Status',
  T: 'Instagram Status',
  U: 'Facebook Status',
  V: 'Blog URL',
  W: 'LinkedIn Post ID / URL',
  X: 'Instagram Post ID / URL',
  Y: 'Facebook Post ID / URL',
  Z: 'Last Error / Notes',
};

const LIB_COL_MAP = {
  K: 'Rendered Asset URLs (JSON)',
};

export async function updateCell(tabName, colLetter, rowNumber, value) {
  if (!isBridgeConfigured()) {
    const db = loadLocalDb();
    const rows = db[tabName] || [];
    const target = rows.find((r) => r._rowNumber === rowNumber);
    if (target) {
      const map = tabName === 'Content Queue' ? QUEUE_COL_MAP : LIB_COL_MAP;
      const key = map[colLetter] || colLetter;
      target[key] = value;
      saveLocalDb(db);
    }
    return;
  }
  await callBridge({ action: 'updateCell', tabName, colLetter, rowNumber, value });
}

export async function appendRows(tabName, rows) {
  if (!isBridgeConfigured()) {
    const db = loadLocalDb();
    if (!db[tabName]) db[tabName] = [];
    for (const r of rows) {
      db[tabName].push({ _rowNumber: db[tabName].length + 2, raw: r });
    }
    saveLocalDb(db);
    return { added: rows.length };
  }
  return await callBridge({ action: 'appendRows', tabName, rows });
}

const LIB_HEADERS = [
  'Content ID', 'Blog Title', 'Blog HTML Body', 'Blog Labels / Meta',
  'LinkedIn Copy (Analytical)', 'LinkedIn Format',
  'Instagram Caption', 'Instagram Hashtags', 'Instagram Slides JSON',
  'Facebook Page Copy', 'Rendered Asset URLs (JSON)',
  'Generated At (IST)', 'Revision Notes'
];

export async function upsertLibraryRow(contentId, rowValues) {
  if (!isBridgeConfigured()) {
    const db = loadLocalDb();
    const rows = db['Content Library'] || [];
    const obj = { _rowNumber: rows.length + 2 };
    LIB_HEADERS.forEach((h, i) => { obj[h] = rowValues[i] ?? ''; });
    const idx = rows.findIndex((r) => r['Content ID'] === contentId);
    if (idx >= 0) {
      obj._rowNumber = rows[idx]._rowNumber;
      rows[idx] = obj;
    } else {
      rows.push(obj);
    }
    db['Content Library'] = rows;
    saveLocalDb(db);
    return obj._rowNumber;
  }
  const res = await callBridge({ action: 'upsertLibraryRow', contentId, rowValues });
  return res.rowNumber;
}

export function nowIST() {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date());
}

export function todayIstIso() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === 'year')?.value;
  const m = parts.find((p) => p.type === 'month')?.value;
  const d = parts.find((p) => p.type === 'day')?.value;
  return `${y}-${m}-${d}`;
}
