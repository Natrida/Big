// Нужен Node.js 22+. Дополнительные пакеты не нужны.
const TOKEN = process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN;
const PAIR = "BIGTIME-USDT";
const WS_URL = "wss://ws.okx.com:8443/ws/v5/public";

let price = null;   // последняя цена
let updated = 0;    // когда получена
// Настройки сохраняются в файл. /data на FadeHost не стирается при деплое.
const fs = require("fs");
const FILE = fs.existsSync("/data") ? "/data/state.json" : "state.json";
let alerts = [], ranges = [], steps = {};
try {
  ({ alerts = [], ranges = [], steps = {} } = JSON.parse(fs.readFileSync(FILE, "utf8")));
} catch {}

function save() {
  try {
    fs.writeFileSync(FILE, JSON.stringify({ alerts, ranges, steps }));
  } catch (e) {
    console.log("save:", e.message);
  }
}

const fresh = () => price !== null && Date.now() - updated < 60000;

async function api(method, body) {
  const res = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45000),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.description);
  return data.result;
}

const send = (chat_id, text, extra = {}) =>
  api("sendMessage", { chat_id, text, ...extra }).catch((e) => console.log("send:", e.message));

// Уведомление в стиле «BIGTIME price changed +5.00%!»
function notify(chat, from, note) {
  const change = (price / from - 1) * 100;
  const icon = change >= 0 ? "🚀" : "🔻";
  const sign = change >= 0 ? "+" : "";
  const link = `<a href="https://www.okx.com/ru/trade-spot/bigtime-usdt">OKX</a>`;
  send(chat, `${icon} BIGTIME price changed <b>${sign}${change.toFixed(2)}%</b>! Current price $${+price} ${link} 📈${note}`,
    { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
}

// Где цена относительно диапазона. Запас 0.3% защищает от потока повторов на границе.
function zoneOf(r, p) {
  if (p >= r.high) return "above";
  if (p <= r.low) return "below";
  if (r.zone === "above" && p > r.high * 0.997) return "above";
  if (r.zone === "below" && p < r.low * 1.003) return "below";
  return "inside";
}

function checkRanges() {
  let changed = false;
  for (const r of ranges) {
    const zone = zoneOf(r, +price);
    if (zone === r.zone) continue;
    r.zone = zone;
    changed = true;
    if (zone === "inside") continue;
    const edge = zone === "above" ? `верхней границы ${r.high}` : `нижней границы ${r.low}`;
    notify(r.chat, r.base, `\nДостигла ${edge}`);
    r.base = +price;
  }
  for (const [chat, s] of Object.entries(steps)) {
    if (s.base === null) { s.base = +price; changed = true; continue; }
    if (Math.abs(price / s.base - 1) * 100 < s.percent) continue;
    notify(chat, s.base, "");
    s.base = +price;
    changed = true;
  }
  if (changed) save();
}

function checkAlerts() {
  const hit = (a) => (a.up ? +price >= a.level : +price <= a.level);
  const done = alerts.filter(hit);
  alerts = alerts.filter((a) => !hit(a));
  if (done.length) save();
  for (const a of done) send(a.chat, `🔔 ${PAIR} дошла до ${a.level}. Сейчас ${price}.`);
}

function watchPrice() {
  const ws = new WebSocket(WS_URL);
  let ping;
  let lastMessage = Date.now();
  let closed = false;

  const reconnect = () => {
    if (closed) return;
    closed = true;
    clearInterval(ping);
    ws.close();
    console.log("Переподключение к OKX");
    setTimeout(watchPrice, 5000);
  };

  ping = setInterval(() => {
    if (Date.now() - lastMessage > 60000) return reconnect();
    if (ws.readyState === WebSocket.OPEN) ws.send("ping");
  }, 20000);

  ws.onopen = () =>
    ws.send(JSON.stringify({ op: "subscribe", args: [{ channel: "tickers", instId: PAIR }] }));
  ws.onmessage = ({ data }) => {
    lastMessage = Date.now();
    if (data === "pong") return;
    const msg = JSON.parse(data);
    if (msg.event === "error") console.log("Ошибка OKX:", msg.msg);
    if (msg.data) {
      price = msg.data[0].last;
      updated = Date.now();
      checkAlerts();
      checkRanges();
    }
  };
  ws.onclose = reconnect;
  ws.onerror = reconnect;
}

async function handle(message) {
  if (!message?.text) return;
  const chat = message.chat.id;
  const [first, arg = ""] = message.text.trim().split(/\s+/);
  const command = first.split("@")[0];

  if (command === "/price") {
    return send(chat, fresh() ? `${PAIR}: ${price} USDT` : "Свежей цены пока нет.");
  }
  if (command === "/alert") {
    const level = Number(arg.replace(",", "."));
    if (!(level > 0 && Number.isFinite(level))) return send(chat, "Напишите так: /alert 0.05");
    if (!fresh()) return send(chat, "Свежей цены пока нет.");
    alerts.push({ chat, level, up: level > +price });
    save();
    return send(chat, `Сообщу, когда цена дойдёт до ${level}. Сейчас ${price}.`);
  }
  if (command === "/range") {
    const nums = message.text.trim().split(/\s+/).slice(1).map((x) => Number(x.replace(",", ".")));
    if (nums.length !== 2 || !nums.every((n) => n > 0 && Number.isFinite(n)) || nums[0] === nums[1]) {
      return send(chat, "Напишите так: /range 0.0042 0.0047");
    }
    if (!fresh()) return send(chat, "Свежей цены пока нет.");
    const [low, high] = nums.sort((a, b) => a - b);
    const r = { chat, low, high, base: +price, zone: "inside" };
    r.zone = zoneOf(r, +price);
    ranges.push(r);
    save();
    const warn = r.zone === "inside" ? "" : "\nЦена уже вне диапазона, сообщу при следующем выходе.";
    return send(chat, `Диапазон ${low} - ${high} добавлен. Сейчас ${price}.${warn}`);
  }
  if (command === "/percent") {
    const percent = Number(arg.replace(",", "."));
    if (arg === "0") {
      delete steps[chat];
      save();
      return send(chat, "Уведомления по процентам выключены.");
    }
    if (!(percent >= 0.1 && Number.isFinite(percent))) {
      return send(chat, "Напишите так: /percent 3 (минимум 0.1, 0 выключает)");
    }
    steps[chat] = { percent, base: fresh() ? +price : null };
    save();
    return send(chat, `Сообщу при каждом изменении на ${percent}%.`);
  }
  if (command === "/list") {
    const mine = [
      ...alerts.filter((a) => a.chat === chat).map((a) => `Уровень ${a.level}`),
      ...ranges.filter((r) => r.chat === chat).map((r) => `Диапазон ${r.low} - ${r.high}`),
      ...(steps[chat] ? [`Изменение на ${steps[chat].percent}%`] : []),
    ];
    return send(chat, mine.length ? mine.join("\n") : "Сигналов нет.");
  }
  if (command === "/clear") {
    alerts = alerts.filter((a) => a.chat !== chat);
    ranges = ranges.filter((r) => r.chat !== chat);
    delete steps[chat];
    save();
    return send(chat, "Сигналы удалены.");
  }
  return send(chat, "/price - цена\n/alert 0.05 - сигнал\n/range 0.0042 0.0047 - диапазон\n/percent 3 - изменение на %\n/list - мои сигналы\n/clear - удалить");
}

async function main() {
  watchPrice();
  console.log("[bot] запущен");
  let offset = 0;
  while (true) {
    try {
      const updates = await api("getUpdates", { offset, timeout: 30 });
      for (const u of updates) {
        offset = u.update_id + 1;
        await handle(u.message);
      }
    } catch (e) {
      console.log("polling:", e.message);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

main();
