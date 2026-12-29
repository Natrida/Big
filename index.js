// Нужен Node.js 22+. Дополнительные пакеты не нужны.
const TOKEN = process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN;
const PAIR = "BIGTIME-USDT";
const WS_URL = "wss://ws.okx.com:8443/ws/v5/public";

let price = null;   // последняя цена
let updated = 0;    // когда получена
let alerts = [];    // хранятся в памяти, после перезапуска пропадают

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

const send = (chat_id, text) =>
  api("sendMessage", { chat_id, text }).catch((e) => console.log("send:", e.message));

function checkAlerts() {
  const hit = (a) => (a.up ? +price >= a.level : +price <= a.level);
  const done = alerts.filter(hit);
  alerts = alerts.filter((a) => !hit(a));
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
    return send(chat, `Сообщу, когда цена дойдёт до ${level}. Сейчас ${price}.`);
  }
  if (command === "/list") {
    const mine = alerts.filter((a) => a.chat === chat).map((a) => a.level);
    return send(chat, mine.length ? mine.join("\n") : "Сигналов нет.");
  }
  if (command === "/clear") {
    alerts = alerts.filter((a) => a.chat !== chat);
    return send(chat, "Сигналы удалены.");
  }
  return send(chat, "/price - цена\n/alert 0.05 - сигнал\n/list - мои сигналы\n/clear - удалить");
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
