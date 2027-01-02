const MONTHS = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

function parseDateParts(rawDate) {
  const s = String(rawDate || '').trim();
  if (!s) return null;

  // YYYY-MM-DD or YYYY/MM/DD
  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (m) return { y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]) };

  // DD-MM-YYYY or DD/MM/YYYY
  m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (m) {
    const first = Number(m[1]);
    const second = Number(m[2]);
    const y = Number(m[3]);
    // Assume Indian DD/MM/YYYY unless second > 12
    const d = second > 12 ? second : first;
    const mo = second > 12 ? first : second;
    return { y, mo, d };
  }

  // "5 Jan 2027" or "05-Jan-2027"
  m = s.match(/^(\d{1,2})[\s-]+([A-Za-z]+)[\s,-]+(\d{4})$/);
  if (m && MONTHS[m[2].toLowerCase()]) {
    return { y: Number(m[3]), mo: MONTHS[m[2].toLowerCase()], d: Number(m[1]) };
  }

  // "Jan 5, 2027"
  m = s.match(/^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/);
  if (m && MONTHS[m[1].toLowerCase()]) {
    return { y: Number(m[3]), mo: MONTHS[m[1].toLowerCase()], d: Number(m[2]) };
  }

  return null;
}

function parseTimeParts(rawTime) {
  const s = String(rawTime || '').trim();
  if (!s) return { h: 0, mi: 0 };

  const m = s.match(/^(\d{1,2})(?::(\d{2}))?(?::\d{2})?\s*(AM|PM)?$/i);
  if (!m) return { h: 0, mi: 0 };

  let h = Number(m[1]);
  const mi = Number(m[2] || 0);
  const ampm = (m[3] || '').toUpperCase();

  if (ampm === 'PM' && h < 12) h += 12;
  if (ampm === 'AM' && h === 12) h = 0;

  if (h < 0 || h > 23 || mi < 0 || mi > 59) return { h: 0, mi: 0 };
  return { h, mi };
}

export function getScheduledIstTimestamp(row) {
  const dateStr = (row['Publish Date'] || '').trim();
  if (!dateStr) return null;

  const dp = parseDateParts(dateStr);
  if (!dp) return null;

  const tp = parseTimeParts(row['Publish Time (IST)'] || '');
  const pad = (n) => String(n).padStart(2, '0');
  const iso = `${dp.y}-${pad(dp.mo)}-${pad(dp.d)}T${pad(tp.h)}:${pad(tp.mi)}:00+05:30`;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;

  return {
    ms,
    label: `${dp.y}-${pad(dp.mo)}-${pad(dp.d)} ${pad(tp.h)}:${pad(tp.mi)} IST`,
  };
}

export function shouldRespectSchedule(override) {
  if (typeof override === 'boolean') return override;
  const val = (process.env.RESPECT_SCHEDULE || '').trim().toLowerCase();
  return val === 'true' || val === '1' || val === 'yes';
}

export function isRowDueNow(row, overrideRespect) {
  if (!shouldRespectSchedule(overrideRespect)) {
    return { due: true, label: 'immediate' };
  }
  const sched = getScheduledIstTimestamp(row);
  if (!sched) {
    return { due: true, label: 'no schedule set' };
  }
  const due = Date.now() >= sched.ms;
  return { due, label: sched.label };
}
