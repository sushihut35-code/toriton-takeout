'use strict';

/* 鳥とん お知らせページ(設定アプリで書いた内容・写真つきを新しい順に表示) */

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function dateLabel(iso) {
  const d = new Date(iso);
  const wd = ['日', '月', '火', '水', '木', '金', '土'][d.getDay()];
  return `${d.getMonth() + 1}/${d.getDate()}(${wd}) ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

(async function init() {
  const list = document.getElementById('news-list');
  if (!CONFIG.SUPABASE_URL || !CONFIG.SUPABASE_ANON_KEY || !window.supabase) {
    list.innerHTML = '<div class="news-card"><div class="news-body">ただいま準備中です。しばらくお待ちください。</div></div>';
    return;
  }
  try {
    const db = window.supabase.createClient(
      CONFIG.SUPABASE_URL,
      CONFIG.SUPABASE_ANON_KEY
    );
    const { data } = await db
      .from('news')
      .select('body,image_url,created_at')
      .order('id', { ascending: false })
      .limit(30);
    if (!data || data.length === 0) {
      list.innerHTML =
        '<div class="news-card"><div class="news-body">今のところ特にお知らせはありません。<br>ご注文はLINEの「注文する」からどうぞ♡</div></div>';
      return;
    }
    list.innerHTML = data
      .map(
        (n) => `
      <div class="news-card">
        ${n.image_url ? `<img class="news-img" src="${esc(n.image_url)}" alt="" onerror="this.remove()">` : ''}
        <div class="news-body">${esc(n.body)}</div>
        <div class="news-date">${dateLabel(n.created_at)}</div>
      </div>`
      )
      .join('');
  } catch (e) {
    list.innerHTML = '<div class="news-card"><div class="news-body">お知らせの読み込みに失敗しました。しばらくしてからもう一度お開きください。</div></div>';
  }
})();
