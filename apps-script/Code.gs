/**
 * נוער נחלת ישוע — Google Apps Script Backend API
 * מתחבר ישירות לגיליון "לו"ז שנתי" ב-Google Sheets ומשרת את האפליקציה ב-Netlify (וגם כ-Web App עצמאי).
 *
 * התקנה מהירה:
 * 1. המירו את קובץ האקסל ב-Google Drive ל-Google Sheets (קובץ -> שמור כ-Google Sheets).
 * 2. תוספים (Extensions) -> Apps Script -> הדביקו קובץ זה בתוך Code.gs.
 * 3. הגדרות פרויקט (Project Settings) -> Script Properties -> הוסיפו:
 *      Key: STAFF_PASSWORD   |   Value: <הסיסמה שבחרתם למדריכים>
 * 4. פריסה (Deploy) -> New deployment -> Web app:
 *      Execute as: Me
 *      Who has access: Anyone
 * 5. העתיקו את הכתובת שמסתיימת ב-/exec והדביקו אותה ב-APPS_SCRIPT_URL שבתוך netlify-site/index.html.
 */

const MONTHS_MAP = {
  'ספטמבר': 9, 'אוקטובר': 10, 'נובמבר': 11, 'דצמבר': 12,
  'ינואר': 1, 'פברואר': 2, 'מרץ': 3, 'אפריל': 4,
  'מאי': 5, 'יוני': 6, 'יולי': 7, 'אוגוסט': 8
};

const YEAR_START_MAP = {
  'תשפ״ט': 2028, 'תשפ"ט': 2028,
  'תשפ״ח': 2027, 'תשפ"ח': 2027,
  'תשפ״ז': 2026, 'תשפ"ז': 2026,
  'תשפ״ו': 2025, 'תשפ"ו': 2025,
  'תשפ״ה': 2024, 'תשפ"ה': 2024,
  'תשפ״ד': 2023, 'תשפ"ד': 2023,
  'תשפ״ג': 2022, 'תשפ"ג': 2022,
  'תשפ״ב': 2021, 'תשפ"ב': 2021,
  'תשפ״א': 2020, 'תשפ"א': 2020
};

const RSVP_SHEET_NAME = 'אישורי_הגעה';
const BIRTHDAYS_SHEET_NAME = 'ימי_הולדת';
const DEFAULT_ROSTER_SPREADSHEET_ID = '1AslQb_kipLxFnbh4z3oldYR1n4MS3hFX2A1rNEI_LJg';
const ROSTER_DETAILS_TAB = 'פרטי הורים ונוער';
const TOKEN_TTL_SECONDS = 6 * 60 * 60; // 6 שעות

/* ==================== נקודות כניסה HTTP (Netlify API + Web App) ==================== */

function doGet(e) {
  const params = (e && e.parameter) ? e.parameter : {};
  const action = params.action || '';

  // אם אין action — מאפשר גם הרצה ישירה מתוך Apps Script Web App
  if (!action) {
    try {
      return HtmlService.createHtmlOutputFromFile('index')
        .setTitle('נוער נחלת ישוע — דאשבורד מדריכים')
        .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
        .addMetaTag('viewport', 'width=device-width, initial-scale=1');
    } catch (err) {
      return jsonResponse({ ok: true, service: 'Nachalat Yeshua Leaders API', hint: 'Use ?action=getData' });
    }
  }

  try {
    if (action === 'getData') {
      const year = params.year || '';
      const token = params.token || '';
      return jsonResponse(handleGetData(year, token));
    }
    if (action === 'ping') {
      return jsonResponse({ ok: true, serverTime: new Date().toISOString() });
    }
    return jsonResponse({ ok: false, error: 'פעולה לא מוכרת: ' + action });
  } catch (err) {
    return jsonResponse({ ok: false, error: err.message || String(err) });
  }
}

function doPost(e) {
  try {
    const rawBody = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    const payload = JSON.parse(rawBody);
    const action = payload.action || '';

    switch (action) {
      case 'login':
        return jsonResponse(handleLogin(payload.password));
      case 'logout':
        return jsonResponse(handleLogout(payload.token));
      case 'getData':
        return jsonResponse(handleGetData(payload.year || '', payload.token || ''));
      case 'volunteer':
        return jsonResponse(handleVolunteer(payload));
      case 'updateRow':
        return jsonResponse(handleUpdateRow(payload));
      case 'addRow':
        return jsonResponse(handleAddRow(payload));
      case 'deleteRow':
        return jsonResponse(handleDeleteRow(payload));
      case 'addBirthday':
        return jsonResponse(handleAddBirthday(payload));
      case 'deleteBirthday':
        return jsonResponse(handleDeleteBirthday(payload));
      case 'addPerson':
        return jsonResponse(handleUpsertPerson(payload, true));
      case 'updatePerson':
        return jsonResponse(handleUpsertPerson(payload, false));
      default:
        return jsonResponse({ ok: false, error: 'פעולת POST לא מוכרת: ' + action });
    }
  } catch (err) {
    return jsonResponse({ ok: false, error: err.message || String(err) });
  }
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/* ==================== אימות צוות (אופציונלי — אם לא הוגדרה סיסמה פתוח ישירות למדריכים) ==================== */

function getConfiguredStaffPassword() {
  const props = PropertiesService.getScriptProperties();
  return props.getProperty('STAFF_PASSWORD') || '';
}

function getConfiguredHelperPassword() {
  const props = PropertiesService.getScriptProperties();
  return props.getProperty('HELPER_PASSWORD') || '';
}

function getTokenRole(token) {
  const configuredStaff = getConfiguredStaffPassword();
  const configuredHelper = getConfiguredHelperPassword();
  if (!configuredStaff) {
    if (token === 'helper_open' && configuredHelper) return 'helper';
    return 'staff'; // דאשבורד מדריכים ישיר ללא נעילת סיסמה
  }
  if (!token || typeof token !== 'string') return 'youth';
  const cache = CacheService.getScriptCache();
  if (cache.get('staff_token_' + token) === 'valid') return 'staff';
  if (cache.get('helper_token_' + token) === 'valid') return 'helper';
  return 'youth';
}

function isValidStaffToken(token) {
  return getTokenRole(token) === 'staff';
}

function handleLogin(password) {
  const configuredStaff = getConfiguredStaffPassword();
  const configuredHelper = getConfiguredHelperPassword();
  const pw = String(password || '').trim();
  if (!configuredStaff && !configuredHelper) {
    return { ok: true, token: 'open', role: 'staff' };
  }
  if (configuredStaff && pw === String(configuredStaff).trim()) {
    const token = Utilities.getUuid();
    CacheService.getScriptCache().put('staff_token_' + token, 'valid', TOKEN_TTL_SECONDS);
    return { ok: true, token: token, role: 'staff', expiresIn: TOKEN_TTL_SECONDS };
  }
  if (configuredHelper && pw === String(configuredHelper).trim()) {
    const token = Utilities.getUuid();
    CacheService.getScriptCache().put('helper_token_' + token, 'valid', TOKEN_TTL_SECONDS);
    return { ok: true, token: token, role: 'helper', expiresIn: TOKEN_TTL_SECONDS };
  }
  if (!configuredStaff) {
    return { ok: true, token: 'open', role: 'staff' };
  }
  return { ok: false, error: 'סיסמה שגויה. נסו שוב.' };
}

function handleLogout(token) {
  if (token) {
    const cache = CacheService.getScriptCache();
    cache.remove('staff_token_' + token);
    cache.remove('helper_token_' + token);
  }
  return { ok: true };
}

/* ==================== קריאת נתונים ==================== */

function getYearSheets(ss) {
  const all = ss.getSheets()
    .map(s => s.getName())
    .filter(name => name !== RSVP_SHEET_NAME && name !== BIRTHDAYS_SHEET_NAME && name !== ROSTER_DETAILS_TAB && !name.startsWith('עותק') && !name.startsWith('_'));
  const currentAndFuture = all.filter(name => !YEAR_START_MAP[name] || YEAR_START_MAP[name] >= 2026);
  return currentAndFuture.length ? currentAndFuture : all;
}

function mapColumns(headers) {
  const findCol = (aliases, excludeIdx) => {
    for (let i = 0; i < headers.length; i++) {
      if (excludeIdx && excludeIdx.indexOf(i) !== -1) continue;
      const h = String(headers[i] || '').trim();
      if (!h) continue;
      for (let a = 0; a < aliases.length; a++) {
        if (h.indexOf(aliases[a]) !== -1) return i;
      }
    }
    return -1;
  };

  const month = findCol(['חודש']) !== -1 ? findCol(['חודש']) : 0;
  const date = findCol(['תאריך', 'סופ"ש', 'סופ״ש']) !== -1 ? findCol(['תאריך', 'סופ"ש', 'סופ״ש']) : 1;
  let event = findCol(['אירוע']);
  let content = findCol(['נושא', 'תוכן', 'שיעור'], event !== -1 ? [event] : []);
  if (event === -1) {
    event = findCol(['תוכן']) !== -1 ? findCol(['תוכן']) : 2;
    content = findCol(['נושא', 'שיעור'], [event]);
  }
  const speaker = findCol(['דובר', 'הנחייה', 'אחראי', 'מורה']);
  const food = findCol(['הכנת אוכל', 'קניות', 'אוכל']);
  const dishes = findCol(['שטיפת כלים', 'שתייה']);
  const helpers = findCol(['עוזרים', 'הפינה של']);
  const ongoing = findCol(['הוצאה שוטפת', 'תקציב']);
  const taken = [month, date, event, content, speaker, food, dishes, helpers, ongoing].filter(x => x !== -1);
  const copay = findCol(['השתתפות עצמית', 'השתתפות'], taken);
  if (copay !== -1) taken.push(copay);
  const other = findCol(['מיוחדת', 'אחרת'], taken);
  if (other !== -1) taken.push(other);
  const classification = findCol(['סיווג'], taken);
  if (classification !== -1) taken.push(classification);
  const notes = findCol(['הערות', 'סיבה למסיבה'], taken);

  return { month, date, event, speaker, content, food, dishes, helpers, ongoing, other, copay, classification, notes };
}

function parseMoney(val) {
  if (val === null || val === undefined || val === '') return 0;
  if (typeof val === 'number') return Math.round(val * 100) / 100;
  const cleaned = String(val).replace(/,/g, '');
  const matches = cleaned.match(/\d+(?:\.\d+)?/g);
  if (!matches) return 0;
  const sum = matches.reduce((acc, n) => acc + parseFloat(n), 0);
  return Math.round(sum * 100) / 100;
}

function parseIsoDate(monthName, dateStr, startYear, isSecondSep) {
  const m = MONTHS_MAP[monthName];
  if (!m || !dateStr) return null;
  const match = String(dateStr).match(/(\d{1,2})/);
  if (!match) return null;
  const d = parseInt(match[1], 10);
  if (d < 1 || d > 31) return null;
  const y = (m >= 9 && !isSecondSep) ? startYear : startYear + 1;
  const mm = m < 10 ? '0' + m : '' + m;
  const dd = d < 10 ? '0' + d : '' + d;
  return y + '-' + mm + '-' + dd;
}

function extractBirthdayText(notesStr) {
  if (!notesStr) return '';
  if (notesStr.indexOf('יום הולדת') !== -1 || notesStr.indexOf('לחגוג ל') !== -1) {
    return notesStr;
  }
  return '';
}

function readRsvpsMap(ss, yearName, isStaff) {
  const sheet = ss.getSheetByName(RSVP_SHEET_NAME);
  const map = {};
  if (!sheet) return map;
  const values = sheet.getDataRange().getValues();
  for (let i = 1; i < values.length; i++) {
    const r = values[i];
    if (String(r[0]) !== String(yearName)) continue;
    const rowNum = Number(r[1]);
    if (!map[rowNum]) map[rowNum] = { going: 0, maybe: 0, notGoing: 0, list: [] };
    const status = String(r[5] || '').trim();
    if (status === 'מגיע') map[rowNum].going++;
    else if (status === 'אולי') map[rowNum].maybe++;
    else if (status === 'לא מגיע') map[rowNum].notGoing++;
    if (isStaff) {
      map[rowNum].list.push({
        name: String(r[4] || ''),
        status: status,
        note: String(r[6] || ''),
        ts: r[7] ? String(r[7]) : ''
      });
    }
  }
  return map;
}

function handleGetData(requestedYear, token) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const role = getTokenRole(token);
  const isStaff = role === 'staff';
  const isStaffOrHelper = (role === 'staff' || role === 'helper');
  const years = getYearSheets(ss);
  const activeYear = (requestedYear && years.indexOf(requestedYear) !== -1)
    ? requestedYear
    : (years.indexOf('תשפ״ז') !== -1 ? 'תשפ״ז' : years[0]);

  const sheet = ss.getSheetByName(activeYear);
  if (!sheet) {
    return { ok: false, error: 'לא נמצאה לשונית עבור השנה: ' + activeYear };
  }

  const values = sheet.getDataRange().getValues();
  if (values.length < 2) {
    return { ok: true, role: role, years, year: activeYear, events: [] };
  }

  const cols = mapColumns(values[0]);
  const startYear = YEAR_START_MAP[activeYear] || 2026;
  const rsvpsMap = readRsvpsMap(ss, activeYear, isStaff);

  let currentMonth = '';
  let seenAugust = false;
  let budgetPlanned = 30000;
  let budgetSpare = 3000;
  const events = [];

  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    const rowNum = i + 1;
    const joined = row.map(c => String(c || '').trim()).join(' ').trim();
    if (!joined) continue;

    // זיהוי שורות סיכום תקציב בתחתית הגיליון
    if (joined.indexOf('סיכום') !== -1 && joined.indexOf('תקציב') !== -1) continue;
    if (joined.indexOf('תקציב מתוכנן') !== -1) {
      budgetPlanned = parseMoney(joined) || 30000;
      continue;
    }
    if (joined.indexOf('תקציב ספייר') !== -1) {
      budgetSpare = parseMoney(joined) || 3000;
      continue;
    }
    if (joined.indexOf('סה״כ') !== -1 && !String(row[cols.date] || '').trim()) continue;

    const mRaw = String(row[cols.month] || '').trim();
    if (MONTHS_MAP[mRaw]) {
      currentMonth = mRaw;
      if (mRaw === 'אוגוסט') seenAugust = true;
    }

    let dRaw = String(row[cols.date] || '').trim();
    if (/^\d+\.0$/.test(dRaw)) dRaw = dRaw.slice(0, -2);

    const ev = cols.event !== -1 ? String(row[cols.event] || '').trim() : '';
    const speaker = cols.speaker !== -1 ? String(row[cols.speaker] || '').trim() : '';
    const content = cols.content !== -1 ? String(row[cols.content] || '').trim() : '';
    const food = cols.food !== -1 ? String(row[cols.food] || '').trim() : '';
    const dishes = cols.dishes !== -1 ? String(row[cols.dishes] || '').trim() : '';
    const helpers = cols.helpers !== -1 ? String(row[cols.helpers] || '').trim() : '';

    // איסוף הערות כולל עמודות נוספות אם קיימות (M/N)
    const noteParts = [];
    if (cols.notes !== -1 && row[cols.notes]) noteParts.push(String(row[cols.notes]).trim());
    const extraStart = Math.max(12, cols.notes !== -1 ? cols.notes + 1 : 12);
    for (let extra = extraStart; extra < Math.min(row.length, 16); extra++) {
      if (row[extra] && extra !== cols.notes) noteParts.push(String(row[extra]).trim());
    }
    const notesAll = noteParts.join(' | ');
    const birthday = extractBirthdayText(notesAll);

    if (!dRaw && !ev && !notesAll) continue;

    const isoDate = parseIsoDate(currentMonth, dRaw, startYear, seenAugust && currentMonth === 'ספטמבר');
    const rsvpInfo = rsvpsMap[rowNum] || { going: 0, maybe: 0, notGoing: 0, list: [] };

    const item = {
      row: rowNum,
      month: currentMonth,
      date: dRaw,
      isoDate: isoDate,
      event: ev,
      speaker: speaker,
      content: content,
      food: food,
      dishes: dishes,
      helpers: helpers,
      birthday: birthday,
      rsvp: {
        going: rsvpInfo.going,
        maybe: rsvpInfo.maybe,
        notGoing: rsvpInfo.notGoing
      }
    };

    // אבטחה בצד השרת: שדות תקציב והערות מוחזרים לצוות ועוזרי מדריך; שמות נרשמים רק למדריכים
    if (isStaffOrHelper) {
      const onRaw = cols.ongoing !== -1 ? String(row[cols.ongoing] || '').trim() : '';
      const otRaw = cols.other !== -1 ? String(row[cols.other] || '').trim() : '';
      const cpRaw = cols.copay !== -1 ? String(row[cols.copay] || '').trim() : '';
      const clRaw = cols.classification !== -1 ? String(row[cols.classification] || '').trim() : '';
      item.ongoingRaw = onRaw;
      item.ongoingNum = parseMoney(onRaw);
      item.otherRaw = otRaw;
      item.otherNum = parseMoney(otRaw);
      item.copayRaw = cpRaw;
      item.copayNum = parseMoney(cpRaw);
      item.classification = clRaw;
      item.notes = notesAll;
      if (isStaff) item.rsvp.list = rsvpInfo.list;
    }

    events.push(item);
  }

  if (isStaff) {
    autoPromoteRosterIfNewSchoolYear();
  }

  const response = {
    ok: true,
    role: role,
    years: years,
    year: activeYear,
    events: events,
    birthdays: readBirthdaysSheet(ss),
    roster: isStaffOrHelper ? readRosterSheet() : [],
    rosterBaseYear: getLastPromotedSchoolYear()
  };

  if (isStaffOrHelper) {
    response.budgetPlanned = budgetPlanned;
    response.budgetSpare = budgetSpare;
  }

  return response;
}

/* ==================== כתיבה לנוער (התנדבות לתורנות + RSVP) ==================== */

function handleVolunteer(payload) {
  const year = String(payload.year || '').trim();
  const rowNum = Number(payload.row);
  const field = String(payload.field || '').trim(); // 'food' | 'dishes'
  const name = String(payload.name || '').trim().slice(0, 40);

  if (!year || !rowNum || rowNum < 2) return { ok: false, error: 'פרטי אירוע חסרים.' };
  if (field !== 'food' && field !== 'dishes') return { ok: false, error: 'ניתן להירשם רק להכנת אוכל או שטיפת כלים.' };
  if (name.length < 2) return { ok: false, error: 'נא להזין שם תקין (לפחות 2 תווים).' };

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss.getSheetByName(year);
    if (!sheet) return { ok: false, error: 'הגיליון לא נמצא.' };

    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    const cols = mapColumns(headers);
    const colIdx = field === 'food' ? cols.food : cols.dishes;
    if (colIdx === -1) return { ok: false, error: 'עמודת התורנות לא נמצאה בגיליון זה.' };

    const cell = sheet.getRange(rowNum, colIdx + 1);
    const existing = String(cell.getValue() || '').trim();
    if (existing.indexOf(name) !== -1) {
      return { ok: true, value: existing, message: 'השם שלך כבר רשום לתורנות הזו!' };
    }
    const updated = existing ? (existing + ' + ' + name) : name;
    cell.setValue(updated);

    return { ok: true, value: updated, message: 'נרשמת בהצלחה לתורנות! תודה 🙌' };
  } finally {
    lock.releaseLock();
  }
}

function handleRsvp(payload) {
  const year = String(payload.year || '').trim();
  const rowNum = Number(payload.row);
  const dateStr = String(payload.date || '').trim();
  const eventName = String(payload.event || '').trim();
  const name = String(payload.name || '').trim().slice(0, 40);
  const status = String(payload.status || 'מגיע').trim();
  const note = String(payload.note || '').trim().slice(0, 120);

  if (!year || !rowNum || name.length < 2) {
    return { ok: false, error: 'נא למלא שם מלא כדי לשלוח אישור הגעה.' };
  }
  if (['מגיע', 'אולי', 'לא מגיע'].indexOf(status) === -1) {
    return { ok: false, error: 'סטטוס לא תקין.' };
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    let rsvpSheet = ss.getSheetByName(RSVP_SHEET_NAME);
    if (!rsvpSheet) {
      rsvpSheet = ss.insertSheet(RSVP_SHEET_NAME);
      rsvpSheet.appendRow(['שנה', 'שורת_אירוע', 'תאריך', 'אירוע', 'שם', 'סטטוס', 'הערה', 'חותמת_זמן']);
      rsvpSheet.getRange(1, 1, 1, 8).setFontWeight('bold');
    }
    rsvpSheet.appendRow([year, rowNum, dateStr, eventName, name, status, note, new Date()]);
    return { ok: true, message: 'אישור ההגעה נשמר בהצלחה!' };
  } finally {
    lock.releaseLock();
  }
}

/* ==================== כתיבה לצוות בלבד (סנכרון דו-כיווני מלא) ==================== */

function computeRowIsoDate(sheet, yearName, targetRowNum) {
  const values = sheet.getDataRange().getValues();
  if (values.length < 2 || targetRowNum > values.length) return '';
  const cols = mapColumns(values[0]);
  const startYear = YEAR_START_MAP[yearName] || 2026;
  let currentMonth = '';
  for (let i = 1; i < targetRowNum; i++) {
    const mRaw = cols.month !== -1 ? String(values[i][cols.month] || '').trim() : '';
    if (MONTHS_MAP[mRaw]) currentMonth = mRaw;
  }
  const mNum = MONTHS_MAP[currentMonth];
  if (!mNum) return '';
  let dRaw = cols.date !== -1 ? String(values[targetRowNum - 1][cols.date] || '').trim() : '';
  const mDay = dRaw.match(/(\d{1,2})/);
  if (!mDay) return '';
  const day = Number(mDay[1]);
  const calYear = mNum >= 9 ? startYear : (startYear + 1);
  return calYear + '-' + (mNum < 10 ? '0' : '') + mNum + '-' + (day < 10 ? '0' : '') + day;
}

function findChronologicalInsertRow(values, cols, targetIso, startYear, skipRowNum) {
  let currentMonth = '';
  let seenAugust = false;
  for (let i = 1; i < values.length; i++) {
    const rowNum = i + 1;
    if (skipRowNum && rowNum === skipRowNum) continue;
    const row = values[i];
    const joined = row.join(' ');
    if (
      (joined.indexOf('סיכום') !== -1 && joined.indexOf('תקציב') !== -1) ||
      joined.indexOf('תקציב מתוכנן') !== -1 ||
      joined.indexOf('תקציב ספייר') !== -1
    ) {
      return { insertRow: rowNum, inheritedMonthAtInsert: '' };
    }
    const mRaw = cols.month !== -1 ? String(row[cols.month] || '').trim() : '';
    if (MONTHS_MAP[mRaw]) {
      currentMonth = mRaw;
      if (mRaw === 'אוגוסט') seenAugust = true;
    }
    let dRaw = cols.date !== -1 ? String(row[cols.date] || '').trim() : '';
    if (/^\d+\.0$/.test(dRaw)) dRaw = dRaw.slice(0, -2);
    if (targetIso && currentMonth && dRaw) {
      const rowIso = parseIsoDate(currentMonth, dRaw, startYear, seenAugust && currentMonth === 'ספטמבר');
      if (rowIso && rowIso > targetIso) {
        const nextRowHasBlankMonth = cols.month !== -1 && !mRaw;
        return {
          insertRow: rowNum,
          inheritedMonthAtInsert: nextRowHasBlankMonth ? currentMonth : ''
        };
      }
    }
  }
  return { insertRow: values.length + 1, inheritedMonthAtInsert: '' };
}

function handleUpdateRow(payload) {
  const role = getTokenRole(payload.token);
  if (role !== 'staff' && role !== 'helper') {
    return { ok: false, error: 'נדרשת התחברות לביצוע עריכה.' };
  }
  const year = String(payload.year || '').trim();
  const rowNum = Number(payload.row);
  const data = payload.data || {};
  if (!year || !rowNum || rowNum < 2) return { ok: false, error: 'שורה לא תקינה.' };

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss.getSheetByName(year);
    if (!sheet) return { ok: false, error: 'הגיליון לא נמצא.' };

    if (role === 'helper') {
      const rowIso = computeRowIsoDate(sheet, year, rowNum);
      const todayIso = Utilities.formatDate(new Date(), 'Asia/Jerusalem', 'yyyy-MM-dd');
      if (rowIso && rowIso < todayIso) {
        return { ok: false, error: 'עוזרי מדריך אינם יכולים לערוך מפגש שכבר עבר.' };
      }
    }

    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    const cols = mapColumns(headers);

    const setIfMapped = (colIdx, val) => {
      if (colIdx !== -1 && val !== undefined) {
        sheet.getRange(rowNum, colIdx + 1).setValue(val);
      }
    };

    if (role === 'staff') {
      setIfMapped(cols.month, data.month);
      setIfMapped(cols.date, data.date);
      setIfMapped(cols.event, data.event);
      setIfMapped(cols.speaker, data.speaker);
      setIfMapped(cols.content, data.content);
      setIfMapped(cols.notes, data.notes);
    }
    setIfMapped(cols.food, data.food);
    setIfMapped(cols.dishes, data.dishes);
    setIfMapped(cols.helpers, data.helpers);
    setIfMapped(cols.ongoing, data.ongoingRaw);
    setIfMapped(cols.other, data.otherRaw);
    setIfMapped(cols.copay, data.copayRaw);
    setIfMapped(cols.classification, data.classification);

    if (role === 'staff' && (data.date !== undefined || data.month !== undefined)) {
      const targetIso = computeRowIsoDate(sheet, year, rowNum);
      if (targetIso) {
        const startYear = YEAR_START_MAP[year] || 2026;
        const values = sheet.getDataRange().getValues();
        const dest = findChronologicalInsertRow(values, cols, targetIso, startYear, rowNum);
        if (dest.insertRow !== rowNum && dest.insertRow !== rowNum + 1) {
          if (dest.inheritedMonthAtInsert && cols.month !== -1) {
            sheet.getRange(dest.insertRow, cols.month + 1).setValue(dest.inheritedMonthAtInsert);
          }
          sheet.moveRows(sheet.getRange(rowNum, 1), dest.insertRow);
        }
      }
    }

    return { ok: true, message: 'השינויים נשמרו בהצלחה ב-Google Sheets!' };
  } finally {
    lock.releaseLock();
  }
}

function handleAddRow(payload) {
  if (!isValidStaffToken(payload.token)) {
    return { ok: false, error: 'נדרשת התחברות מדריכים להוספת אירוע.' };
  }
  const year = String(payload.year || '').trim();
  const data = payload.data || {};
  if (!year || !data.event) return { ok: false, error: 'נא להזין שם אירוע.' };

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss.getSheetByName(year);
    if (!sheet) return { ok: false, error: 'הגיליון לא נמצא.' };

    const values = sheet.getDataRange().getValues();
    const cols = mapColumns(values[0]);
    const startYear = YEAR_START_MAP[year] || 2026;
    const targetIso = data.isoDate || parseIsoDate(data.month, data.date, startYear, false);

    const pos = findChronologicalInsertRow(values, cols, targetIso, startYear, null);
    const insertRow = pos.insertRow;
    if (insertRow <= values.length) {
      sheet.insertRowBefore(insertRow);
    }

    const numCols = Math.max(values[0].length, 13);
    const newRow = new Array(numCols).fill('');
    const put = (idx, v) => { if (idx !== -1 && v !== undefined) newRow[idx] = v; };
    put(cols.month, data.month || '');
    put(cols.date, data.date || '');
    put(cols.event, data.event || '');
    put(cols.speaker, data.speaker || '');
    put(cols.content, data.content || '');
    put(cols.food, data.food || '');
    put(cols.dishes, data.dishes || '');
    put(cols.helpers, data.helpers || '');
    put(cols.ongoing, data.ongoingRaw || '');
    put(cols.other, data.otherRaw || '');
    put(cols.copay, data.copayRaw || '');
    put(cols.classification, data.classification || '');
    put(cols.notes, data.notes || '');

    sheet.getRange(insertRow, 1, 1, numCols).setValues([newRow]);
    if (pos.inheritedMonthAtInsert && cols.month !== -1) {
      sheet.getRange(insertRow + 1, cols.month + 1).setValue(pos.inheritedMonthAtInsert);
    }
    return { ok: true, row: insertRow, message: 'האירוע נוסף בהצלחה לגיליון לפי סדר התאריכים!' };
  } finally {
    lock.releaseLock();
  }
}

/**
 * פונקציית עזר חד-פעמית לסידור שורות קיימות בגיליון לפי סדר התאריכים.
 * ניתן להריץ ישירות מתוך עורך Apps Script.
 */
function sortCurrentYearSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const years = getYearSheets(ss);
  years.forEach(year => {
    const sheet = ss.getSheetByName(year);
    if (!sheet) return;
    const startYear = YEAR_START_MAP[year] || 2026;
    const values = sheet.getDataRange().getValues();
    if (values.length < 3) return;
    const cols = mapColumns(values[0]);

    let currentMonth = '';
    let seenAugust = false;
    const items = [];
    for (let i = 1; i < values.length; i++) {
      const row = values[i];
      const joined = row.join(' ');
      if (
        (joined.indexOf('סיכום') !== -1 && joined.indexOf('תקציב') !== -1) ||
        joined.indexOf('תקציב מתוכנן') !== -1 ||
        joined.indexOf('תקציב ספייר') !== -1
      ) {
        break;
      }
      const mRaw = cols.month !== -1 ? String(row[cols.month] || '').trim() : '';
      if (MONTHS_MAP[mRaw]) {
        currentMonth = mRaw;
        if (mRaw === 'אוגוסט') seenAugust = true;
      }
      let dRaw = cols.date !== -1 ? String(row[cols.date] || '').trim() : '';
      if (/^\d+\.0$/.test(dRaw)) dRaw = dRaw.slice(0, -2);
      const iso = (currentMonth && dRaw)
        ? parseIsoDate(currentMonth, dRaw, startYear, seenAugust && currentMonth === 'ספטמבר')
        : null;
      if (cols.month !== -1 && !mRaw && currentMonth && (dRaw || (cols.event !== -1 && row[cols.event]))) {
        row[cols.month] = currentMonth;
      }
      items.push({ iso: iso || '9999-99-99', origIdx: i, row: row });
    }
    if (!items.length) return;
    items.sort((a, b) => a.iso !== b.iso ? a.iso.localeCompare(b.iso) : (a.origIdx - b.origIdx));
    const sortedRows = items.map(x => x.row);
    sheet.getRange(2, 1, sortedRows.length, values[0].length).setValues(sortedRows);
  });
}

function handleDeleteRow(payload) {
  if (!isValidStaffToken(payload.token)) {
    return { ok: false, error: 'נדרשת התחברות מדריכים למחיקת אירוע.' };
  }
  const year = String(payload.year || '').trim();
  const rowNum = Number(payload.row);
  if (!year || !rowNum || rowNum < 2) return { ok: false, error: 'שורה לא תקינה.' };

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss.getSheetByName(year);
    if (!sheet) return { ok: false, error: 'הגיליון לא נמצא.' };
    if (rowNum > sheet.getLastRow()) return { ok: false, error: 'השורה לא קיימת בגיליון.' };

    const rowVals = sheet.getRange(rowNum, 1, 1, sheet.getLastColumn()).getValues()[0];
    const joined = rowVals.join(' ');
    if (joined.indexOf('סיכום') !== -1 && joined.indexOf('תקציב') !== -1) {
      return { ok: false, error: 'לא ניתן למחוק את שורת סיכום התקציב.' };
    }

    sheet.deleteRow(rowNum);
    return { ok: true, message: 'האירוע נמחק בהצלחה מ-Google Sheets!' };
  } finally {
    lock.releaseLock();
  }
}

/* ==================== ניהול לשונית ימי הולדת ==================== */

function readBirthdaysSheet(ss) {
  const sheet = ss.getSheetByName(BIRTHDAYS_SHEET_NAME);
  if (!sheet) return [];
  const values = sheet.getDataRange().getValues();
  const list = [];
  for (let i = 1; i < values.length; i++) {
    const r = values[i];
    const name = String(r[1] || '').trim();
    const month = String(r[2] || '').trim();
    const day = Number(r[3]) || 0;
    if (!name || !month || !day) continue;
    list.push({
      id: String(r[0] || ('b_' + i)),
      name: name,
      month: month,
      day: day,
      note: String(r[4] || '').trim(),
      source: 'custom'
    });
  }
  return list;
}

function handleAddBirthday(payload) {
  if (!isValidStaffToken(payload.token)) {
    return { ok: false, error: 'נדרשת הרשאת מדריכים.' };
  }
  const name = String(payload.name || '').trim().slice(0, 60);
  const month = String(payload.month || '').trim();
  const day = Number(payload.day);
  const note = String(payload.note || '').trim().slice(0, 140);
  if (!name || !MONTHS_MAP[month] || !day || day < 1 || day > 31) {
    return { ok: false, error: 'נא להזין שם, חודש ויום תקינים.' };
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    let sheet = ss.getSheetByName(BIRTHDAYS_SHEET_NAME);
    if (!sheet) {
      sheet = ss.insertSheet(BIRTHDAYS_SHEET_NAME);
      sheet.appendRow(['מזהה', 'שם', 'חודש', 'יום', 'הערה']);
      sheet.getRange(1, 1, 1, 5).setFontWeight('bold');
    }
    const id = 'b_' + Date.now();
    sheet.appendRow([id, name, month, day, note]);
    return { ok: true, id: id, message: 'יום ההולדת נשמר בגיליון! 🎂' };
  } finally {
    lock.releaseLock();
  }
}

function handleDeleteBirthday(payload) {
  if (!isValidStaffToken(payload.token)) {
    return { ok: false, error: 'נדרשת הרשאת מדריכים.' };
  }
  const id = String(payload.id || '').trim();
  if (!id) return { ok: false, error: 'מזהה חסר.' };

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss.getSheetByName(BIRTHDAYS_SHEET_NAME);
    if (!sheet) return { ok: true };
    const values = sheet.getDataRange().getValues();
    for (let i = 1; i < values.length; i++) {
      if (String(values[i][0]) === id) {
        sheet.deleteRow(i + 1);
        return { ok: true, message: 'הרשומה נמחקה.' };
      }
    }
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

/* ==================== סנכרון רשימת בני הנוער (פרטים אישיים) ==================== */

function getRosterSpreadsheet() {
  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (active && active.getSheetByName(ROSTER_DETAILS_TAB)) {
    return active;
  }
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('ROSTER_SPREADSHEET_ID') || DEFAULT_ROSTER_SPREADSHEET_ID;
  try {
    return SpreadsheetApp.openById(id);
  } catch (err) {
    return active;
  }
}

function cleanBidiStr(v) {
  return String(v === null || v === undefined ? '' : v)
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .trim();
}

function getRosterRowBgColor(grade, isActive) {
  if (!isActive) return '#F2F2F7';
  const g = String(grade || '').replace(/"/g, '״').trim();
  const map = {
    "ז'": '#E8F7FA',
    "ח'": '#E8F8ED',
    "ט'": '#FFF3E0',
    "י'": '#FFEBEF',
    'י״א': '#F5EBFB',
    'י״ב': '#E6F1FF'
  };
  return map[g] || '#FFFFFF';
}

function applyRosterRowStyle(sheet, rowNum, grade, isActive) {
  const numCols = Math.max(sheet.getLastColumn(), 11);
  const range = sheet.getRange(rowNum, 1, 1, numCols);
  range.setBackground(getRosterRowBgColor(grade, isActive));
  range.setFontColor(isActive ? '#1C1C1E' : '#8E8E93');
}

function readRosterSheet() {
  try {
    const ss = getRosterSpreadsheet();
    const sheet = ss.getSheetByName(ROSTER_DETAILS_TAB);
    if (!sheet) return [];
    const values = sheet.getDataRange().getValues();
    const list = [];
    let belowInactiveHeader = false;

    for (let i = 1; i < values.length; i++) {
      const r = values[i].map(cleanBidiStr);
      if (!r.some(Boolean)) continue;
      if (r[0] === 'לא פעילים') { belowInactiveHeader = true; continue; }

      let first = r[0] || '';
      let last = r[1] || '';
      if (!last && first.indexOf(' ') !== -1) {
        const parts = first.split(/\s+/);
        first = parts[0];
        last = parts.slice(1).join(' ');
      }
      const rawBdayCell = values[i][7];
      let bRaw = r[7] || '';
      if (rawBdayCell instanceof Date && !isNaN(rawBdayCell.getTime())) {
        bRaw = Utilities.formatDate(rawBdayCell, 'Asia/Jerusalem', 'dd/MM/yyyy');
      }
      let birthMonth = '', birthDay = null, birthYear = null;
      const numMatch = bRaw.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/);
      if (numMatch) {
        birthDay = Number(numMatch[1]);
        const mNum = Number(numMatch[2]);
        let yNum = Number(numMatch[3]);
        if (yNum < 100) yNum += (yNum > 30 ? 1900 : 2000);
        birthYear = yNum;
        for (const k in MONTHS_MAP) { if (MONTHS_MAP[k] === mNum) { birthMonth = k; break; } }
      } else {
        const mMatch = bRaw.match(/(\d{1,2})\s*ב?([א-ת]+)/);
        if (mMatch && MONTHS_MAP[mMatch[2]]) {
          birthDay = Number(mMatch[1]);
          birthMonth = mMatch[2];
        }
      }
      const consent = Boolean(r[8] && ['לא', 'חסר', '-', '0', 'false'].indexOf(r[8]) === -1);
      const statusStr = r[10] || '';
      const isHelper = Boolean(r[11] && ['לא', '-', '0', 'false', ''].indexOf(String(r[11]).trim()) === -1);
      let isActive = !belowInactiveHeader;
      if (statusStr === 'לא פעיל') isActive = false;
      else if (statusStr === 'פעיל') isActive = true;

      list.push({
        id: 'y_' + (i + 1),
        row: i + 1,
        firstName: first,
        lastName: last,
        grade: (r[2] || '').replace(/"/g, '״'),
        fatherName: r[3] || '',
        fatherPhone: r[4] || '',
        motherName: r[5] || '',
        motherPhone: r[6] || '',
        birthMonth: birthMonth,
        birthDay: birthDay,
        birthYear: birthYear,
        birthDateRaw: bRaw,
        parentConsent: consent,
        active: isActive,
        isHelper: isHelper,
        note: r[9] || ''
      });
    }
    return list;
  } catch (err) {
    return [];
  }
}

function sortRosterSheet(sheet, matchFirst, matchLast, matchGrade) {
  const GRADES_ORDER = ["ז'", "ח'", "ט'", "י'", 'י״א', 'י״ב'];
  const values = sheet.getDataRange().getValues();
  if (values.length < 2) return 2;

  const numCols = Math.max(values[0].length, 12);
  const activeRows = [];
  const inactiveRows = [];
  let belowInactiveHeader = false;

  for (let i = 1; i < values.length; i++) {
    const rawRow = values[i].slice(0, numCols);
    while (rawRow.length < numCols) rawRow.push('');
    const cleaned = rawRow.map(cleanBidiStr);
    if (!cleaned.some(Boolean)) continue;
    if (cleaned[0] === 'לא פעילים') { belowInactiveHeader = true; continue; }

    const gradeClean = (cleaned[2] || '').replace(/"/g, '״').trim();
    rawRow[2] = gradeClean;
    const statusStr = cleaned[10] || '';
    let isActive = !belowInactiveHeader;
    if (statusStr === 'לא פעיל') isActive = false;
    else if (statusStr === 'פעיל') isActive = true;
    rawRow[10] = isActive ? 'פעיל' : 'לא פעיל';

    const item = {
      row: rawRow,
      first: cleaned[0] || '',
      last: cleaned[1] || '',
      grade: gradeClean,
      active: isActive
    };
    if (isActive) activeRows.push(item);
    else inactiveRows.push(item);
  }

  const cmp = (a, b) => {
    const ga = GRADES_ORDER.indexOf(a.grade);
    const gb = GRADES_ORDER.indexOf(b.grade);
    const ia = ga === -1 ? 99 : ga;
    const ib = gb === -1 ? 99 : gb;
    if (ia !== ib) return ia - ib;
    const ln = a.last.localeCompare(b.last, 'he');
    if (ln !== 0) return ln;
    return a.first.localeCompare(b.first, 'he');
  };

  activeRows.sort(cmp);
  inactiveRows.sort(cmp);

  const outRows = [];
  const styles = [];
  activeRows.forEach(item => {
    outRows.push(item.row);
    styles.push({ grade: item.grade, active: true, header: false });
  });
  if (inactiveRows.length) {
    const hdr = new Array(numCols).fill('');
    hdr[0] = 'לא פעילים';
    outRows.push(hdr);
    styles.push({ grade: '', active: false, header: true });
    inactiveRows.forEach(item => {
      outRows.push(item.row);
      styles.push({ grade: item.grade, active: false, header: false });
    });
  }

  const lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    sheet.getRange(2, 1, lastRow - 1, numCols).clearContent().setBackground(null).setFontColor('#1C1C1E').setFontWeight('normal');
  }
  if (outRows.length) {
    sheet.getRange(2, 1, outRows.length, numCols).setValues(outRows);
    for (let j = 0; j < styles.length; j++) {
      const rNum = j + 2;
      const st = styles[j];
      const rng = sheet.getRange(rNum, 1, 1, numCols);
      if (st.header) {
        rng.setBackground('#ECECF1').setFontColor('#636366').setFontWeight('bold');
      } else {
        rng.setBackground(getRosterRowBgColor(st.grade, st.active))
          .setFontColor(st.active ? '#1C1C1E' : '#8E8E93')
          .setFontWeight('normal');
      }
    }
  }

  let matchedRow = 2;
  for (let j = 0; j < outRows.length; j++) {
    if (cleanBidiStr(outRows[j][0]) === matchFirst && cleanBidiStr(outRows[j][1]) === matchLast && cleanBidiStr(outRows[j][2]) === matchGrade) {
      matchedRow = j + 2;
      break;
    }
  }
  return matchedRow;
}

function getCurrentSchoolYearStart() {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  return m >= 9 ? y : (y - 1);
}

function getLastPromotedSchoolYear() {
  const props = PropertiesService.getScriptProperties();
  const raw = props.getProperty('LAST_PROMOTED_SCHOOL_YEAR');
  const n = Number(raw);
  return (n && n >= 2020) ? n : 2026;
}

function autoPromoteRosterIfNewSchoolYear() {
  const currentSchoolYear = getCurrentSchoolYearStart();
  const props = PropertiesService.getScriptProperties();
  const rawLast = props.getProperty('LAST_PROMOTED_SCHOOL_YEAR');
  if (!rawLast) {
    props.setProperty('LAST_PROMOTED_SCHOOL_YEAR', String(Math.max(2026, currentSchoolYear)));
    return false;
  }
  const lastYear = Number(rawLast) || 2026;
  const steps = currentSchoolYear - lastYear;
  if (steps <= 0) return false;

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const freshLast = Number(props.getProperty('LAST_PROMOTED_SCHOOL_YEAR')) || 2026;
    const freshSteps = currentSchoolYear - freshLast;
    if (freshSteps <= 0) return false;

    const ss = getRosterSpreadsheet();
    const sheet = ss.getSheetByName(ROSTER_DETAILS_TAB);
    if (!sheet) return false;

    const values = sheet.getDataRange().getValues();
    if (values.length < 2) {
      props.setProperty('LAST_PROMOTED_SCHOOL_YEAR', String(currentSchoolYear));
      return false;
    }

    const numCols = Math.max(values[0].length, 11);
    let belowInactive = false;
    let changed = false;

    for (let i = 1; i < values.length; i++) {
      const row = values[i];
      const first = cleanBidiStr(row[0]);
      if (first === 'לא פעילים') { belowInactive = true; continue; }
      const statusStr = cleanBidiStr(row[10] || '');
      const isActive = statusStr === 'לא פעיל' ? false : (statusStr === 'פעיל' ? true : !belowInactive);
      if (!isActive) continue;

      const gradeClean = cleanBidiStr(row[2] || '').replace(/"/g, '״').trim();
      const idx = GRADES_ORDER.indexOf(gradeClean);
      if (idx === -1) continue;

      const nextIdx = idx + freshSteps;
      if (nextIdx < GRADES_ORDER.length) {
        sheet.getRange(i + 1, 3).setValue(GRADES_ORDER[nextIdx]);
        changed = true;
      } else {
        sheet.getRange(i + 1, 11).setValue('לא פעיל');
        const oldNote = cleanBidiStr(row[9] || '');
        if (oldNote.indexOf('בוגר') === -1) {
          sheet.getRange(i + 1, 10).setValue(oldNote ? (oldNote + ' · בוגר/ת י״ב') : 'בוגר/ת י״ב');
        }
        changed = true;
      }
    }

    if (changed) {
      sortRosterSheet(sheet, '', '', '');
    }
    props.setProperty('LAST_PROMOTED_SCHOOL_YEAR', String(currentSchoolYear));
    return changed;
  } finally {
    lock.releaseLock();
  }
}

function handleUpsertPerson(payload, isNew) {
  if (!isValidStaffToken(payload.token)) {
    return { ok: false, error: 'נדרשת הרשאת מדריכים.' };
  }
  const p = payload.person || {};
  if (!p.firstName) return { ok: false, error: 'נא להזין שם פרטי.' };

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const ss = getRosterSpreadsheet();
    const sheet = ss.getSheetByName(ROSTER_DETAILS_TAB);
    if (!sheet) return { ok: false, error: 'לשונית "' + ROSTER_DETAILS_TAB + '" לא נמצאה.' };

    // Ensure column K & L headers exist
    if (sheet.getLastColumn() < 11 || !cleanBidiStr(sheet.getRange(1, 11).getValue())) {
      sheet.getRange(1, 11).setValue('סטטוס').setFontWeight('bold');
    }
    if (sheet.getLastColumn() < 12 || !cleanBidiStr(sheet.getRange(1, 12).getValue())) {
      sheet.getRange(1, 12).setValue('עוזר מדריך').setFontWeight('bold');
    }

    let bText = p.birthDateRaw || '';
    if (p.birthMonth && p.birthDay) {
      const mNum = MONTHS_MAP[p.birthMonth];
      if (p.birthYear && mNum) {
        bText = (Number(p.birthDay) < 10 ? '0' : '') + Number(p.birthDay) + '/' + (mNum < 10 ? '0' : '') + mNum + '/' + p.birthYear;
      } else {
        bText = p.birthDay + ' ב' + p.birthMonth;
      }
    }
    const isActive = p.active !== false;
    const gradeClean = String(p.grade || '').replace(/"/g, '״').trim();
    const rowData = [
      p.firstName || '',
      p.lastName || '',
      gradeClean,
      p.fatherName || '',
      p.fatherPhone || '',
      p.motherName || '',
      p.motherPhone || '',
      bText,
      p.parentConsent ? 'מאושר' : '',
      p.note || '',
      isActive ? 'פעיל' : 'לא פעיל',
      p.isHelper ? 'עוזר מדריך' : ''
    ];

    const targetRow = Number(p.row);
    if (!isNew && targetRow && targetRow >= 2) {
      sheet.getRange(targetRow, 1, 1, rowData.length).setValues([rowData]);
    } else {
      sheet.appendRow(rowData);
    }

    const sortedRow = sortRosterSheet(sheet, cleanBidiStr(p.firstName || ''), cleanBidiStr(p.lastName || ''), gradeClean);
    return {
      ok: true,
      row: sortedRow,
      roster: readRosterSheet(),
      message: isNew ? 'החניך נוסף לגיליון!' : 'פרטי החניך עודכנו בגיליון!'
    };
  } finally {
    lock.releaseLock();
  }
}

