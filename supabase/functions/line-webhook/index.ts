// 鳥とん LINE自動応答 Webhook
// 役割: お客がトークで送ったメッセージを判定して、自動で返す
//   ・「お知らせ」等      → 最新のお知らせ+営業時間+定休日を応答(DBと同期)
//   ・「メニュー」等      → メニューページ(写真つき・DBと同期)へ誘導
//   ・「定休日/営業」等   → 営業カレンダーページ(ボード設定と同期)へ誘導
//   ・注文控え(LIFF自動送信) → 無視(二重返信防止)
//   ・その他              → 電話でのご案内を応答
//
// 必要なシークレット(Supabase管理画面で設定):
//   LINE_CHANNEL_ACCESS_TOKEN  Messaging APIのチャネルアクセストークン(長期)
//   LINE_CHANNEL_SECRET        チャネルシークレット(なりすまし防止の検証に使用)

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const TOKEN = Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN") ?? "";
const CHANNEL_SECRET = Deno.env.get("LINE_CHANNEL_SECRET") ?? "";

const PHONE = "070-8953-7755";
const HOURS = "15:00〜19:00";

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

// ── 署名検証(LINEからの正規の送信か確認。他人のいたずらPOSTを弾く) ──
async function verifySignature(req: Request, raw: string): Promise<boolean> {
  if (!CHANNEL_SECRET) {
    console.error("[webhook] LINE_CHANNEL_SECRET 未設定 → 検証できないので拒否(fail-closed)");
    return false; // 秘密が無ければ検証不能=全拒否(なりすましを通さない)
  }
  const sig = req.headers.get("x-line-signature") ?? "";
  if (!sig) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(CHANNEL_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(raw)
  );
  const expect = btoa(String.fromCharCode(...new Uint8Array(mac)));
  return sig === expect;
}

async function replyMessages(replyToken: string, messages: any[]) {
  const r = await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TOKEN}`,
    },
    body: JSON.stringify({
      replyToken,
      messages,
    }),
  });
  if (!r.ok) {
    console.error("[webhook] reply失敗:", r.status, await r.text());
  }
}

async function replyMessage(replyToken: string, text: string) {
  return replyMessages(replyToken, [{ type: "text", text }]);
}

// ── お知らせの応答(お知らせページへ誘導。最新の一件をちらっと添える) ──
async function newsMessages(): Promise<any[]> {
  const db = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );
  const { data } = await db
    .from("news")
    .select("body")
    .order("id", { ascending: false })
    .limit(1);
  const latest = (data ?? [])[0];

  let t = "📣 鳥とんからのお知らせはこちら\n";
  t += "https://sushihut35-code.github.io/toriton-takeout/news.html";
  if (latest) {
    const body = String(latest.body);
    t += `\n\n最新: ${body.length > 40 ? body.slice(0, 40) + "…" : body}`;
  }
  t += `\n\n📅 休みの日・営業カレンダー\nhttps://sushihut35-code.github.io/toriton-takeout/calendar.html`;
  t += `\n\nご注文は下の「注文する」からどうぞ♡`;
  return [{ type: "text", text: t }];
}

// ── メニューの応答(写真つきページへ誘導。ページがDBと同期=常に最新) ──
async function menuText(): Promise<string> {
  return (
    "🍗 メニューはこちらからご覧ください\n" +
    "https://sushihut35-code.github.io/toriton-takeout/menu.html\n\n" +
    `ご注文は下の「注文する」からどうぞ♡\n(営業 ${HOURS}・注文は24時間受付)`
  );
}

// ── 定休日・営業時間の応答(カレンダーページへ誘導。ページがボード設定と同期=常に最新) ──
async function holidayText(): Promise<string> {
  return (
    `⏰ 営業時間 ${HOURS}\n` +
    "📅 定休日・営業カレンダーはこちら\n" +
    "https://sushihut35-code.github.io/toriton-takeout/calendar.html\n\n" +
    "ご注文は24時間受け付けております♡"
  );
}

const FALLBACK =
  `お言葉ありがとうございます🍚\n` +
  `こちらのトークではご返信いたしかねます。\n` +
  `お問い合わせはお電話にてお願いいたします\n` +
  `☎ ${PHONE} (受付 ${HOURS})\n\n` +
  `ご注文は下の「注文する」からどうぞ♡`;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return new Response("ok", { headers: CORS });

  const raw = await req.text();
  if (!(await verifySignature(req, raw))) {
    console.error("[webhook] 署名不一致(不正なPOSTを弾きました)");
    return new Response("ok");
  }

  let parsed: any = null;
  try {
    parsed = JSON.parse(raw);
  } catch (_e) {
    return new Response("ok");
  }

  for (const ev of parsed?.events ?? []) {
    // メッセージ以外(友だち追加・ブロック等)は無視
    if (ev.type !== "message" || ev.message?.type !== "text") continue;
    const text: string = String(ev.message.text ?? "");

    // 注文控え(LIFFが自動で送ったもの)は無視。二重返信の根治
    if (text.startsWith("ご注文ありがとうございます")) continue;

    try {
      if (/お知らせ|おしらせ|新着|ニュース|ニュース|最近/.test(text)) {
        await replyMessages(ev.replyToken, await newsMessages());
      } else if (/メニュー|料理|品物|食べ物|何がある/.test(text)) {
        await replyMessage(ev.replyToken, await menuText());
      } else if (/定休|休み|休業|営業|開いて|何時|close|open/i.test(text)) {
        await replyMessage(ev.replyToken, await holidayText());
      } else {
        await replyMessage(ev.replyToken, FALLBACK);
      }
    } catch (e) {
      console.error("[webhook] 応答エラー:", e);
    }
  }

  return new Response("ok", { headers: CORS });
});
