'use strict';

/* ============================================
   鳥とん お店の設定(私用スマホ用・注文表示なし)
   受注ボード(board.js)の設定系だけを移植:
   🚀今から開店 / 受付時間帯 / 定休日・特別営業時間 /
   📆予約受付日 / 📝メニュー管理
   ============================================ */

let db = null;
let boardPassword = localStorage.getItem('toriton_board_pw') || '';
let stops = new Set();
let holidayWeekly = new Set();
let holidayDates = new Set();
let specialHours = new Map();
let reservationDays = [];
let newsItems = []; // お知らせ(新しい順)
let menuItems = [];
let menuEditingId = null;
let refreshPending = false;
let calY; // カレンダー表示中の年
let calM; // カレンダー表示中の月(0-11)

const $ = (id) => document.getElementById(id);

/* ── 小物 ── */
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}
function hmLabel(d) {
  const h = String(d.getHours()).padStart(2, '0');
  const m = String(d.getMinutes()).padStart(2, '0');
  return `${h}:${m}`;
}
function hmJST(iso) {
  return new Date(iso).toLocaleTimeString('ja-JP', {
    hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Tokyo',
  });
}
function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}
function minuteKey(t) {
  return Math.floor(new Date(t).getTime() / 60000);
}
function startOfDayLocal(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}
function isHoliday(mid) {
  const day = mid.getDay();
  if (holidayWeekly.has(day)) return true;
  const iso =
    mid.getFullYear() + '-' +
    String(mid.getMonth() + 1).padStart(2, '0') + '-' +
    String(mid.getDate()).padStart(2, '0');
  return holidayDates.has(iso);
}
function isoOfMid(mid) {
  return (
    mid.getFullYear() + '-' +
    String(mid.getMonth() + 1).padStart(2, '0') + '-' +
    String(mid.getDate()).padStart(2, '0')
  );
}
function atHM(mid, hm) {
  const [h, m] = hm.split(':').map(Number);
  return new Date(mid.getFullYear(), mid.getMonth(), mid.getDate(), h, m, 0, 0);
}
function nextBusinessDay(fromMid) {
  let d = new Date(fromMid.getTime());
  for (let i = 0; i < 30; i++) {
    d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
    if (!isHoliday(d)) return d;
  }
  return null;
}
function dayLabel(mid) {
  const wd = ['日', '月', '火', '水', '木', '金', '土'][mid.getDay()];
  return (mid.getMonth() + 1) + '/' + mid.getDate() + '(' + wd + ')';
}
function hoursFor(mid) {
  const s = specialHours.get(isoOfMid(mid));
  if (s) return { open: s.open, close: s.close };
  return { open: CONFIG.OPEN_TIME, close: CONFIG.CLOSE_TIME };
}
function chipsDay() {
  const todayMid = startOfToday();
  if (
    !isHoliday(todayMid) &&
    Date.now() < atHM(todayMid, hoursFor(todayMid).close).getTime()
  ) {
    return todayMid;
  }
  return nextBusinessDay(todayMid) || todayMid;
}

/* ── 通信(受注ボードと同じ操作係を共用) ── */
async function callAction(action, payload) {
  const r = await fetch(`${CONFIG.SUPABASE_URL}/functions/v1/board-action`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${CONFIG.SUPABASE_ANON_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ password: boardPassword, action, payload }),
  });
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, data };
}

/* ── 設定データ読み込み ── */
async function loadSettings() {
  const today = startOfToday().toISOString();
  const [sRes, hRes, mRes, spRes, rRes, nRes] = await Promise.all([
    db.from('pickup_slot_stops').select('slot_at').gte('slot_at', today),
    db.from('shop_holidays').select('kind,day_of_week,holiday_date'),
    db.from('menu_items').select('*').order('sort_no'),
    db.from('special_hours').select('*'),
    db.from('reservation_days').select('date'),
    db.from('news').select('id,body,image_url').order('id', { ascending: false }).limit(5),
  ]);
  stops = new Set((sRes.data || []).map((r) => minuteKey(r.slot_at)));
  holidayWeekly = new Set();
  holidayDates = new Set();
  (hRes.data || []).forEach((r) => {
    if (r.kind === 'weekly' && r.day_of_week != null) {
      holidayWeekly.add(Number(r.day_of_week));
    }
    if (r.kind === 'date' && r.holiday_date) {
      holidayDates.add(String(r.holiday_date));
    }
  });
  menuItems = mRes.data || [];
  specialHours = new Map();
  (spRes.data || []).forEach((r) => {
    if (r.date) {
      specialHours.set(String(r.date), { open: r.open_time, close: r.close_time });
    }
  });
  reservationDays = (rRes.data || []).map((r) => String(r.date));
  newsItems = nRes.data || [];
  $('conn-status').textContent = '✓ 更新 ' + hmLabel(new Date());

  const safe = (name, fn) => {
    try {
      fn();
    } catch (e) {
      console.error('[settings] 描画エラー(' + name + '):', e);
    }
  };
  safe('openNow', renderOpenNow);
  safe('slots', renderSlots);
  safe('holidays', renderHolidays);
  safe('reservations', renderReservations);
  safe('news', renderNews);
  safe('menu', renderMenuPanel);
}

/* ── 📣 お知らせ管理 ── */
function renderNews() {
  $('news-summary').textContent = newsItems.length
    ? `(${newsItems.length}件)`
    : '';
  $('news-list').innerHTML = newsItems.length
    ? newsItems
        .map(
          (n) =>
            `<div class="sh-row">${n.image_url ? '📷 ' : ''}${esc(n.body)} <button class="btn-shdel" data-newsdel="${n.id}" title="削除">🗑</button></div>`
        )
        .join('')
    : '<div class="holiday-label">未設定(「お知らせ」と聞かれたら営業時間のみ返します)</div>';

  // 写真を選ぶセレクト(メニュー品目から。写真は📝メニュー管理の📷で設定済みのものを)
  $('news-menu').innerHTML =
    '<option value="">📷写真なし</option>' +
    menuItems
      .map((m) => `<option value="${m.id}">📷${esc(m.name)}</option>`)
      .join('');
}

async function addNews() {
  const body = $('news-body').value.trim();
  if (!body) {
    alert('お知らせの内容を入力してください');
    return;
  }
  // 直接選んだ写真を優先、なければメニュー品目の写真
  const menuId = $('news-menu').value;
  const imageUrl =
    pendingNewsImage ||
    (menuId
      ? `${CONFIG.SUPABASE_URL}/storage/v1/object/public/menu-photos/${menuId}.jpg`
      : null);
  const { ok, data } = await callAction('news_add', { body, image_url: imageUrl });
  if (!ok) {
    alert('お知らせの追加に失敗しました: ' + (data.error || 'エラー'));
    return;
  }
  $('news-body').value = '';
  $('news-menu').value = '';
  pendingNewsImage = null;
  renderNewsPicked();
  refresh();
}

/* ── 📷直接:スマホの写真をそのままお知らせに添える ── */
let pendingNewsImage = null; // 直接選んだ写真のURL(追加まで保持)

async function uploadNewsPhoto(file) {
  let blob = file;
  try {
    blob = await compressImage(file); // 大きい写真は800pxに縮小
  } catch (e) { /* 圧縮できなければそのまま */ }
  if (blob && blob.size > 4 * 1024 * 1024) {
    alert('写真が大きすぎます(4MBまでの画像をお願いします)');
    return null;
  }
  const fd = new FormData();
  fd.append('password', boardPassword);
  fd.append('kind', 'news');
  fd.append('file', blob, 'news.jpg');
  const r = await fetch(`${CONFIG.SUPABASE_URL}/functions/v1/board-action`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${CONFIG.SUPABASE_ANON_KEY}` },
    body: fd,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    alert('写真のアップロードに失敗しました: ' + (data.error || 'エラー'));
    return null;
  }
  return data.url || null;
}

function renderNewsPicked() {
  const el = $('news-picked');
  if (pendingNewsImage) {
    el.hidden = false;
    el.innerHTML =
      '📸 写真を添付します <button class="btn-shdel" id="news-picked-clear" title="取り消し">🗑</button>';
    $('news-picked-clear').addEventListener('click', () => {
      pendingNewsImage = null;
      renderNewsPicked();
    });
  } else {
    el.hidden = true;
    el.innerHTML = '';
  }
}

async function removeNews(id) {
  const { ok, data } = await callAction('news_remove', { id });
  if (!ok) {
    alert('お知らせの削除に失敗しました: ' + (data.error || 'エラー'));
    return;
  }
  refresh();
}

function refresh() {
  if (refreshPending) return;
  refreshPending = true;
  setTimeout(() => {
    refreshPending = false;
    loadSettings().catch(() => {
      $('conn-status').textContent = '⚠ 通信エラー(再試行します)';
    });
  }, 400);
}

/* ── 受付時間帯チップ ── */
function daySlots(mid) {
  const out = [];
  const h = hoursFor(mid);
  const open = atHM(mid, h.open);
  const close = atHM(mid, h.close);
  const stepMs = CONFIG.SLOT_MINUTES * 60000;
  let t = open.getTime();
  while (t <= close.getTime()) {
    out.push(new Date(t));
    t += stepMs;
  }
  return out;
}
function renderSlots() {
  const day = chipsDay();
  const now = Date.now();
  const stoppedCount = daySlots(day).filter(
    (d) => d.getTime() >= now && stops.has(minuteKey(d))
  ).length;
  $('chips-date').textContent =
    `受付時間帯 ${dayLabel(day)}` +
    (stoppedCount > 0 ? ` ─ 🛑${stoppedCount}コマ停止中` : '');
  $('slot-chips').innerHTML = daySlots(day)
    .map((d) => {
      const past = d.getTime() < now;
      const stopped = stops.has(minuteKey(d));
      const cls = [
        'chip',
        past ? 'chip--past' : '',
        stopped ? 'chip--stop' : '',
      ].join(' ');
      return `<button class="${cls}" data-slot="${d.toISOString()}" ${past ? 'disabled' : ''}>${hmLabel(d)}</button>`;
    })
    .join('');
}
async function toggleSlot(iso) {
  const stopped = stops.has(minuteKey(iso));
  const { ok, data } = await callAction(
    stopped ? 'slot_resume' : 'slot_stop',
    { slot_at: iso }
  );
  if (!ok) {
    alert('時間帯の変更に失敗しました: ' + (data.error || 'エラー'));
    return;
  }
  refresh();
}

/* ── 定休日・臨時休業(カレンダー) ── */
function renderHolidays() {
  renderCalendar();
  renderSpecialHours();

  const todayIso = isoOfMid(startOfToday());
  const todayClosed = holidayDates.has(todayIso);
  const btn = $('today-holiday-btn');
  btn.textContent = todayClosed
    ? '✅ 今日の臨時休業を解除する'
    : '🌪 今日を臨時休業にする';
  btn.classList.toggle('btn-today-closure--on', todayClosed);
  $('closed-today-banner').hidden = !todayClosed;

  const upcoming = [...holidayDates].filter((d) => d >= todayIso).sort();
  const parts = [];
  if (todayClosed) parts.push('⛔本日休業');
  if (upcoming.length > 0) parts.push(`休業 ${upcoming.length}日`);
  $('holiday-summary').textContent = parts.length
    ? '📅 定休日・臨時休業 ─ ' + parts.join(' / ')
    : '📅 定休日・臨時休業(未設定)';
}

function renderCalendar() {
  if (calY === undefined) {
    const n = new Date();
    calY = n.getFullYear();
    calM = n.getMonth();
  }
  $('cal-title').textContent = calY + '年' + (calM + 1) + '月';

  const dayNames = ['日', '月', '火', '水', '木', '金', '土'];
  const first = new Date(calY, calM, 1);
  const lastDay = new Date(calY, calM + 1, 0).getDate();
  const todayIso = isoOfMid(startOfToday());

  let html = dayNames.map((d) => `<div class="cal-wd">${d}</div>`).join('');
  for (let i = 0; i < first.getDay(); i++) html += '<div></div>';
  for (let d = 1; d <= lastDay; d++) {
    const dt = new Date(calY, calM, d);
    const iso = isoOfMid(dt);
    const past = iso < todayIso;
    const isDate = holidayDates.has(iso);
    const isWk = holidayWeekly.has(dt.getDay());
    const cls = ['cal-day'];
    if (isDate) cls.push('cal-day--closed');
    else if (specialHours.has(iso)) cls.push('cal-day--special');
    else if (isWk) cls.push('cal-day--weekly');
    if (iso === todayIso) cls.push('cal-day--today');
    if (past) cls.push('cal-day--past');
    html +=
      `<div class="${cls.join(' ')}"` +
      (past ? '' : ` data-cal="${iso}"`) +
      `>${d}</div>`;
  }
  $('cal-grid').innerHTML = html;
}

async function toggleDateHoliday(iso) {
  const action = holidayDates.has(iso)
    ? 'holiday_remove_date'
    : 'holiday_add_date';
  const { ok, data } = await callAction(action, { date: iso });
  if (!ok) {
    alert('休業日の変更に失敗しました: ' + (data.error || 'エラー'));
    return;
  }
  refresh();
}

/* ── 特別営業時間 ── */
function renderSpecialHours() {
  const todayIso = isoOfMid(startOfToday());
  const dayNames = ['日', '月', '火', '水', '木', '金', '土'];
  const rows = [...specialHours.entries()]
    .filter(([d]) => d >= todayIso)
    .sort((a, b) => (a[0] < b[0] ? -1 : 1));
  $('sh-list').innerHTML = rows.length
    ? rows
        .map(([d, h]) => {
          const dt = new Date(d + 'T00:00:00');
          const wd = dayNames[dt.getDay()];
          const label =
            `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}(${wd}) ` +
            `${h.open}〜${h.close}`;
          return `<span class="holiday-pill holiday-pill--blue">${label}<button data-shdel="${d}" aria-label="削除">×</button></span>`;
        })
        .join('')
    : '<span class="holiday-empty">特別営業時間の設定はありません(通常 15:00〜19:00)</span>';
}

async function saveSpecialHours() {
  const date = $('sh-date').value;
  const open = $('sh-open').value;
  const close = $('sh-close').value;
  if (!date || !open || !close) {
    alert('日付と開店・閉店の時刻をすべて入力してください');
    return;
  }
  if (open >= close) {
    alert('閉店時刻は開店時刻より後にしてください');
    return;
  }
  const { ok, data } = await callAction('special_hours_save', {
    date,
    open_time: open,
    close_time: close,
  });
  if (!ok) {
    alert('保存に失敗しました: ' + (data.error || 'エラー'));
    return;
  }
  $('sh-date').value = '';
  $('sh-open').value = '';
  $('sh-close').value = '';
  refresh();
}

async function deleteSpecialHours(dateIso) {
  const { ok, data } = await callAction('special_hours_delete', { date: dateIso });
  if (!ok) {
    alert('削除に失敗しました: ' + (data.error || 'エラー'));
    return;
  }
  refresh();
}

/* ── 🚀 今から開店 ── */
function renderOpenNow() {
  const s = specialHours.get(isoOfMid(new Date()));
  $('open-now-status').textContent = s
    ? `今日: ${s.open}〜${s.close} で受付中`
    : `通常: ${CONFIG.OPEN_TIME}〜${CONFIG.CLOSE_TIME}`;
}

async function openNow() {
  const now = new Date();
  const open =
    String(now.getHours()).padStart(2, '0') + ':' +
    String(now.getMinutes()).padStart(2, '0');
  const close = $('open-now-close').value || CONFIG.CLOSE_TIME;
  if (open >= close) {
    alert(`閉店時刻(${close})を過ぎています`);
    return;
  }
  const btn = $('open-now-btn');
  btn.disabled = true;
  btn.textContent = '設定中…';
  const { ok, data } = await callAction('special_hours_save', {
    date: isoOfMid(now),
    open_time: open,
    close_time: close,
  });
  btn.disabled = false;
  btn.textContent = '今から開店';
  if (!ok) {
    alert('開店設定に失敗しました: ' + (data.error || 'エラー'));
    return;
  }
  refresh();
}

/* ── 📆 予約受付日 ── */
const RES_WD = ['日', '月', '火', '水', '木', '金', '土'];

function renderReservations() {
  const todayIso = isoOfMid(new Date());
  const future = reservationDays.filter((d) => d > todayIso).sort();
  $('reservation-summary').textContent = future.length
    ? `(${future.length}日)`
    : '';
  $('res-list').innerHTML = future.length
    ? future
        .map((d) => {
          const [y, m, day] = d.split('-').map(Number);
          const wd = RES_WD[new Date(y, m - 1, day).getDay()];
          return `<div class="sh-row">${m}/${day}(${wd}) <button class="btn-shdel" data-resdel="${d}" title="削除">🗑</button></div>`;
        })
        .join('')
    : '<div class="holiday-label">未設定(当日〜翌営業日の注文のみ受け付けます)</div>';
}

async function addReservation() {
  const date = $('res-date').value;
  if (!date) {
    alert('日付を選んでください');
    return;
  }
  const { ok, data } = await callAction('reservation_add', { date });
  if (!ok) {
    alert('予約日の追加に失敗しました: ' + (data.error || 'エラー'));
    return;
  }
  $('res-date').value = '';
  refresh();
}

async function removeReservation(date) {
  const { ok, data } = await callAction('reservation_remove', { date });
  if (!ok) {
    alert('予約日の削除に失敗しました: ' + (data.error || 'エラー'));
    return;
  }
  refresh();
}

/* ── 📝 メニュー管理 ── */
function renderMenuPanel() {
  const cats = [];
  const map = new Map();
  menuItems.forEach((r) => {
    if (!map.has(r.category)) {
      map.set(r.category, []);
      cats.push(r.category);
    }
    map.get(r.category).push(r);
  });
  $('menu-panel').innerHTML = cats.length
    ? cats
        .map(
          (c) => `
      <div class="menu-cat">${esc(c)}</div>
      ${map
        .get(c)
        .map(
          (r) => `
      <div class="menu-row ${r.available ? '' : 'menu-row--off'}">
        <span class="menu-row__name">${esc(r.name)}${(Array.isArray(r.options) ? r.options : [])
          .map((o) => `<div class="menu-row__opt">└ ${esc(o.name)} +¥${Number(o.price).toLocaleString()}</div>`)
          .join('')}</span>
        <span class="menu-row__price">¥${Number(r.price).toLocaleString()}</span>
        <button class="menu-chip ${r.available ? 'menu-chip--on' : 'menu-chip--off'}" data-mtoggle="${r.id}">${r.available ? '販売中' : '売り切れ'}</button>
        <button class="menu-chip" data-mphoto="${r.id}" title="写真を変更">📷</button>
        <button class="menu-chip" data-medit="${r.id}" title="編集">✏️</button>
        <button class="menu-chip" data-mdel="${r.id}" title="削除">🗑</button>
        <button class="menu-chip" data-mup="${r.id}" title="一つ上へ">↑</button>
        <button class="menu-chip" data-mdown="${r.id}" title="一つ下へ">↓</button>
      </div>`
        )
        .join('')}`
        )
        .join('')
    : '<span class="holiday-empty">メニューがまだありません</span>';

  $('cat-list').innerHTML = cats
    .map((c) => `<option value="${esc(c)}"></option>`)
    .join('');
  $('menu-summary').textContent = `─ ${menuItems.length}品目`;
}

async function menuToggle(id) {
  const item = menuItems.find((m) => m.id === id);
  if (!item) return;
  const { ok, data } = await callAction('menu_toggle', {
    id,
    available: !item.available,
  });
  if (!ok) {
    alert('変更に失敗しました: ' + (data.error || 'エラー'));
    return;
  }
  refresh();
}

async function menuDelete(id) {
  const item = menuItems.find((m) => m.id === id);
  if (!item) return;
  if (!confirm(`「${item.name}」をメニューから削除します。よろしいですか?`)) return;
  const { ok, data } = await callAction('menu_delete', { id });
  if (!ok) {
    alert('削除に失敗しました: ' + (data.error || 'エラー'));
    return;
  }
  refresh();
}

// 並べ替え(↑↓で隣と入れ替え→順番を1〜に振り直して保存)
async function menuMove(id, dir) {
  const ids = menuItems.map((m) => m.id);
  const idx = ids.indexOf(id);
  const to = idx + dir;
  if (idx < 0 || to < 0 || to >= ids.length) return;
  [ids[idx], ids[to]] = [ids[to], ids[idx]];
  const { ok, data } = await callAction('menu_reorder', { ids });
  if (!ok) {
    alert('順番の変更に失敗しました: ' + (data.error || 'エラー'));
    return;
  }
  refresh();
}

function menuEdit(id) {
  const item = menuItems.find((m) => m.id === id);
  if (!item) return;
  menuEditingId = id;
  $('menu-cat').value = item.category;
  $('menu-name').value = item.name;
  $('menu-price').value = item.price;
  $('menu-options').value = (Array.isArray(item.options) ? item.options : [])
    .map((o) => `${o.name}=${o.price}`)
    .join('、');
  $('menu-save-btn').textContent = '更新';
  $('menu-cancel-btn').hidden = false;
  $('menu-details').open = true;
}

function menuEditReset() {
  menuEditingId = null;
  $('menu-cat').value = '';
  $('menu-name').value = '';
  $('menu-price').value = '';
  $('menu-options').value = '';
  $('menu-save-btn').textContent = '追加';
  $('menu-cancel-btn').hidden = true;
}

async function menuSave() {
  const category = $('menu-cat').value.trim();
  const name = $('menu-name').value.trim();
  const price = Number($('menu-price').value);
  if (!category || !name || !Number.isInteger(price) || price <= 0) {
    alert('カテゴリ・品名・価格(半角数字)を入力してください');
    return;
  }

  const rawOpts = $('menu-options').value.trim();
  let options = null;
  if (rawOpts) {
    options = [];
    rawOpts.split(/[、,]/).forEach((part) => {
      const m = part.split(/[=＝]/);
      if (m.length === 2 && m[0].trim() && Number(m[1]) >= 0) {
        options.push({ name: m[0].trim(), price: Number(m[1]) });
      }
    });
    if (options.length === 0) {
      alert('オプションの書き方: 名前=追加料金(例:柚子胡椒=50)');
      return;
    }
  }

  const sortNo = menuItems.length
    ? Math.max(...menuItems.map((m) => Number(m.sort_no) || 0)) + 1
    : 1;
  const payload = menuEditingId
    ? { id: menuEditingId, category, name, price, options }
    : { category, name, price, sort_no: sortNo, options };
  const { ok, data } = await callAction('menu_save', payload);
  if (!ok) {
    alert('保存に失敗しました: ' + (data.error || 'エラー'));
    return;
  }
  menuEditReset();
  refresh();
}

/* ── メニュー写真 ── */
let photoTargetId = null;

async function compressImage(file) {
  const img = await createImageBitmap(file);
  const max = 800;
  let w = img.width;
  let h = img.height;
  if (w > h && w > max) { h = Math.round((h * max) / w); w = max; }
  else if (h > max) { w = Math.round((w * max) / h); h = max; }
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d').drawImage(img, 0, 0, w, h);
  return await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.82));
}

async function uploadMenuPhoto(id, file) {
  let blob = file;
  try {
    blob = await compressImage(file);
  } catch (e) { /* 圧縮できなければそのまま */ }
  if (blob && blob.size > 4 * 1024 * 1024) {
    alert('写真が大きすぎます(4MBまでの画像をお願いします)');
    return;
  }
  const fd = new FormData();
  fd.append('password', boardPassword);
  fd.append('id', String(id));
  fd.append('file', blob, 'photo.jpg');
  const r = await fetch(`${CONFIG.SUPABASE_URL}/functions/v1/board-action`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${CONFIG.SUPABASE_ANON_KEY}` },
    body: fd,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    alert('写真のアップロードに失敗しました: ' + (data.error || 'エラー'));
    return;
  }
  refresh();
}

/* ── イベント配線 ── */
document.addEventListener('click', (ev) => {
  const t = ev.target.closest(
    '[data-slot],[data-cal],[data-calnav],[data-mtoggle],[data-medit],[data-mdel],[data-mphoto],[data-mup],[data-mdown],[data-shdel],[data-resdel],[data-newsdel]'
  );
  if (!t) return;
  if (t.dataset.slot) toggleSlot(t.dataset.slot);
  if (t.dataset.cal) toggleDateHoliday(t.dataset.cal);
  if (t.dataset.calnav) {
    calM += Number(t.dataset.calnav);
    if (calM < 0) { calM = 11; calY--; }
    if (calM > 11) { calM = 0; calY++; }
    renderCalendar();
  }
  if (t.dataset.mtoggle) menuToggle(Number(t.dataset.mtoggle));
  if (t.dataset.medit) menuEdit(Number(t.dataset.medit));
  if (t.dataset.mdel) menuDelete(Number(t.dataset.mdel));
  if (t.dataset.mup) menuMove(Number(t.dataset.mup), -1);
  if (t.dataset.mdown) menuMove(Number(t.dataset.mdown), 1);
  if (t.dataset.mphoto) {
    photoTargetId = Number(t.dataset.mphoto);
    $('menu-photo-input').value = '';
    $('menu-photo-input').click();
  }
  if (t.dataset.shdel) deleteSpecialHours(t.dataset.shdel);
  if (t.dataset.resdel) removeReservation(t.dataset.resdel);
  if (t.dataset.newsdel) removeNews(Number(t.dataset.newsdel));
});
$('menu-photo-input').addEventListener('change', (ev) => {
  const f = ev.target.files && ev.target.files[0];
  if (f && photoTargetId) uploadMenuPhoto(photoTargetId, f);
  ev.target.value = '';
});
$('open-now-btn').addEventListener('click', openNow);
$('news-add-btn').addEventListener('click', addNews);
$('news-pick-btn').addEventListener('click', () => {
  $('news-photo-input').value = '';
  $('news-photo-input').click();
});
$('news-photo-input').addEventListener('change', async (ev) => {
  const f = ev.target.files && ev.target.files[0];
  ev.target.value = '';
  if (!f) return;
  const btn = $('news-pick-btn');
  btn.disabled = true;
  btn.textContent = 'アップ中…';
  const url = await uploadNewsPhoto(f);
  btn.disabled = false;
  btn.textContent = '📷直接';
  if (url) {
    pendingNewsImage = url;
    $('news-menu').value = '';
    renderNewsPicked();
  }
});
$('news-menu').addEventListener('change', () => {
  // 品目を選んだら直接写真は取り消し(どちらか一方)
  if ($('news-menu').value) {
    pendingNewsImage = null;
    renderNewsPicked();
  }
});
$('res-add-btn').addEventListener('click', addReservation);
$('sh-save-btn').addEventListener('click', saveSpecialHours);
$('menu-save-btn').addEventListener('click', menuSave);
$('menu-cancel-btn').addEventListener('click', menuEditReset);
$('today-holiday-btn').addEventListener('click', () => {
  toggleDateHoliday(isoOfMid(startOfToday()));
});

/* ── 合言葉ロック(ボードと同じ合言葉・同じ端末記憶を共用) ── */
$('unlock-btn').addEventListener('click', async () => {
  const pw = $('pw-input').value.trim();
  if (!pw) {
    alert('合言葉を入力してください');
    return;
  }
  const prev = boardPassword;
  boardPassword = pw;
  const { ok } = await callAction('ping');
  if (!ok) {
    boardPassword = prev;
    alert('パスワードが違います(ボードと同じ合言葉です)');
    return;
  }
  localStorage.setItem('toriton_board_pw', pw);
  $('lock').hidden = true;
  loadSettings().catch(() => {});
});
$('pw-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('unlock-btn').click();
});

/* ── 起動 ── */
(async function init() {
  db = window.supabase.createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_ANON_KEY);
  if (boardPassword) {
    const { ok } = await callAction('ping');
    if (ok) {
      loadSettings().catch(() => {});
      return;
    }
  }
  $('lock').hidden = false;
})();
