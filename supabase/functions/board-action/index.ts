// 鳥とん 受注ボード用 エッジファンクション「board-action」
// 役割:
//   1) 新規注文を店主のLINEへ即プッシュ通知(スマホ完結運用)
//   2) パスワード認証つきで注文の確定・受渡済み・時間帯ストップを処理
//   3) 時間変更を伴う確定の時だけお客のLINEへ調整通知
//
// 必要なシークレット(Supabase管理画面で設定):
//   OWNER_LINE_USER_ID          店主のLINEユーザーID(Ufdeb... 形式)
//   LINE_CHANNEL_ACCESS_TOKEN   LINE Developersのチャネルアクセストークン(長期)
//   BOARD_PASSWORD              ボードを開く時の合言葉(自分で決める)

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const BOARD_URL = "https://sushihut35-code.github.io/toriton-takeout/board.html";

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

function json(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

function hmJST(iso: string): string {
  return new Date(iso).toLocaleTimeString("ja-JP", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Asia/Tokyo",
  });
}

// 受取時刻のラベル(今日なら時刻のみ、それ以外は日付つき)
function pickupLabelJST(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const hm = hmJST(iso);
  const fmt = (x: Date) =>
    x.toLocaleDateString("ja-JP", {
      timeZone: "Asia/Tokyo",
      month: "numeric",
      day: "numeric",
    });
  if (fmt(d) === fmt(now)) return hm;
  const wd = d.toLocaleDateString("ja-JP", {
    timeZone: "Asia/Tokyo",
    weekday: "short",
  });
  return `${fmt(d)}(${wd}) ${hm}`;
}

async function linePush(token: string, to: string, text: string) {
  if (!token || !to) return false;
  try {
    const r = await fetch("https://api.line.me/v2/bot/message/push", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ to, messages: [{ type: "text", text }] }),
    });
    return r.ok;
  } catch (_e) {
    return false; // 通知失敗してもDBの更新は取り消さない
  }
}

// ── Web Push(無料の着信通知) ──
// VAPID鍵。公開鍵はコードに埋め込み、秘密鍵だけSupabaseシークレット(VAPID_PRIVATE_KEY)。
const VAPID_PUBLIC =
  "BETH9QOzSpwX_CvfgpUI04rraZFaa5tEVgjezUOoUEwR7Q7SIeCHEyifjBevruc3JEAUT7TErnbog5_jnRHFrWE";
const VAPID_SUBJECT = "mailto:toriton@sushihut35-code.github.io";

/* eslint-ignore deno-lint */
let webpushLib: any = null;
let webpushTried = false;
async function getWebPush(): Promise<any> {
  if (webpushTried) return webpushLib;
  webpushTried = true;
  try {
    // 貼り付け事故対策:空白・改行・引用符・"Value:"等の前置き・末尾の=を掃除
    const privRaw = Deno.env.get("VAPID_PRIVATE_KEY") ?? "";
    const priv = privRaw
      .replace(/[\s"'`]/g, "")
      .replace(/^(Value:|VAPID_PRIVATE_KEY[=:]?)/i, "")
      .replace(/=+$/, "");
    if (!priv) {
      console.error("[push] VAPID_PRIVATE_KEY が未設定(LINE予備のみで動作)");
      return null;
    }
    const mod: any = await import("npm:web-push@3.6.7");
    const wp = mod.default ?? mod;
    wp.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, priv);
    webpushLib = wp;
    console.log("[push] web-pushライブラリの読み込みOK");
  } catch (e) {
    console.error("[push] web-pushの初期化に失敗:", e);
    webpushLib = null; // ライブラリが動かない環境でもLINEで凌ぐ
  }
  return webpushLib;
}

// 登録済みの全端末へWeb Push。送れた通数を返す(0=届く端末なし)
async function webPushAll(
  db: any,
  title: string,
  body: string,
  tag: string
): Promise<number> {
  const wp = await getWebPush();
  if (!wp) return 0;
  const { data: subs, error: subsErr } = await db
    .from("push_subs")
    .select("endpoint,p256dh,auth");
  if (subsErr) {
    console.error("[push] push_subsの読み取り失敗:", subsErr.message);
    return 0;
  }
  console.log(`[push] 登録端末=${(subs ?? []).length}件`);
  let sent = 0;
  for (const s of subs ?? []) {
    try {
      await wp.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify({ title, body, tag, url: BOARD_URL }),
        { TTL: 300 }
      );
      sent++;
    } catch (e: any) {
      console.error(
        "[push] 送信失敗:",
        (e && e.statusCode) || "",
        (e && (e.body || e.message)) || e
      );
      const code = e && e.statusCode;
      if (code === 404 || code === 410) {
        // 通知登録が古い端末は自動掃除
        await db.from("push_subs").delete().eq("endpoint", s.endpoint);
      }
    }
  }
  console.log(`[push] 送信OK=${sent}件 / ${title}`);
  return sent;
}

// 🔴 合言葉の総当たり対策用(IPごとの失敗カウント・簡易レート制限)
const pwFailures = new Map<
  string,
  { count: number; firstFail: number; blockedUntil: number }
>();

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  const db = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );

  // ── 写真のアップロード(multipart/form-data で受ける) ──
  // kind=news:お知らせ用の任意写真(メニューと無関係) それ以外:品目IDの写真
  const contentType = req.headers.get("content-type") ?? "";
  if (contentType.includes("multipart/form-data")) {
    const boardPw = Deno.env.get("BOARD_PASSWORD") ?? "";
    const form = await req.formData().catch(() => null);
    if (!form) return json({ error: "bad form" }, 400);
    if (!boardPw || String(form.get("password") ?? "") !== boardPw) {
      return json({ error: "unauthorized" }, 401);
    }
    const file = form.get("file");
    if (!(file instanceof File)) {
      return json({ error: "bad payload" }, 400);
    }
    if (file.size > 4 * 1024 * 1024) {
      return json({ error: "写真が大きすぎます(4MBまで)" }, 400);
    }
    const kind = String(form.get("kind") ?? "");
    let path: string;
    if (kind === "news") {
      path = `news-${Date.now()}.jpg`;
    } else {
      const id = Number(form.get("id"));
      if (!Number.isInteger(id) || id <= 0) {
        return json({ error: "bad payload" }, 400);
      }
      path = `${id}.jpg`;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const { error: upErr } = await db.storage
      .from("menu-photos")
      .upload(path, bytes, {
        contentType: "image/jpeg",
        upsert: true,
      });
    if (upErr) return json({ error: upErr.message }, 500);
    if (kind === "news") {
      const url = `${Deno.env.get("SUPABASE_URL")}/storage/v1/object/public/menu-photos/${path}`;
      console.log(`[photo] お知らせ用写真を追加(${Math.round(file.size / 1024)}KB)`);
      return json({ ok: true, url });
    }
    console.log(`[photo] 品目${path}の写真を更新(${Math.round(file.size / 1024)}KB)`);
    return json({ ok: true });
  }

  const body = await req.json().catch(() => ({}));
  const password = String(body.password ?? "");
  const action = String(body.action ?? "");
  const payload = body.payload ?? {};

  const token = Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN") ?? "";

  // notify_owner / nag_unconfirmed は注文フォームやcronから呼ぶためパスワード不要。
  // いたずら対策は action 側で行う(新規注文のみ・再通知は間隔を空ける)
  const isPublicAction =
    action === "notify_owner" ||
    action === "nag_unconfirmed" ||
    action === "my_last_order" ||
    action === "order_create";
  const boardPassword = Deno.env.get("BOARD_PASSWORD") ?? "";
  if (!isPublicAction) {
    // 🔴 合言葉の総当たり対策(簡易レート制限):
    // 同一IPから10分以内に5回失敗→10分間そのIPを拒否。
    // 注意: Edge Functionsのインスタンス内メモリなので完璧ではないが、ゼロより遥かにマシ
    const clientIp =
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
    const now = Date.now();
    const entry = pwFailures.get(clientIp);
    if (entry && entry.blockedUntil > now) {
      return json(
        { error: "too many attempts. try again later" },
        429
      );
    }
    if (!boardPassword || password !== boardPassword) {
      const cur = entry && now - entry.firstFail < 600000 ? entry : null;
      const count = (cur?.count ?? 0) + 1;
      if (count >= 5) {
        pwFailures.set(clientIp, {
          count,
          firstFail: cur?.firstFail ?? now,
          blockedUntil: now + 600000,
        });
      } else {
        pwFailures.set(clientIp, {
          count,
          firstFail: cur?.firstFail ?? now,
          blockedUntil: 0,
        });
      }
      return json({ error: "unauthorized" }, 401);
    }
    // 成功したらカウントをクリア
    if (entry) pwFailures.delete(clientIp);
  }

  switch (action) {
    // パスワード確認用
    case "ping":
      return json({ ok: true });

    // ── 今日の注文一覧(ボード用・合言葉認証・要注意情報つき) ──
    case "orders_today": {
      const today = String(payload.today ?? "");
      if (!/^\d{4}-\d{2}-\d{2}T/.test(today)) {
        return json({ error: "bad payload" }, 400);
      }
      const { data, error } = await db
        .from("takeout_orders")
        .select("*")
        .gte("pickup_at", today)
        .order("pickup_at");
      if (error) return json({ error: error.message }, 500);
      const orders = data ?? [];
      // 要注意台帳の情報を結合(該当者のみ)
      const uids = [
        ...new Set(orders.map((o: any) => o.line_user_id).filter(Boolean)),
      ];
      const flags: Record<string, any> = {};
      if (uids.length > 0) {
        const { data: cs } = await db
          .from("customers")
          .select("line_user_id,memo,blocked")
          .in("line_user_id", uids);
        (cs ?? []).forEach((c: any) => {
          flags[c.line_user_id] = c;
        });
      }
      // 注文回数(常連度)を集計
      const visits: Record<string, number> = {};
      if (uids.length > 0) {
        const { data: vc } = await db
          .from("takeout_orders")
          .select("line_user_id,count()")
          .in("line_user_id", uids);
        (vc ?? []).forEach((r: any) => {
          if (r.line_user_id) {
            visits[r.line_user_id] = Number(r.count) || 0;
          }
        });
      }
      const enriched = orders.map((o: any) => ({
        ...o,
        customer_flag: o.line_user_id ? flags[o.line_user_id] ?? null : null,
        order_count: o.line_user_id ? visits[o.line_user_id] ?? null : null,
      }));
      return json({ ok: true, orders: enriched });
    }

    // ── 注文の受付(フォームから・ブロックされているお客様は受け付けない) ──
    case "order_create": {
      // 本人確認:LIFFのアクセストークンをLINE本体に検証させ、サーバー側で本人IDを導出する。
      // クライアント申告の line_user_id はなりすまし可能なので使わない(my_last_orderと同じ方式)
      const at = String(payload.access_token ?? "");
      if (!at) return json({ error: "unauthorized" }, 401);
      let uid = "";
      try {
        // 注意: /verify は sub を返さない。本人ID(sub)は /userinfo(Bearer)で得る
        const v = await fetch("https://api.line.me/oauth2/v2.1/userinfo", {
          headers: { Authorization: `Bearer ${at}` },
        });
        if (!v.ok) return json({ error: "invalid token" }, 401);
        const j = await v.json();
        uid = String(j.sub ?? "");
      } catch (_e) {
        return json({ error: "verify failed" }, 500);
      }
      if (!uid) return json({ error: "invalid token" }, 401);
      const name = String(payload.customer_name ?? "").trim();
      const phone = String(payload.phone ?? "").trim() || null;
      const pickupAt = new Date(String(payload.pickup_at ?? ""));
      const rawItems = Array.isArray(payload.items) ? payload.items : [];
      if (
        !name ||
        isNaN(pickupAt.getTime()) ||
        rawItems.length === 0 ||
        rawItems.length > 50
      ) {
        return json({ error: "bad payload" }, 400);
      }
      // 🔴 金額のサーバー側検証(なりすまし金額改ざん防止):
      // クライアント申告のprice/totalは信用せず、menu_itemsの価格で再計算する
      const { data: menuRows, error: menuErr } = await db
        .from("menu_items")
        .select("name,price,available");
      if (menuErr) {
        return json({ error: "menu lookup failed" }, 500);
      }
      const menuMap = new Map<string, any>();
      for (const m of menuRows ?? []) {
        menuMap.set(String(m.name).trim(), m);
      }
      const verifiedItems: { name: string; price: number; qty: number }[] = [];
      let serverTotal = 0;
      for (const it of rawItems) {
        const iname = String(it?.name ?? "").trim();
        const qty = Number(it?.qty);
        if (!iname || !Number.isInteger(qty) || qty < 1 || qty > 99) {
          return json({ error: "bad payload" }, 400);
        }
        const menu = menuMap.get(iname);
        if (!menu) {
          return json({ error: `menu item not found: ${iname}` }, 400);
        }
        if (!menu.available) {
          return json({ error: `sold out: ${iname}` }, 400);
        }
        const price = Number(menu.price);
        verifiedItems.push({ name: iname, price, qty });
        serverTotal += price * qty;
      }
      if (serverTotal <= 0 || serverTotal > 10000000) {
        return json({ error: "invalid total" }, 400);
      }
      const total = serverTotal;
      const items = verifiedItems;
      // 要注意台帳の照合(ブロック中なら拒否)
      if (uid) {
        const { data: c } = await db
          .from("customers")
          .select("blocked")
          .eq("line_user_id", uid)
          .maybeSingle();
        if (c && c.blocked) {
          return json({ error: "blocked" }, 403);
        }
      }
      const { data: ins, error } = await db
        .from("takeout_orders")
        .insert({
          line_user_id: uid,
          customer_name: name,
          phone,
          pickup_at: pickupAt.toISOString(),
          items,
          total,
        })
        .select("id")
        .single();
      if (error || !ins) {
        return json({ error: error.message || "insert failed" }, 500);
      }
      return json({ ok: true, id: ins.id });
    }

    // ── 要注意顧客の管理(ボードから) ──
    case "customer_flag": {
      const uid = String(payload.line_user_id ?? "");
      const memo = String(payload.memo ?? "").trim();
      if (!uid || !memo) {
        return json({ error: "bad payload" }, 400);
      }
      const { data: c } = await db
        .from("customers")
        .select("blocked")
        .eq("line_user_id", uid)
        .maybeSingle();
      const row: any = {
        line_user_id: uid,
        memo,
        updated_at: new Date().toISOString(),
      };
      if (c) row.blocked = c.blocked;
      const { error } = await db
        .from("customers")
        .upsert(row, { onConflict: "line_user_id" });
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    case "customer_block": {
      const uid = String(payload.line_user_id ?? "");
      const blocked = !!payload.blocked;
      if (!uid) return json({ error: "bad payload" }, 400);
      const { data: c } = await db
        .from("customers")
        .select("memo")
        .eq("line_user_id", uid)
        .maybeSingle();
      const row: any = {
        line_user_id: uid,
        blocked,
        updated_at: new Date().toISOString(),
      };
      if (c) row.memo = c.memo;
      else if (blocked) row.memo = "ブロック";
      const { error } = await db
        .from("customers")
        .upsert(row, { onConflict: "line_user_id" });
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    case "customers_list": {
      const { data, error } = await db
        .from("customers")
        .select("line_user_id,memo,blocked,updated_at")
        .order("updated_at", { ascending: false });
      if (error) return json({ error: error.message }, 500);
      const customers = data ?? [];
      // 各お客様の注文回数も添える(常連度)
      const uids = customers
        .map((c: any) => c.line_user_id)
        .filter(Boolean);
      const visits: Record<string, number> = {};
      if (uids.length > 0) {
        const { data: vc } = await db
          .from("takeout_orders")
          .select("line_user_id,count()")
          .in("line_user_id", uids);
        (vc ?? []).forEach((r: any) => {
          if (r.line_user_id) {
            visits[r.line_user_id] = Number(r.count) || 0;
          }
        });
      }
      const enriched = customers.map((c: any) => ({
        ...c,
        order_count: visits[c.line_user_id] ?? 0,
      }));
      return json({ ok: true, customers: enriched });
    }

    // ── 自分の前回注文(リピーター自動入力用・LINE本人確認) ──
    case "my_last_order": {
      const at = String(payload.access_token ?? "");
      if (!at) return json({ error: "bad payload" }, 400);
      let sub = "";
      try {
        // 注意: /verify は sub を返さない。本人ID(sub)は /userinfo(Bearer)で得る
        const v = await fetch("https://api.line.me/oauth2/v2.1/userinfo", {
          headers: { Authorization: `Bearer ${at}` },
        });
        if (!v.ok) return json({ error: "invalid token" }, 401);
        const j = await v.json();
        sub = String(j.sub ?? "");
      } catch (_e) {
        return json({ error: "verify failed" }, 500);
      }
      if (!sub) return json({ error: "invalid token" }, 401);
      const { data } = await db
        .from("takeout_orders")
        .select("customer_name,phone")
        .eq("line_user_id", sub)
        .order("id", { ascending: false })
        .limit(1);
      const last = data && data[0];
      return json(last ? { name: last.customer_name, phone: last.phone ?? "" } : {});
    }

    // ── 新規注文を店主のLINEへ即通知(注文フォームから呼ばれる) ──
    // v1.10で匿名selectを閉じたためフォームからidが返らない。
    // LINEユーザーIDでその客の最新の新規注文を探す(id指定も互換で残す)
    case "notify_owner": {
      const id = Number(payload.id);
      const uid = String(payload.line_user_id ?? "");
      if (!id && !uid) return json({ error: "bad payload" }, 400);

      let o: any = null;
      if (id) {
        const r = await db
          .from("takeout_orders")
          .select(
            "id,status,customer_name,items,total,note,pickup_at,line_user_id,created_at,owner_notified_at"
          )
          .eq("id", id)
          .maybeSingle();
        o = r.data;
      } else {
        const r = await db
          .from("takeout_orders")
          .select(
            "id,status,customer_name,items,total,note,pickup_at,line_user_id,created_at,owner_notified_at"
          )
          .eq("status", "new")
          .eq("line_user_id", uid)
          .order("id", { ascending: false })
          .limit(1)
          .maybeSingle();
        o = r.data;
      }
      if (!o) return json({ ok: true, skipped: "not found" });
      if (o.status !== "new") return json({ ok: true, skipped: "not new" });

      const ageMs = Date.now() - new Date(o.created_at).getTime();
      if (ageMs > 15 * 60000) return json({ ok: true, skipped: "too old" });
      if (
        o.owner_notified_at &&
        Date.now() - new Date(o.owner_notified_at).getTime() < 4 * 60000
      ) {
        return json({ ok: true, skipped: "recently notified" });
      }

      const items = Array.isArray(o.items)
        ? o.items
        : (() => {
            try {
              return JSON.parse(String(o.items));
            } catch (_e) {
              return [];
            }
          })();
      const lines = (items as { name: string; qty: number }[])
        .map((i) => `・${i.name} ×${i.qty}`)
        .join("\n");
      const note = o.note ? `📝${o.note}\n` : "";
      const title = "🍳新規注文 #" + o.id;
      const body =
        `⏰希望 ${pickupLabelJST(o.pickup_at)} ・ ${o.customer_name}様 ・ ¥${Number(
          o.total
        ).toLocaleString()}\n` +
        lines + "\n" +
        note +
        "↓タップして受注ボードで確定";
      // まずWeb Push(無料)→届く端末がなければLINEへ(予備)
      const pushed = await webPushAll(db, title, body, "toriton-new");
      console.log(`[notify] #${id} web=${pushed} ${pushed ? "(LINE不使用)" : "→LINE予備へ"}`);
      const sent =
        pushed > 0 ||
        (await linePush(
          token,
          Deno.env.get("OWNER_LINE_USER_ID") ?? "",
          title + "\n" + body
        ));
      if (sent) {
        await db
          .from("takeout_orders")
          .update({ owner_notified_at: new Date().toISOString() })
          .eq("id", id);
      }
      return json({ ok: true, sent });
    }

    // ── 未確認注文の再通知(電話の着信のように、確定するまで訴え続ける) ──
    // pg_cron から毎分呼ばれる。前回通知から1分以上経った「new」の注文に
    // ⚠️再通知を送る(実質1〜2分間隔)。注文発生から60分で打ち切り。
    case "nag_unconfirmed": {
      const ownerId = Deno.env.get("OWNER_LINE_USER_ID") ?? "";
      const { data: stale } = await db
        .from("takeout_orders")
        .select("id,customer_name,pickup_at,owner_notified_at")
        .eq("status", "new")
        .gte("created_at", new Date(Date.now() - 60 * 60000).toISOString())
        .order("id")
        .limit(5);
      let sent = 0;
      for (const o of stale ?? []) {
        const last = o.owner_notified_at
          ? new Date(o.owner_notified_at).getTime()
          : 0;
        if (Date.now() - last < 60 * 1000) continue;
        const title = `⚠️まだ未確認の注文があります #${o.id}`;
        const body =
          `希望 ${pickupLabelJST(o.pickup_at)} ・ ${o.customer_name}様\n` +
          "↓タップして受注ボードで確定";
        // Web Pushが無料で鳴り続ける。端末未登録時のみLINEへ(予備)
        const ok =
          (await webPushAll(db, title, body, "toriton-nag")) > 0 ||
          (await linePush(token, ownerId, title + "\n" + body));
        if (ok) {
          sent++;
          await db
            .from("takeout_orders")
            .update({ owner_notified_at: new Date().toISOString() })
            .eq("id", o.id);
        }
      }
      return json({ ok: true, sent });
    }

    // 注文確定(時間変更があればお客のLINEへ調整通知)
    case "confirm_order": {
      const id = Number(payload.id);
      const pickupAt = new Date(payload.pickup_at);
      if (!id || isNaN(pickupAt.getTime())) {
        return json({ error: "bad payload" }, 400);
      }

      const { data: before, error: e1 } = await db
        .from("takeout_orders")
        .select("id,pickup_at,line_user_id")
        .eq("id", id)
        .single();
      if (e1 || !before) return json({ error: "order not found" }, 404);

      const { error } = await db
        .from("takeout_orders")
        .update({ pickup_at: pickupAt.toISOString(), status: "accepted" })
        .eq("id", id);
      if (error) return json({ error: error.message }, 500);

      const timeChanged =
        new Date(before.pickup_at).getTime() !== pickupAt.getTime();
      const notified = timeChanged && !!before.line_user_id;
      if (notified) {
        await linePush(
          token,
          before.line_user_id,
          "いつもありがとうございます、鳥とんです。\n" +
            `大変申し訳ございませんが、混雑のため受取時間を ${pickupLabelJST(
              pickupAt.toISOString()
            )} に調整いたしました。\n` +
            "ご不便をおかけいたしますが、よろしくお願いいたします。"
        );
      }
      return json({ ok: true, notified });
    }

    // 受渡済み
    case "set_done": {
      const id = Number(payload.id);
      const { error } = await db
        .from("takeout_orders")
        .update({ status: "done" })
        .eq("id", id);
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    // ── 定休日・臨時休業の管理(ボードから) ──
    case "holiday_set_weekly": {
      // 毎週の定休を丸ごと同期する(送られた配列が正)
      const days = Array.isArray(payload.days)
        ? [...new Set(payload.days.map(Number))]
            .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
        : [];
      await db.from("shop_holidays").delete().eq("kind", "weekly");
      if (days.length > 0) {
        const { error } = await db
          .from("shop_holidays")
          .insert(days.map((d) => ({ kind: "weekly", day_of_week: d })));
        if (error) return json({ error: error.message }, 500);
      }
      return json({ ok: true });
    }

    case "holiday_add_date": {
      const date = String(payload.date ?? "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return json({ error: "bad date" }, 400);
      }
      await db
        .from("shop_holidays")
        .delete()
        .eq("kind", "date")
        .eq("holiday_date", date);
      const { error } = await db
        .from("shop_holidays")
        .insert({ kind: "date", holiday_date: date });
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    case "holiday_remove_date": {
      const date = String(payload.date ?? "");
      const { error } = await db
        .from("shop_holidays")
        .delete()
        .eq("kind", "date")
        .eq("holiday_date", date);
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    // ── メニュー管理(ボードから) ──
    case "menu_save": {
      const category = String(payload.category ?? "").trim();
      const name = String(payload.name ?? "").trim();
      const price = Number(payload.price);
      const sortNo = Number(payload.sort_no) || 999;
      if (!category || !name || !Number.isInteger(price) || price < 0) {
        return json({ error: "bad payload" }, 400);
      }
      // オプション(例: 柚子胡椒=50)。配列で受け取り、壊れた物は捨てる
      let options: unknown = null;
      if (Array.isArray(payload.options)) {
        const opts = (payload.options as { name?: unknown; price?: unknown }[])
          .map((o) => ({
            name: String(o.name ?? "").trim(),
            price: Number(o.price),
          }))
          .filter(
            (o) => o.name !== "" && Number.isInteger(o.price) && o.price >= 0
          );
        options = opts.length > 0 ? opts : null;
      }
      if (payload.id) {
        const { error } = await db
          .from("menu_items")
          .update({ category, name, price, options })
          .eq("id", Number(payload.id));
        if (error) return json({ error: error.message }, 500);
      } else {
        const { error } = await db
          .from("menu_items")
          .insert({ category, name, price, sort_no: sortNo, options });
        if (error) return json({ error: error.message }, 500);
      }
      return json({ ok: true });
    }

    case "menu_toggle": {
      const id = Number(payload.id);
      const { error } = await db
        .from("menu_items")
        .update({ available: !!payload.available })
        .eq("id", id);
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    case "menu_delete": {
      const id = Number(payload.id);
      const { error } = await db
        .from("menu_items")
        .delete()
        .eq("id", id);
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    // ── メニューの並べ替え(送られたid順に1〜で振り直す) ──
    case "menu_reorder": {
      const ids = Array.isArray(payload.ids)
        ? payload.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
        : [];
      if (ids.length === 0) {
        return json({ error: "bad payload" }, 400);
      }
      for (let i = 0; i < ids.length; i++) {
        const { error } = await db
          .from("menu_items")
          .update({ sort_no: i + 1 })
          .eq("id", ids[i]);
        if (error) return json({ error: error.message }, 500);
      }
      return json({ ok: true });
    }

    // ── 特別営業時間(年末年始など) ──
    case "special_hours_save": {
      const date = String(payload.date ?? "");
      const open = String(payload.open_time ?? "");
      const close = String(payload.close_time ?? "");
      const hm = /^([01]\d|2[0-3]):[0-5]\d$/;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !hm.test(open) || !hm.test(close)) {
        return json({ error: "bad payload" }, 400);
      }
      if (open >= close) return json({ error: "開店より閉店が早いです" }, 400);
      await db.from("special_hours").delete().eq("date", date);
      const { error } = await db
        .from("special_hours")
        .insert({ date, open_time: open, close_time: close });
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    case "special_hours_delete": {
      const date = String(payload.date ?? "");
      const { error } = await db
        .from("special_hours")
        .delete()
        .eq("date", date);
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    // ── Web Push端末の登録(ボードから) ──
    case "push_subscribe": {
      const endpoint = String(payload.endpoint ?? "");
      const p256dh = String(payload.keys?.p256dh ?? "");
      const auth = String(payload.keys?.auth ?? "");
      if (!endpoint || !p256dh || !auth) {
        return json({ error: "bad payload" }, 400);
      }
      const { error } = await db
        .from("push_subs")
        .upsert({ endpoint, p256dh, auth }, { onConflict: "endpoint" });
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    case "push_unsubscribe": {
      const endpoint = String(payload.endpoint ?? "");
      const { error } = await db
        .from("push_subs")
        .delete()
        .eq("endpoint", endpoint);
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    // 時間帯ストップ(お客の選択肢から消す)
    case "slot_stop": {
      const slotAt = new Date(payload.slot_at);
      if (isNaN(slotAt.getTime())) return json({ error: "bad payload" }, 400);
      const { error } = await db
        .from("pickup_slot_stops")
        .upsert({ slot_at: slotAt.toISOString() }, { onConflict: "slot_at" });
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    // ── レジ:会計の記録 ──
    case "sale_record": {
      const items = Array.isArray(payload.items) ? payload.items : [];
      const total = Number(payload.total);
      const payment = Number(payload.payment);
      if (items.length === 0 || !Number.isInteger(total) || total < 0) {
        return json({ error: "bad payload" }, 400);
      }
      const { error } = await db.from("sales_log").insert({
        items,
        total,
        payment: Number.isInteger(payment) && payment > 0 ? payment : null,
      });
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    // ── レジ:本日の売上サマリ ──
    case "sales_today": {
      const today = String(payload.today ?? "");
      if (!/^\d{4}-\d{2}-\d{2}T/.test(today)) {
        return json({ error: "bad payload" }, 400);
      }
      const { data, error } = await db
        .from("sales_log")
        .select("total")
        .gte("created_at", today);
      if (error) return json({ error: error.message }, 500);
      const rows = data ?? [];
      const sum = rows.reduce((a, r) => a + Number(r.total || 0), 0);
      return json({ ok: true, count: rows.length, total: sum });
    }

    // ── 予約受付日の管理(ボードから) ──
    case "reservation_add": {
      const date = String(payload.date ?? "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return json({ error: "bad date" }, 400);
      }
      await db.from("reservation_days").delete().eq("date", date);
      const { error } = await db.from("reservation_days").insert({ date });
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    case "reservation_remove": {
      const date = String(payload.date ?? "");
      const { error } = await db
        .from("reservation_days")
        .delete()
        .eq("date", date);
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    // ── お知らせの管理(設定アプリから) ──
    case "news_add": {
      const body = String(payload.body ?? "").trim();
      const imageUrl = String(payload.image_url ?? "").trim() || null;
      if (!body || body.length > 100) {
        return json({ error: "bad payload" }, 400);
      }
      const { error } = await db
        .from("news")
        .insert({ body, image_url: imageUrl });
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    case "news_remove": {
      const id = Number(payload.id);
      const { error } = await db.from("news").delete().eq("id", id);
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    // 時間帯ストップ解除
    case "slot_resume": {
      const slotAt = new Date(payload.slot_at);
      const { error } = await db
        .from("pickup_slot_stops")
        .delete()
        .gte("slot_at", slotAt.toISOString())
        .lt("slot_at", new Date(slotAt.getTime() + 60000).toISOString());
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    default:
      return json({ error: "unknown action" }, 400);
  }
});
