/**
 * KYSPC 주일 주차 스탬프 — Google Sheets + Apps Script 웹앱
 *
 * 시트
 *  - Members  : member_key | name | phone | stamps | total_parks | coupons_redeemed | last_park_date | updated_at
 *  - Logs     : timestamp | date_ny | member_key | name | phone | action | note
 *  - Settings : key | value  (admin_pin, coupon_title, stamps_required, sunday_only)
 *
 * API (GET · POST 모두 지원, GET 에 callback=함수명 을 주면 JSONP)
 *  - ?api=status&name=..&phone=..      → 본인 스탬프 현황 + 설정(주일 전용 여부, 필요 스탬프 수, 쿠폰 이름)
 *  - ?api=stamp&name=..&phone=..       → 스탬프 1개 적립 (America/New_York 날짜 기준 같은 날 1인 1회)
 *  - ?api=redeem&name=..&phone=..      → 4/4 쿠폰 사용 완료 처리 (REDEEM 기록, 스탬프 0 으로 리셋)
 *  - ?api=admin_list&pin=..            → 전체 성도 현황 + 최근 내역 + 설정
 *  - ?api=admin_delete&pin=..&member_key=.. | log_row=.. | all=true
 *  - ?api=admin_settings&pin=..&sunday_only=true|false&stamps_required=..&coupon_title=..
 *
 * 본인 식별: 이름(공백 제거·소문자) + 전화번호 뒤 4자리.
 *   전화번호는 숫자 10자리(또는 1+10자리) 또는 뒤 4자리만 받는다.
 *   어느 쪽을 넣어도 member_key 는 이름+뒤4자리로 같아진다. 전체 번호를 받으면 Members.phone 에 저장한다.
 */

var TZ = 'America/New_York';
var MEMBERS_SHEET = 'Members';
var LOGS_SHEET = 'Logs';
var SETTINGS_SHEET = 'Settings';
var MEMBER_HEADERS = ['member_key', 'name', 'phone', 'stamps', 'total_parks', 'coupons_redeemed', 'last_park_date', 'updated_at'];
var LOG_HEADERS = ['timestamp', 'date_ny', 'member_key', 'name', 'phone', 'action', 'note'];
var SETTINGS_HEADERS = ['key', 'value'];
var DEFAULT_ADMIN_PIN = 'ADMIN_PIN_HERE';
var DEFAULT_COUPON_TITLE = '샬롬 카페 쿠폰 1장';
var DEFAULT_STAMPS_REQUIRED = '4';
var DEFAULT_SUNDAY_ONLY = 'true';
var LOG_LIMIT = 200;

/* ─────────────────────────  웹앱 진입점  ───────────────────────── */

function doGet(e) {
  return respond_(e, true);
}

function doPost(e) {
  return respond_(e, false);
}

function respond_(e, isGet) {
  var params = {};
  var p = (e && e.parameter) ? e.parameter : {};
  for (var k in p) {
    if (p[k] !== '' && p[k] !== null && p[k] !== undefined) params[k] = p[k];
  }
  if (!isGet && e && e.postData && e.postData.contents) {
    var body = null;
    try { body = JSON.parse(e.postData.contents); } catch (err) { body = null; }
    if (body && typeof body === 'object') {
      for (var b in body) params[b] = body[b];
    }
  }

  var out;
  try {
    out = route_(params);
  } catch (err) {
    out = { ok: false, error: '서버 오류: ' + errText_(err) };
  }

  var json = JSON.stringify(out);
  var cb = String(params.callback || '').trim();
  if (cb && /^[A-Za-z_$][A-Za-z0-9_$.]*$/.test(cb)) {
    return ContentService.createTextOutput(cb + '(' + json + ');')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(json)
    .setMimeType(ContentService.MimeType.JSON);
}

function route_(params) {
  var api = String(params.api || params.action || 'status').trim().toLowerCase();
  if (!api || api === 'status') return status_(params);
  if (api === 'stamp') return stamp_(params);
  if (api === 'redeem') return redeem_(params);
  if (api === 'admin_list' || api === 'adminlist') return adminList_(params);
  if (api === 'admin_delete' || api === 'admindelete') return adminDelete_(params);
  if (api === 'admin_settings' || api === 'adminsettings') return adminSettings_(params);
  return { ok: false, error: '알 수 없는 요청입니다: ' + api };
}

/* ─────────────────────────  본인 현황  ───────────────────────── */

function status_(params) {
  var conf = readConfig_();
  var today = localToday_();
  var ident = identify_(firstParam_(params, ['name', 'Name']), firstParam_(params, ['phone', 'Phone']), false);

  var out = {
    ok: true,
    today: today,
    isSunday: isSunday_(today),
    sundayOnly: conf.sundayOnly,
    stampsRequired: conf.stampsRequired,
    couponTitle: conf.couponTitle,
    serverTime: serverTime_()
  };

  if (ident.error) {
    out.keyError = ident.error;
    return out;
  }
  if (!ident.key) return out;

  var sheet = getMembersSheet_();
  var m = findMember_(sheet, ident.key);
  out.member = m ? publicMember_(m, conf, today) : publicMember_({
    memberKey: ident.key, name: ident.name, phone: ident.phone,
    stamps: 0, totalParks: 0, couponsRedeemed: 0, lastParkDate: '', updatedAt: '', rowIndex: 0
  }, conf, today);
  out.exists = !!m;
  return out;
}

/* ─────────────────────────  스탬프 적립  ───────────────────────── */

function stamp_(params) {
  var nameRaw = String(firstParam_(params, ['name', 'Name']) || '').trim();
  var ident = identify_(nameRaw, firstParam_(params, ['phone', 'Phone']), true);
  if (ident.error) return { ok: false, error: ident.error };

  var lock = LockService.getScriptLock();
  try {
    if (!lock.tryLock(10000)) {
      return { ok: false, error: '요청이 몰리고 있습니다. 잠시 후 다시 시도해 주세요.' };
    }
  } catch (err) {
    return { ok: false, error: '잠시 후 다시 시도해 주세요.' };
  }

  try {
    var conf = readConfig_();
    var today = localToday_();

    if (conf.sundayOnly && !isSunday_(today)) {
      return {
        ok: false,
        error: '주일(일요일)에만 스탬프를 적립할 수 있습니다. 주일 예배 후 다시 스캔해 주세요.',
        today: today,
        isSunday: false
      };
    }

    var sheet = getMembersSheet_();
    var members = readMembers_(sheet);
    var m = null;
    for (var i = 0; i < members.length; i++) {
      if (members[i].memberKey === ident.key) { m = members[i]; break; }
    }

    if (m && m.lastParkDate === today) {
      return {
        ok: false,
        error: '오늘은 이미 스탬프를 적립하셨습니다. 주일 1회만 적립됩니다.',
        alreadyToday: true,
        member: publicMember_(m, conf, today)
      };
    }

    if (m && m.stamps >= conf.stampsRequired) {
      return {
        ok: false,
        error: '🎉 쿠폰이 이미 준비되어 있습니다. 샬롬 카페에서 쿠폰 사용 완료를 누른 뒤 다음 스탬프를 적립해 주세요.',
        couponReady: true,
        member: publicMember_(m, conf, today)
      };
    }

    var now = serverTime_();
    var stamps = (m ? m.stamps : 0) + 1;
    var totalParks = (m ? m.totalParks : 0) + 1;
    var couponsRedeemed = m ? m.couponsRedeemed : 0;
    var phoneToStore = (ident.phone.length === 10)
      ? ident.phone
      : ((m && m.phone.length === 10) ? m.phone : ident.phone);

    if (m) {
      sheet.getRange(m.rowIndex, 1, 1, MEMBER_HEADERS.length).setValues([[
        m.memberKey, ident.name, phoneToStore, stamps, totalParks, couponsRedeemed, today, now
      ]]);
    } else {
      var nextRow = sheet.getLastRow() + 1;
      sheet.getRange(nextRow, 1, 1, MEMBER_HEADERS.length).setNumberFormat('@');
      sheet.getRange(nextRow, 1, 1, MEMBER_HEADERS.length).setValues([[
        ident.key, ident.name, phoneToStore, stamps, totalParks, couponsRedeemed, today, now
      ]]);
    }

    var couponIssued = stamps >= conf.stampsRequired;
    var note = couponIssued
      ? stamps + '/' + conf.stampsRequired + ' 달성 · 쿠폰 발급 (' + conf.couponTitle + ')'
      : '스탬프 ' + stamps + '/' + conf.stampsRequired;
    appendLog_(now, today, ident.key, ident.name, phoneToStore, 'STAMP', note);

    var updated = {
      memberKey: ident.key, name: ident.name, phone: phoneToStore,
      stamps: stamps, totalParks: totalParks, couponsRedeemed: couponsRedeemed,
      lastParkDate: today, updatedAt: now, rowIndex: m ? m.rowIndex : sheet.getLastRow()
    };

    return {
      ok: true,
      issued: true,
      couponIssued: couponIssued,
      message: couponIssued
        ? '🎉 스탬프 ' + conf.stampsRequired + '/' + conf.stampsRequired + ' 달성! ' + conf.couponTitle + ' 이(가) 발급되었습니다.'
        : '스탬프 ' + stamps + '/' + conf.stampsRequired + ' 적립 완료!',
      stamp: stamps,
      stampsRequired: conf.stampsRequired,
      today: today,
      serverTime: now,
      member: publicMember_(updated, conf, today)
    };
  } finally {
    try { lock.releaseLock(); } catch (e2) {}
  }
}

/* ─────────────────────────  쿠폰 사용 완료  ───────────────────────── */

function redeem_(params) {
  var ident = identify_(firstParam_(params, ['name', 'Name']), firstParam_(params, ['phone', 'Phone']), true);
  if (ident.error) return { ok: false, error: ident.error };

  var lock = LockService.getScriptLock();
  try {
    if (!lock.tryLock(10000)) {
      return { ok: false, error: '요청이 몰리고 있습니다. 잠시 후 다시 시도해 주세요.' };
    }
  } catch (err) {
    return { ok: false, error: '잠시 후 다시 시도해 주세요.' };
  }

  try {
    var conf = readConfig_();
    var today = localToday_();
    var sheet = getMembersSheet_();
    var m = findMember_(sheet, ident.key);
    if (!m) return { ok: false, error: '스탬프 기록을 찾을 수 없습니다.' };

    if (m.stamps < conf.stampsRequired) {
      return {
        ok: false,
        error: '아직 쿠폰이 발급되지 않았습니다. (스탬프 ' + m.stamps + '/' + conf.stampsRequired + ')',
        member: publicMember_(m, conf, today)
      };
    }

    var now = serverTime_();
    var couponsRedeemed = m.couponsRedeemed + 1;
    sheet.getRange(m.rowIndex, 1, 1, MEMBER_HEADERS.length).setValues([[
      m.memberKey, m.name, m.phone, 0, m.totalParks, couponsRedeemed, m.lastParkDate, now
    ]]);
    appendLog_(now, today, m.memberKey, m.name, m.phone, 'REDEEM', '쿠폰 사용 완료 · ' + conf.couponTitle);

    var updated = {
      memberKey: m.memberKey, name: m.name, phone: m.phone,
      stamps: 0, totalParks: m.totalParks, couponsRedeemed: couponsRedeemed,
      lastParkDate: m.lastParkDate, updatedAt: now, rowIndex: m.rowIndex
    };

    return {
      ok: true,
      redeemed: true,
      message: '쿠폰 사용 완료! 스탬프가 0/' + conf.stampsRequired + ' 로 새로 시작합니다.',
      member: publicMember_(updated, conf, today)
    };
  } finally {
    try { lock.releaseLock(); } catch (e2) {}
  }
}

/* ─────────────────────────  관리자  ───────────────────────── */

function adminList_(params) {
  var conf = readConfig_();
  if (!checkPin_(params, conf)) return { ok: false, error: '관리자 PIN이 맞지 않습니다.' };

  var today = localToday_();
  var members = readMembers_(getMembersSheet_());
  var outMembers = [];
  var totalParks = 0, couponsRedeemed = 0, activeCoupons = 0, stampsHeld = 0;
  for (var i = 0; i < members.length; i++) {
    var m = members[i];
    totalParks += m.totalParks;
    couponsRedeemed += m.couponsRedeemed;
    stampsHeld += m.stamps;
    if (m.stamps >= conf.stampsRequired) activeCoupons++;
    outMembers.push(publicMember_(m, conf, today));
  }
  outMembers.sort(function (a, b) {
    var ka = a.updated_at || '', kb = b.updated_at || '';
    if (ka !== kb) return ka < kb ? 1 : -1;
    return 0;
  });

  var limit = parseInt(params.limit, 10);
  if (isNaN(limit) || limit < 1) limit = LOG_LIMIT;
  if (limit > 1000) limit = 1000;
  var logs = readLogs_(getLogsSheet_());
  var outLogs = [];
  var stampsToday = 0;
  for (var j = 0; j < logs.length; j++) {
    if (logs[j].action === 'STAMP' && logs[j].dateNy === today) stampsToday++;
  }
  for (var k = logs.length - 1; k >= 0 && outLogs.length < limit; k--) {
    var l = logs[k];
    outLogs.push({
      row: l.rowIndex,
      timestamp: l.timestamp,
      date_ny: l.dateNy,
      member_key: l.memberKey,
      name: l.name,
      phone: l.phone,
      action: l.action,
      note: l.note
    });
  }

  return {
    ok: true,
    today: today,
    isSunday: isSunday_(today),
    settings: {
      sunday_only: conf.sundayOnly,
      stamps_required: conf.stampsRequired,
      coupon_title: conf.couponTitle
    },
    stats: {
      members: outMembers.length,
      totalParks: totalParks,
      stampsHeld: stampsHeld,
      couponsRedeemed: couponsRedeemed,
      activeCoupons: activeCoupons,
      stampsToday: stampsToday,
      logs: logs.length
    },
    members: outMembers,
    logs: outLogs,
    serverTime: serverTime_()
  };
}

function adminDelete_(params) {
  var conf = readConfig_();
  if (!checkPin_(params, conf)) return { ok: false, error: '관리자 PIN이 맞지 않습니다.' };

  var lock = LockService.getScriptLock();
  try {
    if (!lock.tryLock(10000)) return { ok: false, error: '요청이 몰리고 있습니다. 잠시 후 다시 시도해 주세요.' };
  } catch (err) {
    return { ok: false, error: '잠시 후 다시 시도해 주세요.' };
  }

  try {
    var memberKey = String(firstParam_(params, ['member_key', 'memberKey', 'key']) || '').trim();
    var logRow = parseInt(firstParam_(params, ['log_row', 'logRow', 'row']), 10);
    var all = isTrue_(firstParam_(params, ['all', 'reset']));

    if (all) {
      var ms = getMembersSheet_();
      if (ms.getLastRow() > 1) ms.deleteRows(2, ms.getLastRow() - 1);
      var ls = getLogsSheet_();
      if (ls.getLastRow() > 1) ls.deleteRows(2, ls.getLastRow() - 1);
      return { ok: true, deleted: 'all', message: '모든 스탬프 기록과 내역을 지웠습니다.' };
    }

    if (!isNaN(logRow) && logRow >= 2) {
      var logsSheet = getLogsSheet_();
      if (logRow > logsSheet.getLastRow()) return { ok: false, error: '해당 내역을 찾을 수 없습니다.' };
      logsSheet.deleteRow(logRow);
      return { ok: true, deleted: 'log', log_row: logRow, message: '내역 1건을 지웠습니다.' };
    }

    if (memberKey) {
      var mSheet = getMembersSheet_();
      var members = readMembers_(mSheet);
      var removedMember = 0;
      for (var i = members.length - 1; i >= 0; i--) {
        if (members[i].memberKey === memberKey) {
          mSheet.deleteRow(members[i].rowIndex);
          removedMember++;
        }
      }
      var lSheet = getLogsSheet_();
      var logs = readLogs_(lSheet);
      var removedLogs = 0;
      for (var j = logs.length - 1; j >= 0; j--) {
        if (logs[j].memberKey === memberKey) {
          lSheet.deleteRow(logs[j].rowIndex);
          removedLogs++;
        }
      }
      if (!removedMember && !removedLogs) return { ok: false, error: '해당 성도 기록을 찾을 수 없습니다.' };
      return {
        ok: true, deleted: 'member', member_key: memberKey,
        removedMember: removedMember, removedLogs: removedLogs,
        message: '기록을 지웠습니다. (성도 ' + removedMember + '건, 내역 ' + removedLogs + '건)'
      };
    }

    return { ok: false, error: '지울 대상을 지정해 주세요. (member_key / log_row / all)' };
  } finally {
    try { lock.releaseLock(); } catch (e2) {}
  }
}

function adminSettings_(params) {
  var conf = readConfig_();
  if (!checkPin_(params, conf)) return { ok: false, error: '관리자 PIN이 맞지 않습니다.' };

  var sheet = getOrCreateSheet_(getSs_(), SETTINGS_SHEET, SETTINGS_HEADERS, false);
  var changed = [];

  if (params.sunday_only !== undefined && params.sunday_only !== '') {
    var v = isTrue_(params.sunday_only);
    setSetting_(sheet, 'sunday_only', v ? 'true' : 'false');
    changed.push('sunday_only=' + (v ? 'true' : 'false'));
  }
  if (params.stamps_required !== undefined && params.stamps_required !== '') {
    var n = parseInt(params.stamps_required, 10);
    if (isNaN(n) || n < 1 || n > 20) return { ok: false, error: 'stamps_required 는 1~20 사이 숫자여야 합니다.' };
    setSetting_(sheet, 'stamps_required', String(n));
    changed.push('stamps_required=' + n);
  }
  if (params.coupon_title !== undefined && String(params.coupon_title).trim() !== '') {
    var title = String(params.coupon_title).trim().substring(0, 80);
    setSetting_(sheet, 'coupon_title', title);
    changed.push('coupon_title=' + title);
  }

  if (!changed.length) return { ok: false, error: '바꿀 설정이 없습니다.' };
  var conf2 = readConfig_();
  return {
    ok: true,
    changed: changed,
    settings: {
      sunday_only: conf2.sundayOnly,
      stamps_required: conf2.stampsRequired,
      coupon_title: conf2.couponTitle
    }
  };
}

/* ─────────────────────────  시트  ───────────────────────── */

function getSs_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('스프레드시트에 연결된 스크립트가 아닙니다.');
  return ss;
}

function getOrCreateSheet_(ss, name, headers, first) {
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    var all = ss.getSheets();
    var blank = null;
    for (var i = 0; i < all.length; i++) {
      var s = all[i];
      if (s.getName() === 'Sheet1' && s.getLastRow() === 0 && s.getLastColumn() <= 1) { blank = s; break; }
    }
    if (first && blank) {
      blank.setName(name);
      sheet = blank;
    } else {
      sheet = ss.insertSheet(name);
    }
  }

  if (headers && headers.length) {
    var same = true;
    if (sheet.getLastRow() === 0) {
      same = false;
    } else {
      var cur = sheet.getRange(1, 1, 1, headers.length).getValues()[0];
      for (var j = 0; j < headers.length; j++) {
        if (String(cur[j] || '').trim() !== headers[j]) { same = false; break; }
      }
    }
    if (!same) sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    if (sheet.getFrozenRows() < 1) sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold');
  }
  return sheet;
}

function getMembersSheet_() {
  var ss = getSs_();
  var sheet = getOrCreateSheet_(ss, MEMBERS_SHEET, MEMBER_HEADERS, true);
  var maxRows = sheet.getMaxRows();
  if (maxRows > 1) {
    sheet.getRange(2, 1, maxRows - 1, 1).setNumberFormat('@'); // member_key 텍스트
    sheet.getRange(2, 3, maxRows - 1, 1).setNumberFormat('@'); // phone 텍스트(앞자리 0 유지)
    sheet.getRange(2, 7, maxRows - 1, 1).setNumberFormat('@'); // last_park_date 텍스트
  }
  sheet.setColumnWidth(1, 170);
  sheet.setColumnWidth(2, 110);
  sheet.setColumnWidth(3, 130);
  sheet.setColumnWidth(8, 140);
  return sheet;
}

function getLogsSheet_() {
  var ss = getSs_();
  var sheet = getOrCreateSheet_(ss, LOGS_SHEET, LOG_HEADERS, false);
  var maxRows = sheet.getMaxRows();
  if (maxRows > 1) {
    sheet.getRange(2, 1, maxRows - 1, 1).setNumberFormat('@');
    sheet.getRange(2, 2, maxRows - 1, 1).setNumberFormat('@');
    sheet.getRange(2, 3, maxRows - 1, 1).setNumberFormat('@');
    sheet.getRange(2, 5, maxRows - 1, 1).setNumberFormat('@');
  }
  sheet.setColumnWidth(1, 140);
  sheet.setColumnWidth(2, 100);
  sheet.setColumnWidth(3, 170);
  sheet.setColumnWidth(4, 110);
  sheet.setColumnWidth(5, 130);
  sheet.setColumnWidth(6, 90);
  sheet.setColumnWidth(7, 260);
  return sheet;
}

function readMembers_(sheet) {
  var out = [];
  var last = sheet.getLastRow();
  if (last < 2) return out;
  var values = sheet.getRange(2, 1, last - 1, MEMBER_HEADERS.length).getValues();
  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    var key = String(row[0] || '').trim();
    if (!key) continue;
    out.push({
      rowIndex: i + 2,
      memberKey: key,
      name: String(row[1] || '').trim(),
      phone: cellText_(row[2]),
      stamps: toInt_(row[3]),
      totalParks: toInt_(row[4]),
      couponsRedeemed: toInt_(row[5]),
      lastParkDate: normDate_(row[6]),
      updatedAt: cellText_(row[7])
    });
  }
  return out;
}

function findMember_(sheet, key) {
  var members = readMembers_(sheet);
  for (var i = 0; i < members.length; i++) {
    if (members[i].memberKey === key) return members[i];
  }
  return null;
}

function readLogs_(sheet) {
  var out = [];
  var last = sheet.getLastRow();
  if (last < 2) return out;
  var values = sheet.getRange(2, 1, last - 1, LOG_HEADERS.length).getValues();
  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    var action = String(row[5] || '').trim();
    if (!action) continue;
    out.push({
      rowIndex: i + 2,
      timestamp: cellText_(row[0]),
      dateNy: normDate_(row[1]),
      memberKey: String(row[2] || '').trim(),
      name: String(row[3] || '').trim(),
      phone: cellText_(row[4]),
      action: action,
      note: String(row[6] || '').trim()
    });
  }
  return out;
}

/* ─────────────────────────  Settings  ───────────────────────── */

function readConfig_() {
  var ss = getSs_();
  var sheet = getOrCreateSheet_(ss, SETTINGS_SHEET, SETTINGS_HEADERS, false);
  var map = {};
  var last = sheet.getLastRow();
  if (last > 1) {
    var rows = sheet.getRange(2, 1, last - 1, 2).getValues();
    for (var i = 0; i < rows.length; i++) {
      var key = String(rows[i][0] || '').trim();
      if (!key) continue;
      map[key] = rows[i][1];
    }
  }

  var adminPin = String(map['admin_pin'] === undefined || map['admin_pin'] === null ? '' : map['admin_pin']).trim().replace(/^'/, '');
  if (!adminPin) { adminPin = DEFAULT_ADMIN_PIN; setSetting_(sheet, 'admin_pin', "'" + adminPin); }

  var couponTitle = String(map['coupon_title'] === undefined || map['coupon_title'] === null ? '' : map['coupon_title']).trim();
  if (!couponTitle) { couponTitle = DEFAULT_COUPON_TITLE; setSetting_(sheet, 'coupon_title', couponTitle); }

  var reqRaw = String(map['stamps_required'] === undefined || map['stamps_required'] === null ? '' : map['stamps_required']).trim();
  var stampsRequired = parseInt(reqRaw, 10);
  if (isNaN(stampsRequired) || stampsRequired < 1 || stampsRequired > 20) {
    stampsRequired = parseInt(DEFAULT_STAMPS_REQUIRED, 10);
    setSetting_(sheet, 'stamps_required', DEFAULT_STAMPS_REQUIRED);
  }

  var sundayOnly;
  if (map['sunday_only'] === undefined || map['sunday_only'] === null || String(map['sunday_only']).trim() === '') {
    sundayOnly = true;
    setSetting_(sheet, 'sunday_only', DEFAULT_SUNDAY_ONLY);
  } else {
    sundayOnly = isTrue_(map['sunday_only']);
  }

  return {
    adminPin: adminPin,
    couponTitle: couponTitle,
    stampsRequired: stampsRequired,
    sundayOnly: sundayOnly
  };
}

function setSetting_(sheet, key, value) {
  var last = sheet.getLastRow();
  if (last > 1) {
    var rows = sheet.getRange(2, 1, last - 1, 1).getValues();
    for (var i = 0; i < rows.length; i++) {
      if (String(rows[i][0] || '').trim() === key) {
        sheet.getRange(i + 2, 2).setNumberFormat('@');
        sheet.getRange(i + 2, 2).setValue(value);
        return;
      }
    }
  }
  var r = sheet.getLastRow() + 1;
  sheet.getRange(r, 1, 1, 2).setNumberFormat('@');
  sheet.getRange(r, 1, 1, 2).setValues([[key, value]]);
}

/* ─────────────────────────  로그 · 본인 확인  ───────────────────────── */

function appendLog_(timestamp, dateNy, memberKey, name, phone, action, note) {
  var sheet = getLogsSheet_();
  var r = sheet.getLastRow() + 1;
  sheet.getRange(r, 1, 1, LOG_HEADERS.length).setNumberFormat('@');
  sheet.getRange(r, 1, 1, LOG_HEADERS.length).setValues([[timestamp, dateNy, memberKey, name, phone, action, note]]);
}

/**
 * 이름·전화번호 정규화.
 * name  : 표시용 그대로(공백 정리, 60자 제한)
 * phone : 숫자 10자리(1+10자리는 끝 10자리) 또는 4자리 → last4 기준 키.
 * 반환  : { error } 또는 { key, name, phone, last4 }
 */
function identify_(nameValue, phoneValue, strict) {
  var name = String(nameValue || '').replace(/\s+/g, ' ').trim();
  if (!name) return strict ? { error: '이름을 입력해 주세요.' } : {};
  if (name.length > 60) name = name.substring(0, 60);

  var digits = String(phoneValue || '').replace(/\D/g, '');
  if (!digits) return strict ? { error: '전화번호를 입력해 주세요.' } : {};
  if (digits.length === 11 && digits.charAt(0) === '1') digits = digits.substring(1);
  if (digits.length !== 4 && digits.length !== 10) {
    return strict ? { error: '전화번호는 숫자 10자리 또는 뒤 4자리를 입력해 주세요.' } : {};
  }
  var last4 = digits.substring(digits.length - 4);
  var nameKey = name.replace(/\s+/g, '').toLowerCase();
  return {
    key: nameKey + '|' + last4,
    name: name,
    phone: digits,
    last4: last4
  };
}

function publicMember_(m, conf, today) {
  var couponReady = m.stamps >= conf.stampsRequired;
  return {
    member_key: m.memberKey,
    name: m.name,
    phone: m.phone,
    stamps: m.stamps,
    stamps_required: conf.stampsRequired,
    total_parks: m.totalParks,
    coupons_redeemed: m.couponsRedeemed,
    last_park_date: m.lastParkDate,
    updated_at: m.updatedAt,
    coupon_ready: couponReady,
    coupon_title: conf.couponTitle,
    stamped_today: m.lastParkDate === today,
    can_stamp_today: !couponReady && m.lastParkDate !== today && (!conf.sundayOnly || isSunday_(today))
  };
}

function checkPin_(params, conf) {
  var pin = String(firstParam_(params, ['pin', 'Pin']) || '').trim().replace(/^'/, '');
  return !!pin && pin === conf.adminPin;
}

/* ─────────────────────────  값 다듬기  ───────────────────────── */

function firstParam_(params, names) {
  for (var i = 0; i < names.length; i++) {
    var v = params[names[i]];
    if (v !== undefined && v !== null && String(v).trim() !== '') return v;
  }
  return '';
}

function cellText_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'yyyy-MM-dd HH:mm:ss');
  return String(v === null || v === undefined ? '' : v).trim();
}

function toInt_(v) {
  var n = parseInt(String(v === null || v === undefined ? '' : v).replace(/[^\d-]/g, ''), 10);
  return isNaN(n) ? 0 : n;
}

function isTrue_(v) {
  if (v === true) return true;
  var s = String(v === null || v === undefined ? '' : v).trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes' || s === 'y' || s === '예' || s === '켜기' || s === 'on';
}

function normDate_(value) {
  if (value instanceof Date) return Utilities.formatDate(value, TZ, 'yyyy-MM-dd');
  var s = String(value || '').trim();
  if (!s) return '';
  var m = s.match(/(\d{4})[-./](\d{1,2})[-./](\d{1,2})/);
  if (!m) return '';
  return m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
}

function localToday_() {
  return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
}

function serverTime_() {
  return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss');
}

function isSunday_(dateStr) {
  var m = String(dateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  return new Date(Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10))).getUTCDay() === 0;
}

function errText_(err) {
  if (!err) return '알 수 없는 오류';
  return String(err.message || err);
}

/* ─────────────────────────  관리용  ───────────────────────── */

/** 에디터에서 직접 실행: 탭·헤더·기본 설정을 만들고 요약을 로그에 남긴다. */
function setup() {
  var conf = readConfig_();
  var membersSheet = getMembersSheet_();
  var logsSheet = getLogsSheet_();
  var ss = getSs_();
  var info = {
    spreadsheet: ss.getUrl(),
    spreadsheetId: ss.getId(),
    adminPin: conf.adminPin,
    couponTitle: conf.couponTitle,
    stampsRequired: conf.stampsRequired,
    sundayOnly: conf.sundayOnly,
    today: localToday_(),
    isSunday: isSunday_(localToday_()),
    members: readMembers_(membersSheet).length,
    logs: readLogs_(logsSheet).length
  };
  Logger.log(JSON.stringify(info, null, 2));
  return info;
}

/** 스탬프·내역 전체를 지운다(테스트 정리용). */
function clearAll() {
  var ms = getMembersSheet_();
  if (ms.getLastRow() > 1) ms.deleteRows(2, ms.getLastRow() - 1);
  var ls = getLogsSheet_();
  if (ls.getLastRow() > 1) ls.deleteRows(2, ls.getLastRow() - 1);
  return { ok: true };
}
