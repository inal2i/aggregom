import {
  findVinCandidates,
  validateVehicleId,
  isKnownWmi,
  isDocTitleLine,
} from "./vin.js";

const state = {
  cart: { items: [], total: 0, count: 0 },
  cartBusy: false,
  user: null,
  authMode: "login",
  authBusy: false,
  vehicle: {
    vin: null,
    kind: null,
    checksumValid: true,
    vehicle: null,
    warning: "",
    source: "cookie",
    photoUrl: "",
    photoName: "",
    candidates: [],
    ocrBusy: false,
    saving: false,
  },
  assistant: {
    messages: [],
    busy: false,
    controller: null,
    offerMap: new Map(),
    enabled: true,
  },
};

const RUB = new Intl.NumberFormat("ru-RU", {
  style: "currency",
  currency: "RUB",
  maximumFractionDigits: 0,
});

const money = (n) => RUB.format(Number(n) || 0);

const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));

const $ = (sel, root = document) => root.querySelector(sel);

function toast(message, isError) {
  const el = $("#toast");
  el.textContent = message;
  el.className = isError ? "toast err" : "toast";
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    el.hidden = true;
  }, 3200);
}

async function api(path, options = {}) {
  const opts = {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) },
  };
  let res;
  try {
    res = await fetch(path, opts);
  } catch {
    throw new Error("Сервер недоступен");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || "Произошла ошибка");
    err.status = res.status;
    throw err;
  }
  return data;
}

function pluralDays(n) {
  const n10 = n % 10;
  const n100 = n % 100;
  if (n10 === 1 && n100 !== 11) return `${n} день`;
  if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return `${n} дня`;
  return `${n} дней`;
}

function deliveryLabel(item) {
  if (item.own && item.inStock) return "";
  return pluralDays(Math.max(1, Number(item.deliveryDays) || 1));
}

function setCart(cart) {
  state.cart = {
    items: Array.isArray(cart?.items) ? cart.items : [],
    total: Number(cart?.total) || 0,
    count: Number(cart?.count) || 0,
  };
  renderCart();
  renderAssistantMessages();
  const panel = $("#panel-assistant");
  if (panel && !panel.hidden) scrollAssistant();
}

function cartItemForOffer(offerId) {
  return state.cart.items.find((it) => String(it.id) === String(offerId)) || null;
}

function renderCart() {
  const countEl = $("#cart-count");
  countEl.textContent = String(state.cart.count);
  countEl.className = state.cart.count ? "cart-count" : "cart-count empty";

  const itemsEl = $("#cart-items");
  const summaryEl = $("#cart-summary");
  const totalEl = $("#cart-total");
  const clearBtn = $("#cart-clear");

  summaryEl.textContent = state.cart.count
    ? `${state.cart.count} ${state.cart.count === 1 ? "товар" : state.cart.count < 5 ? "товара" : "товаров"}`
    : "Товаров пока нет";
  totalEl.textContent = money(state.cart.total);
  clearBtn.disabled = !state.cart.items.length || state.cartBusy;

  if (!state.cart.items.length) {
    itemsEl.innerHTML = `<div class="cart-empty">Корзина пуста.<br />Добавьте запчасти из ответа ИИ-помощника.</div>`;
    return;
  }

  itemsEl.innerHTML = state.cart.items
    .map((it) => {
      const delivery = deliveryLabel(it);
      return `
      <div class="cart-item" data-item-id="${esc(it.id)}">
        <div>
          <div class="part-line">
            <span class="part-brand">${esc(it.brand)}</span>
            <span class="part-article">${esc(it.article)}</span>
          </div>
          <p class="cart-item-name">${esc(it.name)}</p>
        </div>
        <div class="cart-item-bottom">
          <div class="qty">
            <button type="button" data-action="dec" aria-label="Уменьшить количество" ${state.cartBusy ? "disabled" : ""}>−</button>
            <span>${it.quantity}</span>
            <button type="button" data-action="inc" aria-label="Увеличить количество" ${state.cartBusy ? "disabled" : ""}>+</button>
          </div>
          <div class="cart-item-price">${money(it.sum)}</div>
          <button type="button" class="btn btn-ghost btn-sm" data-action="remove" ${state.cartBusy ? "disabled" : ""}>Удалить</button>
        </div>
        ${delivery ? `<div class="offer-meta muted">${esc(delivery)}</div>` : ""}
      </div>`;
    })
    .join("");
}

function openCart() {
  $("#cart-drawer").hidden = false;
  $("#drawer-overlay").hidden = false;
  document.body.classList.add("drawer-open");
  renderCart();
}

function closeCart() {
  $("#cart-drawer").hidden = true;
  $("#drawer-overlay").hidden = true;
  document.body.classList.remove("drawer-open");
}

const ASSISTANT_WELCOME =
  "Здравствуйте! Я помогу найти запчасть и сравнить предложения. Напишите артикул, название детали или марку и модель автомобиля.";

const ASSISTANT_SEND_ICON =
  '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 2 11 13" /><path d="M22 2 15 22l-4-9-9-4Z" /></svg>';
const ASSISTANT_STOP_ICON =
  '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" /></svg>';

const ASSISTANT_SCROLL_THRESHOLD = 80;

const ASSISTANT_HISTORY_KEY = "aggregom.assistant.messages";

function loadAssistantHistory() {
  try {
    const raw = localStorage.getItem(ASSISTANT_HISTORY_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      localStorage.removeItem(ASSISTANT_HISTORY_KEY);
      return;
    }
    const messages = parsed
      .filter((m) => m && typeof m === "object" && (m.role === "user" || m.role === "assistant"))
      .slice(-200);
    for (const m of messages) {
      m.streaming = false;
      m.status = "";
      if (!Array.isArray(m.tools)) m.tools = [];
      if (!Array.isArray(m.offers)) m.offers = [];
    }
    state.assistant.messages = messages;
  } catch {
    try {
      localStorage.removeItem(ASSISTANT_HISTORY_KEY);
    } catch {}
  }
}

function saveAssistantHistory() {
  try {
    const serialize = (list) =>
      list.map((m) => ({
        role: m.role,
        text: m.text || "",
        offers: Array.isArray(m.offers) ? m.offers : [],
        tools: Array.isArray(m.tools) ? m.tools : [],
        reasoning: m.reasoning || "",
        error: Boolean(m.error),
        errorText: m.errorText || "",
        aborted: Boolean(m.aborted),
      }));
    let messages = serialize(state.assistant.messages);
    const persist = (list) => {
      if (list.length) {
        localStorage.setItem(ASSISTANT_HISTORY_KEY, JSON.stringify(list));
      } else {
        localStorage.removeItem(ASSISTANT_HISTORY_KEY);
      }
    };
    try {
      persist(messages);
    } catch (err) {
      if (err && err.name === "QuotaExceededError") {
        const trimmed = messages.slice(-120);
        persist(trimmed);
      } else {
        throw err;
      }
    }
  } catch {}
}

function assistantNearBottom(box) {
  if (!box) return false;
  return box.scrollHeight - box.scrollTop - box.clientHeight <= ASSISTANT_SCROLL_THRESHOLD;
}

function scrollAssistant({ force = false } = {}) {
  const box = $("#assistant-messages");
  if (!box) return;
  if (force || assistantNearBottom(box)) box.scrollTop = box.scrollHeight;
}

function captureAssistantUiState(box) {
  const details = new Map();
  box.querySelectorAll("details[data-state-key]").forEach((el) => {
    details.set(el.dataset.stateKey, el.open);
  });
  return {
    details,
    scrollTop: box.scrollTop,
    nearBottom: assistantNearBottom(box),
  };
}

function restoreAssistantUiState(box, snapshot) {
  box.querySelectorAll("details[data-state-key]").forEach((el) => {
    const saved = snapshot.details.get(el.dataset.stateKey);
    if (saved !== undefined) el.open = saved;
  });
  box.scrollTop = snapshot.nearBottom ? box.scrollHeight : snapshot.scrollTop;
}

function assistantOfferHtml(o) {
  const badge = o.inStock
    ? `<span class="badge green">В наличии</span>`
    : `<span class="badge amber">Под заказ</span>`;
  const qty = o.quantity > 0 ? `<span>Доступно: ${esc(o.quantity)} шт.</span>` : "";
  const delivery = deliveryLabel(o);
  const deliveryHtml = delivery ? `<span>${esc(delivery)}</span>` : "";
  const cartItem = cartItemForOffer(o.id);
  let buyHtml;
  if (cartItem) {
    const maxQty = Math.min(
      99,
      Math.max(1, Number(cartItem.availableQty) || Number(o.quantity) || 99)
    );
    const atMax = cartItem.quantity >= maxQty;
    buyHtml = `
      <div class="assistant-in-cart" role="group" aria-label="Товар в корзине">
        <button
          type="button"
          class="assistant-qty-btn"
          data-assistant-qty="dec"
          data-offer-id="${esc(o.id)}"
          aria-label="Уменьшить количество"
          ${state.cartBusy ? "disabled" : ""}
        >−</button>
        <span class="assistant-qty-value" aria-label="Количество">${esc(cartItem.quantity)}</span>
        <button
          type="button"
          class="assistant-qty-btn"
          data-assistant-qty="inc"
          data-offer-id="${esc(o.id)}"
          aria-label="Увеличить количество"
          ${atMax || state.cartBusy ? "disabled" : ""}
        >+</button>
        <button
          type="button"
          class="assistant-cart-link"
          data-open-cart
          title="Перейти в корзину"
        >В корзину →</button>
      </div>`;
  } else {
    buyHtml = `<button type="button" class="btn btn-primary btn-sm add-btn" data-offer-id="${esc(o.id)}">В корзину</button>`;
  }
  return `
    <article class="assistant-offer">
      <div class="assistant-offer-main">
        <div class="part-line">
          <span class="part-brand">${esc(o.brand)}</span>
          <span class="part-article">${esc(o.article)}</span>
        </div>
        <p class="offer-name">${esc(o.name)}</p>
        <div class="offer-meta">
          ${badge}
          ${deliveryHtml}
          ${qty}
        </div>
      </div>
      <div class="assistant-offer-buy">
        <div class="price">${money(o.price)}</div>
        ${buyHtml}
      </div>
    </article>`;
}

function assistantToolIoHtml(tool) {
  const goalText = String(tool.goal || "").trim();
  if (!goalText) return "";
  return `<div class="assistant-tool-io"><div class="assistant-tool-goal">${esc(goalText)}</div></div>`;
}

function assistantToolsHtml(message, keyBase) {
  const tools = Array.isArray(message.tools) ? message.tools : [];
  if (!tools.length) return "";
  const anyRunning = tools.some((t) => t.state === "running");
  const rows = tools
    .map((t) => {
      let icon;
      if (t.state === "running") {
        icon = `<span class="assistant-tool-icon running" aria-hidden="true"></span>`;
      } else if (t.state === "ok") {
        icon = `<span class="assistant-tool-icon ok" aria-hidden="true">✓</span>`;
      } else {
        icon = `<span class="assistant-tool-icon error" aria-hidden="true">✕</span>`;
      }
      const ms =
        t.ms !== null && t.ms !== undefined && Number.isFinite(Number(t.ms))
          ? `<span class="assistant-tool-ms">${Math.max(0, Math.round(Number(t.ms)))} мс</span>`
          : "";
      const err =
        t.state === "error" && t.error
          ? `<div class="assistant-tool-error">${esc(t.error)}</div>`
          : "";
      return `<li class="assistant-tool ${esc(t.state)}">${icon}<div class="assistant-tool-body"><div class="assistant-tool-head"><span class="assistant-tool-label">${esc(
        t.label || t.name
      )}</span></div>${err}${assistantToolIoHtml(t)}</div>${ms}</li>`;
    })
    .join("");
  return `<details class="assistant-tools" data-state-key="${esc(keyBase)}-tools"${
    anyRunning ? " open" : ""
  }><summary>${
    anyRunning ? "Выполняю шаги" : "Шаги работы"
  } (${tools.length})</summary><ul class="assistant-tool-list">${rows}</ul></details>`;
}

function assistantMessageHtml(message, index) {
  const keyBase = `assistant-msg-${index}`;
  if (message.role === "user") {
    const text = esc(message.text || "").replace(/\n/g, "<br />");
    return `<div class="assistant-msg user"><div class="assistant-bubble">${text}</div></div>`;
  }
  const text = esc(message.text || "").replace(/\n/g, "<br />");
  const offers = Array.isArray(message.offers) ? message.offers : [];
  const cards = offers.length
    ? `<div class="assistant-offers">${offers.map((o) => assistantOfferHtml(o)).join("")}</div>`
    : "";
  const statusHtml =
    message.streaming && message.status
      ? `<div class="assistant-status"><span class="assistant-spinner" aria-hidden="true"></span><span>${esc(
          message.status
        )}</span></div>`
      : message.aborted
      ? `<div class="assistant-status aborted"><span>Остановлено</span></div>`
      : "";
  const reasoning = String(message.reasoning || "").trim();
  const reasoningHtml = reasoning
    ? `<details class="assistant-reasoning" data-state-key="${esc(
        keyBase
      )}-reasoning"><summary>Размышления</summary><div class="assistant-reasoning-text">${esc(
        reasoning
      ).replace(/\n/g, "<br />")}</div></details>`
    : "";
  const bubbleClass = `assistant-bubble${message.streaming && message.text ? " streaming" : ""}`;
  const bubbleHtml = message.text ? `<div class="${bubbleClass}">${text}</div>` : "";
  const errorNote = message.errorText
    ? `<div class="assistant-bubble assistant-error-note">${esc(message.errorText)}</div>`
    : "";
  return `<div class="assistant-msg assistant${message.error ? " error" : ""}${
    message.aborted ? " aborted" : ""
  }">${statusHtml}${assistantToolsHtml(message, keyBase)}${reasoningHtml}${bubbleHtml}${errorNote}${cards}</div>`;
}

function renderAssistantAvailability() {
  const enabled = state.assistant.enabled;
  const input = $("#assistant-input");
  const send = $("#assistant-send");
  const clear = $("#assistant-clear");
  if (input) {
    input.disabled = !enabled;
    input.placeholder = enabled
      ? "Например: масляный фильтр для Toyota Camry 2015"
      : "ИИ-помощник временно недоступен";
  }
  if (send) send.disabled = !enabled;
  if (clear) clear.hidden = !enabled;
}

function autoResizeAssistantInput() {
  const input = $("#assistant-input");
  if (!input || input.disabled) return;
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
}

function renderAssistantMessages() {
  const box = $("#assistant-messages");
  if (!box) return;
  const panel = $("#panel-assistant");
  if (panel) panel.classList.toggle("is-empty", state.assistant.messages.length === 0);
  const a = state.assistant;
  const snapshot = captureAssistantUiState(box);
  const parts = [];
  if (!a.messages.length) {
    parts.push(
      `<div class="assistant-msg assistant"><div class="assistant-bubble">${
        a.enabled
          ? esc(ASSISTANT_WELCOME)
          : "ИИ-помощник сейчас недоступен. Попробуйте обновить страницу позже."
      }</div></div>`
    );
  } else {
    a.messages.forEach((message, index) => {
      if (message.role === "assistant" && Array.isArray(message.offers)) {
        for (const o of message.offers) a.offerMap.set(o.id, o);
      }
      parts.push(assistantMessageHtml(message, index));
    });
  }
  box.innerHTML = parts.join("");
  restoreAssistantUiState(box, snapshot);
  const sendBtn = $("#assistant-send");
  if (sendBtn) {
    const mode = a.busy ? "stop" : "send";
    if (sendBtn.dataset.mode !== mode) {
      sendBtn.dataset.mode = mode;
      sendBtn.classList.toggle("btn-stop", a.busy);
      sendBtn.setAttribute("aria-label", a.busy ? "Остановить" : "Отправить");
      sendBtn.title = a.busy ? "Остановить" : "Отправить";
      sendBtn.innerHTML = a.busy ? ASSISTANT_STOP_ICON : ASSISTANT_SEND_ICON;
    }
  }
  saveAssistantHistory();
}

let assistantRenderRaf = 0;
function scheduleAssistantRender() {
  if (assistantRenderRaf) return;
  assistantRenderRaf = requestAnimationFrame(() => {
    assistantRenderRaf = 0;
    renderAssistantMessages();
    scrollAssistant();
  });
}

function parseAssistantStreamBlock(block, message) {
  let event = "message";
  const dataLines = [];
  for (const line of block.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      let value = line.slice(5);
      if (value.startsWith(" ")) value = value.slice(1);
      dataLines.push(value);
    }
  }
  if (!dataLines.length) return false;
  let data;
  try {
    data = JSON.parse(dataLines.join("\n"));
  } catch {
    return false;
  }

  if (event === "status") {
    const stage = data?.stage;
    message.status =
      stage === "thinking" ? "Думает…" : stage === "writing" ? "Пишет ответ…" : "Работаю…";
  } else if (event === "reasoning") {
    message.reasoning += String(data?.delta || "");
  } else if (event === "delta") {
    message.status = "";
    message.text += String(data?.text || "");
  } else if (event === "tool") {
    if (data?.phase === "start") {
      message.text = "";
      message.status = data.label || "Выполняю действие…";
      message.tools.push({
        name: data.name || "tool",
        label: data.label || data.name || "Инструмент",
        state: "running",
        ms: null,
        error: "",
        goal: data.goal || "",
      });
    } else if (data?.phase === "end") {
      let tool = null;
      for (let i = message.tools.length - 1; i >= 0; i -= 1) {
        if (message.tools[i].name === data.name && message.tools[i].state === "running") {
          tool = message.tools[i];
          break;
        }
      }
      if (!tool) {
        tool = {
          name: data.name || "tool",
          label: data.label || data.name || "Инструмент",
          state: "running",
          ms: null,
          error: "",
          goal: data.goal || "",
        };
        message.tools.push(tool);
      }
      tool.state = data.ok === false ? "error" : "ok";
      if (data.ms !== undefined && data.ms !== null && Number.isFinite(Number(data.ms))) {
        tool.ms = Number(data.ms);
      }
      if (data.error) tool.error = String(data.error);
      if (data.goal !== undefined) tool.goal = String(data.goal || "");
      message.status = "Думает…";
    }
  } else if (event === "offers") {
    const offers = Array.isArray(data?.offers) ? data.offers : [];
    message.offers = offers;
    for (const o of offers) state.assistant.offerMap.set(o.id, o);
  } else if (event === "done") {
    if (typeof data?.reply === "string" && data.reply && !message.text.trim()) {
      message.text = data.reply;
    }
    if (Array.isArray(data?.offers) && data.offers.length) {
      message.offers = data.offers;
      for (const o of data.offers) state.assistant.offerMap.set(o.id, o);
    }
    message.streaming = false;
    message.status = "";
    return true;
  } else if (event === "error") {
    const text = data?.message || "Произошла ошибка";
    message.error = true;
    message.streaming = false;
    message.status = "";
    if (!message.text) message.text = text;
    else message.errorText = text;
    return true;
  }
  return false;
}

async function sendAssistant(text) {
  if (!state.assistant.enabled) {
    toast("ИИ-помощник временно недоступен", true);
    return;
  }
  const q = String(text || "").trim().slice(0, 2000);
  if (!q || state.assistant.busy) return;
  state.assistant.messages.push({ role: "user", text: q });
  const history = state.assistant.messages
    .filter((m) => !m.error && !m.aborted && String(m.text || "").trim())
    .slice(-12)
    .map((m) => ({ role: m.role, text: m.text }));
  const message = {
    role: "assistant",
    text: "",
    offers: [],
    status: "Думает…",
    tools: [],
    reasoning: "",
    error: false,
    errorText: "",
    streaming: true,
    aborted: false,
  };
  state.assistant.messages.push(message);
  state.assistant.busy = true;
  const controller = new AbortController();
  state.assistant.controller = controller;
  renderAssistantMessages();
  scrollAssistant({ force: true });

  let terminal = false;
  try {
    const res = await fetch("api/assistant/stream", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: history }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const err = new Error(data.error || "Произошла ошибка");
      err.status = res.status;
      throw err;
    }
    if (!res.body?.getReader) {
      throw new Error("Браузер не поддерживает потоковый ответ");
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (!terminal) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let idx;
      while ((idx = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (parseAssistantStreamBlock(block, message)) {
          terminal = true;
          break;
        }
        scheduleAssistantRender();
      }
    }
    if (!terminal) {
      buffer += decoder.decode().replace(/\r\n/g, "\n");
      if (buffer.trim()) {
        terminal = parseAssistantStreamBlock(buffer, message);
      }
    }
    if (terminal) {
      try {
        await reader.cancel();
      } catch {}
    }
    if (!terminal) {
      if (controller.signal.aborted) {
        message.aborted = true;
      } else {
        message.error = true;
        if (!message.text) message.text = "Соединение прервано";
        else message.errorText = "Соединение прервано";
      }
    }
  } catch (err) {
    if (err?.name === "AbortError" || controller.signal.aborted) {
      message.aborted = true;
    } else {
      message.error = true;
      if (!message.text) message.text = err?.message || "Не удалось получить ответ";
      else message.errorText = err?.message || "Не удалось получить ответ";
      const input = $("#assistant-input");
      if (input && !input.value.trim()) input.value = q;
    }
  } finally {
    if (message.aborted || message.error) {
      for (const tool of message.tools) {
        if (tool.state === "running") {
          tool.state = "error";
          if (message.aborted) tool.error = "остановлено";
        }
      }
    }
    message.streaming = false;
    message.status = "";
    state.assistant.busy = false;
    state.assistant.controller = null;
    renderAssistantMessages();
    scrollAssistant();
    autoResizeAssistantInput();
    $("#assistant-input")?.focus();
  }
}

async function addOfferToCart(offer, btn) {
  if (!offer) return;
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = "Добавляем…";
  try {
    const cart = await api("api/cart/add", {
      method: "POST",
      body: JSON.stringify({
        offerId: offer.id,
        brand: offer.brand,
        article: offer.article,
        name: offer.name,
        quantity: 1,
      }),
    });
    setCart(cart);
    toast("Товар добавлен в корзину");
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

async function updateCartItem(itemId, quantity) {
  if (state.cartBusy) return;
  state.cartBusy = true;
  renderCart();
  try {
    const cart = await api("api/cart/update", {
      method: "POST",
      body: JSON.stringify({ itemId, quantity }),
    });
    setCart(cart);
  } catch (err) {
    toast(err.message, true);
  } finally {
    state.cartBusy = false;
    renderCart();
    renderAssistantMessages();
    if ($("#panel-assistant") && !$("#panel-assistant").hidden) scrollAssistant();
  }
}

async function removeCartItem(itemId) {
  if (state.cartBusy) return;
  state.cartBusy = true;
  renderCart();
  try {
    const cart = await api("api/cart/remove", {
      method: "POST",
      body: JSON.stringify({ itemId }),
    });
    setCart(cart);
  } catch (err) {
    toast(err.message, true);
  } finally {
    state.cartBusy = false;
    renderCart();
    renderAssistantMessages();
    if ($("#panel-assistant") && !$("#panel-assistant").hidden) scrollAssistant();
  }
}

async function clearCart() {
  if (state.cartBusy || !state.cart.items.length) return;
  state.cartBusy = true;
  renderCart();
  try {
    const cart = await api("api/cart/clear", { method: "POST", body: "{}" });
    setCart(cart);
    toast("Корзина очищена");
  } catch (err) {
    toast(err.message, true);
  } finally {
    state.cartBusy = false;
    renderCart();
    renderAssistantMessages();
    if ($("#panel-assistant") && !$("#panel-assistant").hidden) scrollAssistant();
  }
}

const VEHICLE_HINT_DEFAULT =
  "17 символов для VIN или от 5 символов для Frame-номера.";
const VEHICLE_PHOTO_MAX_BYTES = 20 * 1024 * 1024;

let tesseractLoadPromise = null;
let ocrWorkerPromise = null;
let ocrProgressHandler = null;

function setVehiclePhotoStatus(message, mode = "") {
  const el = $("#vehicle-photo-status");
  if (!el) return;
  if (!message) {
    el.hidden = true;
    el.textContent = "";
    el.className = "vehicle-photo-status";
    return;
  }
  el.hidden = false;
  el.textContent = message;
  el.className = `vehicle-photo-status${mode ? ` is-${mode}` : ""}`;
}

function updateVehicleInputHint() {
  const hint = $("#vehicle-hint");
  const input = $("#vehicle-vin");
  if (!hint || !input) return;
  const raw = input.value.trim();
  if (!raw) {
    hint.textContent = VEHICLE_HINT_DEFAULT;
    hint.className = "vehicle-hint muted";
    return;
  }
  const check = validateVehicleId(raw);
  if (!check.ok) {
    hint.textContent = check.error;
    hint.className = "vehicle-hint vehicle-hint-error";
  } else if (check.warning) {
    hint.textContent = check.warning;
    hint.className = "vehicle-hint vehicle-hint-warn";
  } else if (check.kind === "frame") {
    hint.textContent = "Frame-номер принят — можно сохранять.";
    hint.className = "vehicle-hint vehicle-hint-ok";
  } else {
    hint.textContent = "VIN корректен — можно сохранять.";
    hint.className = "vehicle-hint vehicle-hint-ok";
  }
}

function vehicleTitle(vehicle) {
  if (!vehicle) return "";
  const name = [vehicle.vendor, vehicle.model].filter(Boolean).join(" ");
  return name;
}

function renderVehicleCandidates() {
  const box = $("#vehicle-candidates");
  if (!box) return;
  const list = Array.isArray(state.vehicle.candidates) ? state.vehicle.candidates : [];
  if (!list.length) {
    box.hidden = true;
    box.innerHTML = "";
    return;
  }
  const current = $("#vehicle-vin")?.value.trim().toUpperCase() || "";
  box.hidden = false;
  box.innerHTML =
    `<span class="vehicle-candidates-label">Найдено на фото:</span>` +
    list
      .map((item) => {
        const active = item.vin === current;
        const isFrame = item.kind === "frame";
        const title = isFrame
          ? "Frame-номер"
          : item.checksumValid
          ? "Контрольный символ совпадает"
          : "Контрольный символ не совпадает";
        const mark = isFrame ? "" : item.checksumValid ? " ✓" : " ?";
        return `<button type="button" class="vehicle-candidate${
          active ? " active" : ""
        }" data-vin="${esc(item.vin)}" title="${title}">${esc(item.vin)}${mark}${
          isFrame ? " · Frame" : ""
        }</button>`;
      })
      .join("");
}

function renderVehicle() {
  const v = state.vehicle;
  const hasVin = Boolean(v.vin);
  const inline = $("#vehicle-open");
  if (inline) {
    inline.classList.toggle("has-vehicle", hasVin);
    const photo = $("#vehicle-inline-photo");
    const icon = $("#vehicle-inline-icon");
    const text = $("#vehicle-inline-text");
    const action = $("#vehicle-inline-action");
    if (v.photoUrl) {
      if (photo) {
        photo.src = v.photoUrl;
        photo.hidden = false;
      }
      if (icon) icon.hidden = true;
    } else {
      if (photo) {
        photo.removeAttribute("src");
        photo.hidden = true;
      }
      if (icon) icon.hidden = false;
    }
    const title = vehicleTitle(v.vehicle);
    const year = v.vehicle?.production_year ? `, ${v.vehicle.production_year}` : "";
    if (text) {
      if (!hasVin) {
        text.textContent = "Укажите VIN — подберём запчасти для вашего автомобиля";
      } else if (title) {
        text.textContent = `${title}${year} · ${v.vin}`;
      } else {
        text.textContent = v.kind === "frame" ? `Frame ${v.vin}` : `VIN ${v.vin}`;
      }
    }
    if (action) action.textContent = hasVin ? "Изменить" : "Указать";
    if (inline) {
      inline.title = hasVin
        ? `${title ? `${title}${year} · ` : ""}${v.vin}`
        : "Указать VIN автомобиля";
    }
  }

  const photoBox = $("#vehicle-photo-box");
  const preview = $("#vehicle-photo-preview");
  if (photoBox && preview) {
    if (v.photoUrl) {
      preview.src = v.photoUrl;
      photoBox.hidden = false;
    } else {
      preview.removeAttribute("src");
      photoBox.hidden = true;
    }
  }
  const photoClear = $("#vehicle-photo-clear");
  if (photoClear) photoClear.hidden = !v.photoUrl;

  const card = $("#vehicle-card");
  const cardPhotoWrap = $("#vehicle-card-photo-wrap");
  const cardPhoto = $("#vehicle-card-photo");
  const cardTitle = $("#vehicle-card-title");
  const cardMeta = $("#vehicle-card-meta");
  const cardVin = $("#vehicle-card-vin");
  const cardWarning = $("#vehicle-card-warning");
  const clearBtn = $("#vehicle-clear");
  if (clearBtn) clearBtn.hidden = !hasVin && !v.photoUrl;
  if (!card) return;
  card.hidden = !hasVin;
  if (!hasVin) return;

  const title = vehicleTitle(v.vehicle);
  const meta = [];
  const productionDate = String(v.vehicle?.production_date || "");
  if (/^\d{4}-\d{2}/.test(productionDate)) {
    meta.push(productionDate.slice(0, 7).replace("-", "."));
  } else if (v.vehicle?.production_year) {
    meta.push(`${v.vehicle.production_year} г.`);
  } else if (productionDate) {
    meta.push(productionDate);
  }
  if (v.vehicle?.engine_model) {
    const cc = v.vehicle.engine_capacity_cc ? `, ${v.vehicle.engine_capacity_cc} см³` : "";
    meta.push(`${v.vehicle.engine_model}${cc}`);
  }
  if (v.vehicle?.transmission_type) meta.push(v.vehicle.transmission_type);
  if (v.vehicle?.frame && v.vehicle.frame !== v.vin) meta.push(`Frame ${v.vehicle.frame}`);

  if (cardTitle) {
    cardTitle.textContent =
      title || (v.kind === "frame" ? "Frame-номер автомобиля" : "Автомобиль по VIN");
  }
  if (cardMeta) {
    cardMeta.textContent = meta.join(" · ") || (v.vehicle ? "" : "Данные каталога недоступны");
  }
  if (cardVin) {
    cardVin.textContent = `${v.kind === "frame" ? "Frame" : "VIN"}: ${v.vin}`;
  }
  if (cardWarning) {
    cardWarning.textContent = v.warning || "";
    cardWarning.hidden = !v.warning;
  }
  if (cardPhotoWrap && cardPhoto) {
    if (v.photoUrl) {
      cardPhoto.src = v.photoUrl;
      cardPhotoWrap.hidden = false;
    } else {
      cardPhoto.removeAttribute("src");
      cardPhotoWrap.hidden = true;
    }
  }
}

function applyVehiclePayload(data, { keepPhoto = true } = {}) {
  const v = state.vehicle;
  v.vin = data?.vin || null;
  v.kind = data?.kind || null;
  v.checksumValid = data?.checksumValid !== false;
  v.vehicle = data?.vehicle || null;
  v.warning = data?.warning || "";
  v.source = data?.source || "cookie";
  if (!keepPhoto) {
    v.photoUrl = "";
    v.photoName = "";
    v.candidates = [];
    document.querySelectorAll(".vehicle-photo-file").forEach((input) => {
      if (input) input.value = "";
    });
    setVehiclePhotoStatus("");
  }
  const input = $("#vehicle-vin");
  if (input) input.value = v.vin || "";
  renderVehicle();
  renderVehicleCandidates();
  updateVehicleInputHint();
}

async function refreshVehicleSettings({ keepPhoto = false } = {}) {
  try {
    const data = await api("api/settings/vehicle");
    applyVehiclePayload(data, { keepPhoto });
    console.info("[vehicle] настройки загружены", {
      vin: data?.vin || null,
      source: data?.source || null,
      hasVehicle: Boolean(data?.vehicle),
      warning: data?.warning || "",
    });
  } catch (err) {
    console.warn("[vehicle] не удалось загрузить настройки", err?.message || err);
  }
}

function openVehicle() {
  const input = $("#vehicle-vin");
  if (input) input.value = state.vehicle.vin || "";
  updateVehicleInputHint();
  renderVehicle();
  renderVehicleCandidates();
  $("#vehicle-overlay").hidden = false;
  document.body.classList.add("modal-open");
  setTimeout(() => input?.focus(), 0);
}

function closeVehicle() {
  stopVehicleCamera();
  $("#vehicle-overlay").hidden = true;
  if ($("#auth-overlay")?.hidden) document.body.classList.remove("modal-open");
}

// --- Кастомный видоискатель камеры (мобильные устройства) ---
// Позволяет показать рамку кадра и подсказки поверх живого видео.
// Если getUserMedia недоступен (нет HTTPS или отказ в доступе),
// открываем нативную камеру через capture-инпут.
let vehicleCamStream = null;

function setVehicleCamStatus(text) {
  const el = $("#vehicle-cam-status");
  if (!el) return;
  if (text) {
    el.textContent = text;
    el.hidden = false;
  } else {
    el.textContent = "";
    el.hidden = true;
  }
}

function stopVehicleCamera() {
  if (vehicleCamStream) {
    vehicleCamStream.getTracks().forEach((track) => track.stop());
    vehicleCamStream = null;
  }
  const video = $("#vehicle-cam-video");
  if (video) video.srcObject = null;
  const overlay = $("#vehicle-cam-overlay");
  if (overlay) overlay.hidden = true;
}

async function openVehicleCamera() {
  if (!navigator.mediaDevices?.getUserMedia) return false;
  const overlay = $("#vehicle-cam-overlay");
  const video = $("#vehicle-cam-video");
  if (!overlay || !video) return false;
  try {
    setVehicleCamStatus("Запрашиваем доступ к камере…");
    overlay.hidden = false;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      },
    });
    vehicleCamStream = stream;
    video.srcObject = stream;
    video.hidden = false;
    await video.play().catch(() => {});
    setVehicleCamStatus(null);
    return true;
  } catch (err) {
    console.info("[vehicle-cam] видоискатель недоступен", err?.message || err);
    stopVehicleCamera();
    return false;
  }
}

// Кроп кадра по рамке видоискателя с учётом object-fit: cover у видео
function captureVehicleCameraFrame() {
  const video = $("#vehicle-cam-video");
  const frame = $("#vehicle-cam-frame");
  if (!video || !vehicleCamStream || !video.videoWidth) return null;
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const viewport = video.parentElement.getBoundingClientRect();
  let sx = 0;
  let sy = 0;
  let sw = vw;
  let sh = vh;
  if (frame) {
    const frameRect = frame.getBoundingClientRect();
    const scale = Math.max(viewport.width / vw, viewport.height / vh);
    const offX = (viewport.width - vw * scale) / 2;
    const offY = (viewport.height - vh * scale) / 2;
    const cropX = Math.floor((frameRect.left - viewport.left - offX) / scale);
    const cropY = Math.floor((frameRect.top - viewport.top - offY) / scale);
    const cropW = Math.floor(frameRect.width / scale);
    const cropH = Math.floor(frameRect.height / scale);
    if (cropW >= 40 && cropH >= 40) {
      sx = Math.max(0, cropX);
      sy = Math.max(0, cropY);
      sw = Math.min(vw - sx, cropW);
      sh = Math.min(vh - sy, cropH);
    }
  }
  const canvas = document.createElement("canvas");
  canvas.width = sw;
  canvas.height = sh;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, sw, sh);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
}

async function shootVehicleCamera() {
  const flash = $("#vehicle-cam-flash");
  if (flash) {
    flash.hidden = false;
    flash.classList.remove("is-active");
    void flash.offsetWidth; // перезапуск анимации
    flash.classList.add("is-active");
  }
  const blob = await captureVehicleCameraFrame();
  stopVehicleCamera();
  if (!blob) {
    toast("Кадр не получен — попробуйте ещё раз");
    return;
  }
  await handleVehiclePhoto(
    new File([blob], "camera.jpg", { type: "image/jpeg" })
  );
}

function loadTesseract() {
  if (window.Tesseract?.createWorker) return Promise.resolve(window.Tesseract);
  if (!tesseractLoadPromise) {
    tesseractLoadPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "./vendor/tesseract/tesseract.min.js";
      script.async = true;
      script.onload = () => {
        if (window.Tesseract?.createWorker) resolve(window.Tesseract);
        else {
          tesseractLoadPromise = null;
          reject(new Error("OCR-движок не загружен"));
        }
      };
      script.onerror = () => {
        tesseractLoadPromise = null;
        reject(new Error("Не удалось загрузить OCR-движок"));
      };
      document.head.appendChild(script);
    });
  }
  return tesseractLoadPromise;
}

function getOcrWorker() {
  if (!ocrWorkerPromise) {
    ocrWorkerPromise = (async () => {
      const Tesseract = await loadTesseract();
      const base = new URL("./vendor/tesseract/", window.location.href).href;
      const worker = await Tesseract.createWorker("eng", 1, {
        workerPath: `${base}worker.min.js`,
        corePath: base,
        langPath: base,
        workerBlobURL: false,
        logger: (message) => {
          if (typeof ocrProgressHandler === "function") ocrProgressHandler(message);
        },
        errorHandler: (err) => console.error("[vehicle-ocr]", err),
      });
      await worker.setParameters({
        tessedit_pageseg_mode: Tesseract.PSM?.AUTO ?? "3",
        tessedit_char_whitelist: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-",
        preserve_interword_spaces: "1",
      });
      return worker;
    })().catch((err) => {
      ocrWorkerPromise = null;
      throw err;
    });
  }
  return ocrWorkerPromise;
}

async function decodeVehicleImage(file) {
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(file, { imageOrientation: "from-image" });
    } catch {}
    try {
      return await createImageBitmap(file);
    } catch {}
  }
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Не удалось открыть изображение"));
    };
    img.src = url;
  });
}

const OCR_FULL_WHITELIST = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-";
// Для кропов номера: без I, O и Q — иначе OCR рисует «I» вместо «B»
// и коррекция по контрольной сумме выбирает ложный VIN.
const OCR_VIN_WHITELIST = "ABCDEFGHJKLMNPRSTUVWXYZ0123456789-";

function clampByte(value) {
  return value < 0 ? 0 : value > 255 ? 255 : value;
}

function normalizeGrayscaleCanvas(ctx, width, height) {
  const imageData = ctx.getImageData(0, 0, width, height);
  const data = imageData.data;
  const total = width * height;
  const hist = new Uint32Array(256);
  for (let i = 0, p = 0; i < total; i += 1, p += 4) {
    const gray = Math.round(
      data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114
    );
    data[p] = gray;
    data[p + 1] = gray;
    data[p + 2] = gray;
    hist[gray] += 1;
  }

  let low = 0;
  let acc = 0;
  const lowTarget = total * 0.001;
  while (low < 255 && acc < lowTarget) {
    acc += hist[low];
    low += 1;
  }
  let high = 255;
  acc = 0;
  const highTarget = total * 0.005;
  while (high > 0 && acc < highTarget) {
    acc += hist[high];
    high -= 1;
  }
  if (high - low >= 24) {
    const span = high - low;
    for (let p = 0; p < data.length; p += 4) {
      const value = clampByte(Math.round(((data[p] - low) / span) * 255));
      data[p] = value;
      data[p + 1] = value;
      data[p + 2] = value;
    }
  }
  ctx.putImageData(imageData, 0, 0);
}

function prepareVehicleImage(image) {
  const width = image.width || image.naturalWidth || 0;
  const height = image.height || image.naturalHeight || 0;
  if (!width || !height) throw new Error("Не удалось определить размер изображения");

  const previewCanvas = document.createElement("canvas");
  const previewScale = Math.min(1, 1200 / Math.max(width, height));
  previewCanvas.width = Math.max(1, Math.round(width * previewScale));
  previewCanvas.height = Math.max(1, Math.round(height * previewScale));
  const previewCtx = previewCanvas.getContext("2d");
  previewCtx.drawImage(image, 0, 0, previewCanvas.width, previewCanvas.height);
  const previewUrl = previewCanvas.toDataURL("image/jpeg", 0.84);

  const maxSide = Math.max(width, height);
  const maxOcrSide = 2200;
  const minOcrSide = 1600;
  let scale = 1;
  if (maxSide > maxOcrSide) scale = maxOcrSide / maxSide;
  else if (maxSide < minOcrSide) scale = Math.min(3, minOcrSide / maxSide);
  const ocrWidth = Math.max(1, Math.round(width * scale));
  const ocrHeight = Math.max(1, Math.round(height * scale));

  const grayCanvas = document.createElement("canvas");
  grayCanvas.width = ocrWidth;
  grayCanvas.height = ocrHeight;
  const grayCtx = grayCanvas.getContext("2d", { willReadFrequently: true });
  grayCtx.drawImage(image, 0, 0, ocrWidth, ocrHeight);
  normalizeGrayscaleCanvas(grayCtx, ocrWidth, ocrHeight);
  const highPassCanvas = buildHighPassCanvas(grayCanvas, scale);

  return { previewUrl, grayCanvas, highPassCanvas, scale, ocrWidth, ocrHeight };
}

function buildHighPassCanvas(grayCanvas, scale) {
  const width = grayCanvas.width;
  const height = grayCanvas.height;
  const total = width * height;
  if (!total) return grayCanvas;

  const divisor = Math.max(4, Math.round(16 * scale));
  const smallWidth = Math.max(8, Math.round(width / divisor));
  const smallHeight = Math.max(8, Math.round(height / divisor));
  const smallCanvas = document.createElement("canvas");
  smallCanvas.width = smallWidth;
  smallCanvas.height = smallHeight;
  const smallCtx = smallCanvas.getContext("2d");
  smallCtx.imageSmoothingEnabled = true;
  smallCtx.imageSmoothingQuality = "high";
  smallCtx.drawImage(grayCanvas, 0, 0, width, height, 0, 0, smallWidth, smallHeight);

  const bgCanvas = document.createElement("canvas");
  bgCanvas.width = width;
  bgCanvas.height = height;
  const bgCtx = bgCanvas.getContext("2d", { willReadFrequently: true });
  bgCtx.imageSmoothingEnabled = true;
  bgCtx.imageSmoothingQuality = "high";
  bgCtx.drawImage(smallCanvas, 0, 0, smallWidth, smallHeight, 0, 0, width, height);

  const srcCtx = grayCanvas.getContext("2d", { willReadFrequently: true });
  const src = srcCtx.getImageData(0, 0, width, height).data;
  const bg = bgCtx.getImageData(0, 0, width, height).data;
  const diff = new Int16Array(total);
  const hist = new Uint32Array(512);
  for (let i = 0, p = 0; i < total; i += 1, p += 4) {
    const d = bg[p] - src[p];
    diff[i] = d;
    hist[d + 255] += 1;
  }

  const lowTarget = total * 0.05;
  const highTarget = total * 0.995;
  let acc = 0;
  let lo = -255;
  for (let b = 0; b < 512; b += 1) {
    acc += hist[b];
    if (acc >= lowTarget) {
      lo = b - 255;
      break;
    }
  }
  acc = 0;
  let hi = 255;
  for (let b = 0; b < 512; b += 1) {
    acc += hist[b];
    if (acc >= highTarget) {
      hi = b - 255;
      break;
    }
  }
  const span = Math.max(16, hi - lo);

  const outCanvas = document.createElement("canvas");
  outCanvas.width = width;
  outCanvas.height = height;
  const outCtx = outCanvas.getContext("2d");
  const outData = outCtx.createImageData(width, height);
  const od = outData.data;
  for (let i = 0, p = 0; i < total; i += 1, p += 4) {
    let v = ((diff[i] - lo) / span) * 255;
    v = v < 0 ? 0 : v > 255 ? 255 : v;
    const gray = Math.round(255 - v);
    od[p] = gray;
    od[p + 1] = gray;
    od[p + 2] = gray;
    od[p + 3] = 255;
  }
  outCtx.putImageData(outData, 0, 0);
  return outCanvas;
}

function buildAdaptiveCanvas(grayCanvas, { radius, factor = 0.86 } = {}) {
  const width = grayCanvas.width;
  const height = grayCanvas.height;
  const srcCtx = grayCanvas.getContext("2d", { willReadFrequently: true });
  const src = srcCtx.getImageData(0, 0, width, height).data;
  const stride = width + 1;
  const integral = new Uint32Array(stride * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let rowSum = 0;
    const prevRow = y * stride;
    const nextRow = (y + 1) * stride;
    for (let x = 0; x < width; x += 1) {
      rowSum += src[(y * width + x) * 4];
      integral[nextRow + x + 1] = integral[prevRow + x + 1] + rowSum;
    }
  }

  const r = radius || Math.max(12, Math.min(80, Math.round(Math.min(width, height) / 28)));
  const outCanvas = document.createElement("canvas");
  outCanvas.width = width;
  outCanvas.height = height;
  const outCtx = outCanvas.getContext("2d");
  const outData = outCtx.createImageData(width, height);
  const out = outData.data;
  for (let y = 0; y < height; y += 1) {
    const y1 = Math.max(0, y - r);
    const y2 = Math.min(height - 1, y + r);
    const top = y1 * stride;
    const bottom = (y2 + 1) * stride;
    for (let x = 0; x < width; x += 1) {
      const x1 = Math.max(0, x - r);
      const x2 = Math.min(width - 1, x + r);
      const sum =
        integral[bottom + x2 + 1] -
        integral[top + x2 + 1] -
        integral[bottom + x1] +
        integral[top + x1];
      const count = (x2 - x1 + 1) * (y2 - y1 + 1);
      const p = (y * width + x) * 4;
      // Тёмный текст на светлом фоне -> 0, фон -> 255.
      const value = src[p] * count < sum * 0.86 ? 0 : 255;
      out[p] = value;
      out[p + 1] = value;
      out[p + 2] = value;
      out[p + 3] = 255;
    }
  }
  outCtx.putImageData(outData, 0, 0);
  return outCanvas;
}

function buildInvertedCanvas(grayCanvas) {
  const width = grayCanvas.width;
  const height = grayCanvas.height;
  const srcCtx = grayCanvas.getContext("2d", { willReadFrequently: true });
  const src = srcCtx.getImageData(0, 0, width, height);
  const data = src.data;
  for (let p = 0; p < data.length; p += 4) {
    const value = 255 - data[p];
    data[p] = value;
    data[p + 1] = value;
    data[p + 2] = value;
  }
  const outCanvas = document.createElement("canvas");
  outCanvas.width = width;
  outCanvas.height = height;
  outCanvas.getContext("2d").putImageData(src, 0, 0);
  return outCanvas;
}

// Межклассовая дисперсия Отсу — чем больше, тем контрастнее канал для текста.
function otsuStats(hist, total) {
  let sum = 0;
  for (let i = 0; i < 256; i += 1) sum += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let bestThreshold = 128;
  for (let t = 0; t < 256; t += 1) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const v = wB * wF * (mB - mF) * (mB - mF);
    if (v > best) {
      best = v;
      bestThreshold = t;
    }
  }
  return { variance: best, threshold: bestThreshold };
}

// Выбирает цветовой канал (r/g/b/luma) с максимальным контрастом на участке.
// Например, для розового бланка СТС красный канал убирает фон и сетку.
function pickBestChannel(image, rect) {
  const previewWidth = Math.min(600, Math.max(1, Math.round(rect.width)));
  const previewHeight = Math.max(
    1,
    Math.round((rect.height / rect.width) * previewWidth)
  );
  const canvas = document.createElement("canvas");
  canvas.width = previewWidth;
  canvas.height = previewHeight;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(
    image,
    rect.x,
    rect.y,
    rect.width,
    rect.height,
    0,
    0,
    previewWidth,
    previewHeight
  );
  const data = ctx.getImageData(0, 0, previewWidth, previewHeight).data;
  const total = previewWidth * previewHeight;
  const hists = {
    r: new Uint32Array(256),
    g: new Uint32Array(256),
    b: new Uint32Array(256),
    luma: new Uint32Array(256),
  };
  for (let i = 0, p = 0; i < total; i += 1, p += 4) {
    hists.r[data[p]] += 1;
    hists.g[data[p + 1]] += 1;
    hists.b[data[p + 2]] += 1;
    const gray = Math.round(
      data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114
    );
    hists.luma[gray] += 1;
  }
  let best = "luma";
  let bestScore = -1;
  for (const key of ["r", "g", "b", "luma"]) {
    const score = otsuStats(hists[key], total).variance;
    if (score > bestScore) {
      bestScore = score;
      best = key;
    }
  }
  return best;
}

// Определяет прямоугольник самой плотной строки текста на кропе. Bbox от
// Tesseract часто захватывает соседние строки и рамки, а лишний фон сбивает
// PSM 7: ищем непрерывные серии «чернильных» строк и берём самую крупную.
// Для колонок используем растянутый контраст — иначе градиент освещения
// «съедает» светлые символы справа. Тёмную рамку фото отрезаем по самому
// большому разрыву между колонками.
// Возвращает прямоугольник в координатах канвы или null, если обрезать нечего.
function inkTrimRect(canvas) {
  const width = canvas.width;
  const height = canvas.height;
  if (width < 40 || height < 20) return null;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const data = ctx.getImageData(0, 0, width, height).data;
  const total = width * height;
  const hist = new Uint32Array(256);
  for (let p = 0; p < data.length; p += 4) hist[data[p]] += 1;
  const rowLevel = Math.max(
    1,
    Math.round(otsuStats(hist, total).threshold * 0.75)
  );

  // Растяжение контраста 2%..98% по гистограмме.
  let acc = 0;
  let low = 0;
  while (low < 255 && acc < total * 0.02) {
    acc += hist[low];
    low += 1;
  }
  acc = 0;
  let high = 255;
  while (high > 0 && acc < total * 0.02) {
    acc += hist[high];
    high -= 1;
  }
  const lut = new Uint8Array(256);
  const span = Math.max(1, high - low);
  for (let i = 0; i < 256; i += 1) {
    lut[i] = clampByte(Math.round(((i - low) / span) * 255));
  }
  const stretchedHist = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) stretchedHist[lut[i]] += hist[i];
  const colLevel = Math.max(
    1,
    Math.round(otsuStats(stretchedHist, total).threshold * 0.75)
  );

  const isInkRow = (p) => data[p * 4] < rowLevel;
  const isInkCol = (p) => lut[data[p * 4]] < colLevel;

  const rowInk = new Uint32Array(height);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      if (isInkRow(row + x)) rowInk[y] += 1;
    }
  }
  let rowMax = 0;
  for (let y = 0; y < height; y += 1) rowMax = Math.max(rowMax, rowInk[y]);
  const rowThreshold = Math.max(2, Math.round(rowMax * 0.25));
  const rowRuns = [];
  let runStart = -1;
  for (let y = 0; y < height; y += 1) {
    const on = rowInk[y] >= rowThreshold;
    if (on && runStart < 0) runStart = y;
    if (!on && runStart >= 0) {
      rowRuns.push([runStart, y - 1]);
      runStart = -1;
    }
  }
  if (runStart >= 0) rowRuns.push([runStart, height - 1]);
  if (!rowRuns.length) return null;
  let band = rowRuns[0];
  for (const run of rowRuns) {
    if (run[1] - run[0] > band[1] - band[0]) band = run;
  }
  const bandHeight = band[1] - band[0] + 1;
  const bandPad = Math.max(6, Math.round(bandHeight * 0.4));
  const y0 = Math.max(0, band[0] - bandPad);
  const y1 = Math.min(height - 1, band[1] + bandPad);

  const colInk = new Uint32Array(width);
  for (let y = y0; y <= y1; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      if (isInkCol(row + x)) colInk[x] += 1;
    }
  }
  let colMax = 0;
  for (let x = 0; x < width; x += 1) colMax = Math.max(colMax, colInk[x]);
  const colThreshold = Math.max(1, Math.round(colMax * 0.2));
  const colRuns = [];
  runStart = -1;
  for (let x = 0; x < width; x += 1) {
    const on = colInk[x] >= colThreshold;
    if (on && runStart < 0) runStart = x;
    if (!on && runStart >= 0) {
      colRuns.push([runStart, x - 1]);
      runStart = -1;
    }
  }
  if (runStart >= 0) colRuns.push([runStart, width - 1]);
  let x0 = colRuns.length ? colRuns[0][0] : 0;
  let x1 = colRuns.length ? colRuns[colRuns.length - 1][1] : width - 1;
  if (colRuns.length > 1) {
    let gapIndex = -1;
    let gapWidth = 0;
    for (let i = 0; i < colRuns.length - 1; i += 1) {
      const w = colRuns[i + 1][0] - colRuns[i][1] - 1;
      if (w > gapWidth) {
        gapWidth = w;
        gapIndex = i;
      }
    }
    if (gapWidth > Math.max(120, bandHeight * 3)) {
      const leftRuns = gapIndex + 1;
      const rightRuns = colRuns.length - leftRuns;
      if (leftRuns > rightRuns) {
        x1 = colRuns[gapIndex][1];
      } else {
        x0 = colRuns[gapIndex + 1][0];
      }
    }
  }
  // Слева — минимальный запас, справа — большой: у штампованных номеров часто
  // есть смещённый повторный оттиск, и обрезанный справа номер Tesseract
  // собирает с ошибками.
  const marginX = Math.max(8, Math.round(bandHeight * 0.4));
  const marginRight = Math.max(marginX, Math.round(bandHeight * 5.7));
  const y0Margin = Math.max(6, Math.round(bandHeight * 0.75));
  const y1Margin = Math.max(6, Math.round(bandHeight * 0.35));
  x0 = Math.max(0, x0 - marginX);
  x1 = Math.min(width - 1, x1 + marginRight);
  const bandY0 = Math.max(0, band[0] - y0Margin);
  const bandY1 = Math.min(height - 1, band[1] + y1Margin);
  const trimmedWidth = x1 - x0 + 1;
  const trimmedHeight = bandY1 - bandY0 + 1;
  if (trimmedWidth < 24 || trimmedHeight < 12) return null;
  if (trimmedWidth >= width * 0.9 && trimmedHeight >= height * 0.9) return null;
  return { x: x0, y: bandY0, width: trimmedWidth, height: trimmedHeight };
}

// Перекладывает один канал изображения в градации серого.
function applyCanvasChannel(canvas, channel) {
  if (!channel || channel === "luma") return canvas;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const data = imageData.data;
  const offset = channel === "r" ? 0 : channel === "g" ? 1 : 2;
  for (let p = 0; p < data.length; p += 4) {
    const gray = data[p + offset];
    data[p] = gray;
    data[p + 1] = gray;
    data[p + 2] = gray;
  }
  ctx.putImageData(imageData, 0, 0);
  return canvas;
}

// Переводит bbox строки/слова из координат OCR-канвы в координаты исходного фото.
function sourceRectForLine(bbox, scale, srcWidth, srcHeight, kind = "line") {
  const inv = 1 / (scale || 1);
  const x0 = bbox.x0 * inv;
  const y0 = bbox.y0 * inv;
  const x1 = Math.min(srcWidth, bbox.x1 * inv);
  const y1 = Math.min(srcHeight, bbox.y1 * inv);
  const boxHeight = Math.max(4, y1 - y0);
  const padXFactor = kind === "word" ? 0.5 : 0.9;
  const padYFactor = kind === "word" ? 0.25 : 0.6;
  const padX = Math.max(8, Math.round(boxHeight * padXFactor));
  const padY = Math.max(6, Math.round(boxHeight * padYFactor));
  const x = Math.max(0, Math.floor(x0 - padX));
  const y = Math.max(0, Math.floor(y0 - padY));
  return {
    x,
    y,
    width: Math.min(srcWidth - x, Math.ceil(x1 + padX) - x),
    height: Math.min(srcHeight - y, Math.ceil(y1 + padY) - y),
  };
}

// Кроп участка напрямую из исходного фото в выбранном цветовом канале
// с заданным масштабом (одна интерполяция — без промежуточных канвасов,
// иначе двойное передискретирование размывает пунктирный шрифт).
function cropSourceCanvas(image, rect, channel, scale) {
  let s = scale;
  if (!Number.isFinite(s) || s <= 0) {
    s = Math.max(1, Math.min(5, 128 / rect.height));
    s = Math.min(s, 2200 / rect.width, 480 / rect.height);
  }
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(rect.width * s));
  canvas.height = Math.max(1, Math.round(rect.height * s));
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(
    image,
    rect.x,
    rect.y,
    rect.width,
    rect.height,
    0,
    0,
    canvas.width,
    canvas.height
  );
  return applyCanvasChannel(canvas, channel);
}

function collectOcrLines(data) {
  const lines = [];
  const pushEntry = (entry, kind) => {
    if (!entry || !entry.bbox || !String(entry.text || "").trim()) return;
    const x0 = Number(entry.bbox.x0);
    const y0 = Number(entry.bbox.y0);
    const x1 = Number(entry.bbox.x1);
    const y1 = Number(entry.bbox.y1);
    if (![x0, y0, x1, y1].every(Number.isFinite) || x1 <= x0 || y1 <= y0) return;
    lines.push({
      text: String(entry.text),
      confidence: Number(entry.confidence) || 0,
      bbox: { x0, y0, x1, y1 },
      kind,
    });
  };
  const pushLine = (line) => {
    pushEntry(line, "line");
    // Слова дают точный bbox вокруг номера — кроп по ним читается лучше,
    // чем по широкой строке с соседним текстом.
    for (const word of line?.words || []) pushEntry(word, "word");
  };

  const visitBlock = (block) => {
    if (!block) return;
    if (Array.isArray(block.paragraphs)) {
      for (const paragraph of block.paragraphs) {
        for (const line of paragraph?.lines || []) pushLine(line);
      }
    }
    if (Array.isArray(block.lines)) {
      for (const line of block.lines) pushLine(line);
    }
  };

  if (Array.isArray(data?.lines)) {
    for (const line of data.lines) pushLine(line);
  }
  if (Array.isArray(data?.blocks)) {
    for (const block of data.blocks) visitBlock(block);
  }
  if (!lines.length && Array.isArray(data?.words)) {
    for (const word of data.words) pushEntry(word, "word");
  }
  return lines;
}

function lineOverlapRatio(a, b) {
  const x0 = Math.max(a.x0, b.x0);
  const y0 = Math.max(a.y0, b.y0);
  const x1 = Math.min(a.x1, b.x1);
  const y1 = Math.min(a.y1, b.y1);
  if (x1 <= x0 || y1 <= y0) return 0;
  const intersection = (x1 - x0) * (y1 - y0);
  const areaA = Math.max(1, (a.x1 - a.x0) * (a.y1 - a.y0));
  const areaB = Math.max(1, (b.x1 - b.x0) * (b.y1 - b.y0));
  return intersection / Math.min(areaA, areaB);
}

function scoreOcrLine(line) {
  const text = String(line.text || "");
  // Заголовки бланков не могут быть строкой с номером — иначе мусорные
  // «VIN-подобные» окна выигрывают отбор кропов.
  if (isDocTitleLine(text)) return 0;
  const mapped = text.toUpperCase();
  const compact = mapped.replace(/[^A-Z0-9]/g, "");
  if (compact.length < 4 || compact.length > 48) return 0;
  const letters = (compact.match(/[A-Z]/g) || []).length;
  const digits = (compact.match(/\d/g) || []).length;
  if (digits < 2 || letters < 1) return 0;
  if (line.bbox.y1 - line.bbox.y0 < 6) return 0;

  let score = Math.max(0, Number(line.confidence) || 0);
  const lineCandidates = findVinCandidates(text, {
    confidence: line.confidence,
    bonus: 10,
    allowCompactFrame: true,
  });
  if (lineCandidates.length) score += 60;
  if (/\d{5,}/.test(compact)) score += 15;
  if (/VIN|FRAME|КУЗОВ|ШАССИ|РАМА|ИДЕНТИФИКАЦ/i.test(text)) score += 25;
  if (compact.length >= 8 && compact.length <= 22) score += 10;
  if (/^[A-Z0-9]{1,10}-[A-Z0-9]{3,10}$/.test(compact)) score += 25;
  // Похожая на VIN строка: 15–20 символов, буквы и цифры вперемешку
  // (например, «AIGFED4UBAMA4E8708» — искажённый OCR-ом VIN).
  if (compact.length >= 15 && compact.length <= 20) {
    const letters = (compact.match(/[A-Z]/g) || []).length;
    const lineDigits = (compact.match(/\d/g) || []).length;
    if (letters >= 5 && letters <= 13 && lineDigits >= 4 && lineDigits <= 11) {
      score += 50;
    }
    // Длинные числовые серии (номер паспорта ТС, номера приказов) — не номер кузова.
    if (lineDigits > 12) score -= 30;
  }
  // Слова с точным bbox предпочтительнее широкой строки при равном содержимом.
  if (line.kind === "word") score += 15;
  return score;
}

function collectCropTargets(passes) {
  const targets = [];
  for (const pass of passes) {
    if (pass.isCrop) continue;
    for (const line of collectOcrLines(pass.data)) {
      const score = scoreOcrLine(line);
      if (!score) continue;
      const existing = targets.find((item) => lineOverlapRatio(item.line.bbox, line.bbox) > 0.6);
      if (existing) {
        if (score > existing.score) {
          existing.pass = pass;
          existing.line = line;
          existing.score = score;
        }
        continue;
      }
      targets.push({ pass, line, score });
    }
  }
  return targets.sort((a, b) => b.score - a.score);
}

// Ищет слова-метки «VIN». Метка печатается обычным шрифтом и читается даже
// тогда, когда сам номер пунктирным шрифтом не берётся — по её bbox можно
// найти строку с номером и кропнуть её из исходного фото.
function collectLabelTargets(passes) {
  const targets = [];
  for (const pass of passes) {
    if (pass.isCrop) continue;
    for (const line of collectOcrLines(pass.data)) {
      if (line.kind !== "word") continue;
      const compact = String(line.text || "").toUpperCase().replace(/[^A-Z]/g, "");
      if (compact.length < 3 || compact.length > 6) continue;
      if (!/VIN/.test(compact)) continue;
      const existing = targets.find((item) => lineOverlapRatio(item.bbox, line.bbox) > 0.6);
      if (!existing) targets.push({ pass, bbox: line.bbox });
    }
  }
  return targets;
}

function mergeOcrCandidates(pool, incoming) {
  for (const item of incoming) {
    if (!item?.vin) continue;
    const index = pool.findIndex((x) => x.kind === item.kind && x.vin === item.vin);
    if (index === -1) {
      pool.push({ ...item, hits: 1, baseScore: item.score || 0 });
      continue;
    }
    const prev = pool[index];
    // Один и тот же номер, найденный в разных проходах/геометриях кропа —
    // сильный сигнал: голоса учитываются бонусом к итоговому ранжированию.
    prev.hits = (prev.hits || 1) + 1;
    const confidence = Math.max(prev.confidence || 0, item.confidence || 0);
    if ((item.score || 0) > (prev.baseScore || 0)) {
      const { score, ...rest } = item;
      Object.assign(prev, rest);
      prev.baseScore = score || 0;
    } else {
      if (item.checksumValid && !prev.checksumValid) prev.checksumValid = true;
      if (item.exact) prev.exact = true;
    }
    prev.confidence = confidence;
  }
  // Итоговый балл = лучший балл прохода + мягкий бонус за поддержку другими
  // проходами. Систематические ошибки OCR повторяются от геометрии к геометрии
  // и «голосуются» так же, как истинный номер, поэтому бонус не должен
  // перевешивать различия качества чтения.
  for (const item of pool) {
    item.score = (item.baseScore || item.score || 0) + Math.min((item.hits || 1) - 1, 2) * 10;
  }
  pool.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if ((b.hits || 1) !== (a.hits || 1)) return (b.hits || 1) - (a.hits || 1);
    if (a.kind !== b.kind) return a.kind === "vin" ? -1 : 1;
    return String(a.vin).localeCompare(String(b.vin));
  });
  if (pool.length > 10) pool.length = 10;
  return pool;
}

async function recognizeOcrPass(worker, canvas, {
  psm,
  source,
  binary = false,
  allowCompactFrame = false,
  bonus = 0,
  whitelist = OCR_FULL_WHITELIST,
} = {}) {
  await worker.setParameters({
    tessedit_pageseg_mode: psm,
    tessedit_char_whitelist: whitelist,
    preserve_interword_spaces: "1",
  });
  const result = await worker.recognize(canvas, {}, { text: true, blocks: true });
  const data = result?.data || {};
  const candidates = findVinCandidates(data.text || "", {
    confidence: data.confidence || 0,
    bonus,
    allowCompactFrame,
  });
  console.info(`[vehicle-ocr] проход ${source} PSM ${psm}`, {
    textLength: String(data.text || "").length,
    confidence: Math.round(Number(data.confidence) || 0),
    candidates: candidates.map((item) => `${item.vin}:${item.kind}`),
    // Для кроп-проходов логируем текст: по нему отлаживают, какие геометрии
    // кропа читают пунктирный шрифт бланка без ошибок.
    textPreview: binary ? String(data.text || "").trim().slice(0, 80) : undefined,
  });
  return {
    result,
    data,
    text: String(data.text || ""),
    candidates,
    canvas,
    binary,
    source,
    psm,
  };
}

function ocrProgressText(message) {
  const progress = Math.round(Math.max(0, Math.min(1, Number(message?.progress) || 0)) * 100);
  switch (message?.status) {
    case "loading tesseract core":
      return `Загружаем OCR-движок… ${progress}%`;
    case "initializing tesseract":
      return `Готовим распознавание… ${progress}%`;
    case "loading language traineddata":
      return `Загружаем языковую модель… ${progress}%`;
    case "initializing api":
      return `Инициализируем распознавание… ${progress}%`;
    case "recognizing text":
      return `Распознаём VIN на фото… ${progress}%`;
    default:
      return message?.status ? `Обрабатываем фото… ${progress}%` : "Обрабатываем фото…";
  }
}

function clearVehiclePhoto() {
  const v = state.vehicle;
  if (v.ocrBusy) return;
  v.photoUrl = "";
  v.photoName = "";
  v.candidates = [];
  document.querySelectorAll(".vehicle-photo-file").forEach((input) => {
    if (input) input.value = "";
  });
  setVehiclePhotoStatus("");
  renderVehicle();
  renderVehicleCandidates();
}

async function handleVehiclePhoto(file) {
  if (!file) return;
  const v = state.vehicle;
  if (v.ocrBusy) return;
  if (!/^image\//.test(String(file.type || ""))) {
    setVehiclePhotoStatus("Выберите файл изображения", "error");
    return;
  }
  if (file.size > VEHICLE_PHOTO_MAX_BYTES) {
    setVehiclePhotoStatus("Фото слишком большое — выберите файл до 20 МБ", "error");
    return;
  }
  v.ocrBusy = true;
  v.candidates = [];
  renderVehicleCandidates();
  console.info("[vehicle-ocr] старт распознавания", {
    name: file.name || "",
    type: file.type || "",
    size: file.size,
  });
  const photoBtns = [$("#vehicle-gallery-btn"), $("#vehicle-camera-btn")].filter(Boolean);
  const photoClearBtn = $("#vehicle-photo-clear");
  const saveBtn = $("#vehicle-save");
  for (const btn of photoBtns) btn.disabled = true;
  if (photoClearBtn) photoClearBtn.disabled = true;
  if (saveBtn) saveBtn.disabled = true;
  setVehiclePhotoStatus("Готовим фото…", "loading");
  try {
    const image = await decodeVehicleImage(file);
    const prepared = prepareVehicleImage(image);
    v.photoUrl = prepared.previewUrl;
    v.photoName = file.name || "photo";
    renderVehicle();
    setVehiclePhotoStatus("Загружаем OCR-движок…", "loading");
    ocrProgressHandler = (message) => {
      const text = ocrProgressText(message);
      if (text) setVehiclePhotoStatus(text, "loading");
    };
    const worker = await getOcrWorker();

    const passes = [];
    let candidates = [];
    const addPass = (pass) => {
      passes.push(pass);
      candidates = mergeOcrCandidates(candidates, pass.candidates);
    };
    // Доверенный VIN: валидная контрольная сумма, цифровая серийная часть
    // (12–17) и известный WMI. Без этих проверок случайные окна из
    // кириллического текста останавливают пайплайн раньше времени.
    const isTrustedVin = (item) =>
      item.kind === "vin" &&
      item.checksumValid &&
      ((String(item.vin).slice(12).match(/\d/g) || []).length >= 4) &&
      isKnownWmi(item.vin);
    const hasValidVin = () => candidates.some(isTrustedVin);
    // Достаточно доказательств: доверенный VIN либо прочитан «как есть» без
    // правок, либо его нашли минимум два независимых прохода. Иначе единичное
    // чтение пунктирного шрифта часто «проходит» контрольную сумму по ошибке.
    const strongVin = () =>
      candidates.some((item) => isTrustedVin(item) && ((item.hits || 1) >= 2 || item.exact));

    // --- Основной проход: обычное серое изображение с нормализованным контрастом ---
    setVehiclePhotoStatus("Распознаём VIN или Frame на фото…", "loading");
    const primary = await recognizeOcrPass(worker, prepared.grayCanvas, {
      psm: "11",
      source: "gray",
    });
    addPass(primary);

    // --- Если валидного VIN по контрольной сумме нет, пробуем high-pass ---
    if (!hasValidVin()) {
      setVehiclePhotoStatus("Уточняем распознавание по контрасту…", "loading");
      const highPass = await recognizeOcrPass(worker, prepared.highPassCanvas, {
        psm: "11",
        source: "highpass",
      });
      addPass(highPass);
    }

    // --- Блочный проход: собирает строки, которые PSM 11 мог пропустить ---
    if (!hasValidVin()) {
      setVehiclePhotoStatus("Ищем номер по строкам…", "loading");
      const blockPass = await recognizeOcrPass(worker, prepared.grayCanvas, {
        psm: "6",
        source: "gray-block",
      });
      addPass(blockPass);
    }

    // --- Проход с анализом вёрстки (PSM 4): находит строки VIN, которые
    // пропускают PSM 11 и PSM 6 на фото документов с плотной сеткой бланка ---
    if (!hasValidVin()) {
      setVehiclePhotoStatus("Ищем номер по вёрстке документа…", "loading");
      const layoutPass = await recognizeOcrPass(worker, prepared.grayCanvas, {
        psm: "4",
        source: "gray-layout",
      });
      addPass(layoutPass);
    }

    // --- Если кандидатов совсем нет, пробуем адаптивную бинаризацию ---
    if (!candidates.length) {
      setVehiclePhotoStatus("Фото сложное — пробуем контрастную обработку…", "loading");
      const adaptiveCanvas = buildAdaptiveCanvas(prepared.grayCanvas);
      const adaptive = await recognizeOcrPass(worker, adaptiveCanvas, {
        psm: "11",
        source: "adaptive",
        binary: true,
      });
      addPass(adaptive);
      if (!candidates.length) {
        const adaptiveBlock = await recognizeOcrPass(worker, adaptiveCanvas, {
          psm: "6",
          source: "adaptive-block",
          binary: true,
        });
        addPass(adaptiveBlock);
      }
    }

    // --- Последний fallback для светлого текста на тёмном фоне ---
    if (!candidates.length) {
      setVehiclePhotoStatus("Пробуем обработать изображение в инверсии…", "loading");
      const invertedCanvas = buildInvertedCanvas(prepared.grayCanvas);
      const inverted = await recognizeOcrPass(worker, invertedCanvas, {
        psm: "11",
        source: "inverted",
      });
      addPass(inverted);
    }

    // --- Уточнение по строкам и словам: кроп из исходного фото в лучшем канале ---
    const tryCropRect = async (rect, { full = false } = {}) => {
      const channel = pickBestChannel(image, rect);
      // Пробный кроп в масштабе 1:1 (для мелких фото — с апскейлом), чтобы
      // найти границы полосы текста.
      const probeScale =
        rect.width < 900 ? Math.max(1, Math.min(5, 900 / rect.width)) : 1;
      const probe = cropSourceCanvas(image, rect, channel, probeScale);
      const trimRect = inkTrimRect(probe);
      let cropRect = rect;
      if (trimRect) {
        const inv = rect.width / probe.width;
        cropRect = {
          x: Math.max(0, rect.x + trimRect.x * inv),
          y: Math.max(0, rect.y + trimRect.y * inv),
          width: Math.min(image.width, trimRect.width * inv),
          height: Math.min(image.height, trimRect.height * inv),
        };
      }
      // OCR пунктирного шрифта бланков крайне чувствителен к субпиксельному
      // смещению и масштабу кропа, поэтому пробуем несколько геометрий с
      // фиксированным разбросом и голосуем кандидатами. Каждый вариант —
      // один шаг из исходного фото (без цепочки канвасов).
      const shiftSmall = Math.max(4, Math.round(cropRect.height * 0.1));
      const shiftBig = Math.max(8, Math.round(cropRect.height * 0.25));
      const jitterList = full
        ? [
            [0, 0, 0, 1.488],
            [-shiftSmall, -1, -1, 1.5],
            [-shiftSmall, -1, -1, 1.488],
            [-shiftBig, 0, 0, 1.488],
            [0, -1, -1, 1.5],
            [-shiftSmall, 0, -1, 1.488],
            [-shiftBig, -1, -1, 1.45],
            [-shiftSmall, 0, 0, 1.5],
          ]
        : [
            [0, 0, 0, 1.488],
            [-shiftSmall, -1, -1, 1.488],
          ];
      for (const [dx, dy, dh, scaleFactor] of jitterList) {
        const jitterRect = {
          x: Math.max(0, cropRect.x + dx),
          y: Math.max(0, cropRect.y + dy),
          width: cropRect.width,
          height: Math.max(
            12,
            Math.min(
              image.height - Math.max(0, cropRect.y + dy),
              cropRect.height + dh
            )
          ),
        };
        const jitterScale = Math.max(
          1,
          Math.min(
            3,
            scaleFactor,
            2200 / jitterRect.width,
            480 / jitterRect.height
          )
        );
        const channelCrop = cropSourceCanvas(
          image,
          jitterRect,
          channel,
          jitterScale
        );
        const cropMinSide = Math.min(channelCrop.width, channelCrop.height);
        const radiusMain = Math.max(
          16,
          Math.min(80, Math.round(cropMinSide * 0.47))
        );
        const cropPass = await recognizeOcrPass(
          worker,
          buildAdaptiveCanvas(channelCrop, { radius: radiusMain, factor: 0.95 }),
          {
            psm: "7",
            source: `crop-${channel}`,
            binary: true,
            allowCompactFrame: true,
            bonus: 15,
            whitelist: OCR_VIN_WHITELIST,
          }
        );
        addPass({ ...cropPass, isCrop: true });
        if (strongVin()) return true;
      }
      // Базовый кроп без сдвига: обычный и линейный проходы для Frame-номеров
      // и номеров, которые адаптивная бинаризация не берёт.
      const baseCrop = cropSourceCanvas(
        image,
        cropRect,
        channel,
        Math.max(1, Math.min(3, 128 / cropRect.height, 2200 / cropRect.width))
      );
      for (const [psm, binary] of [
        ["7", false],
        ["13", true],
      ]) {
        const basePass = await recognizeOcrPass(worker, baseCrop, {
          psm,
          source: `crop-${channel}-${binary ? "adaptive-line" : "plain"}`,
          binary,
          allowCompactFrame: true,
          bonus: 15,
          whitelist: OCR_VIN_WHITELIST,
        });
        addPass({ ...basePass, isCrop: true });
        if (strongVin()) return true;
      }
      return false;
    };

    if (!hasValidVin()) {
      const cropTargets = collectCropTargets(passes).slice(0, 4);
      for (let i = 0; i < cropTargets.length; i += 1) {
        const target = cropTargets[i];
        setVehiclePhotoStatus(
          `Уточняем строку с номером… (${i + 1}/${cropTargets.length})`,
          "loading"
        );
        const rect = sourceRectForLine(
          target.line.bbox,
          prepared.scale,
          image.width,
          image.height,
          target.line.kind || "line"
        );
        if (await tryCropRect(rect, { full: target.score >= 100 })) break;
      }
    }

    // --- Целевой кроп по метке «VIN»: метка печатается обычным шрифтом и
    // читается даже тогда, когда сам номер пунктирным шрифтом не берётся.
    // Кропаем строку справа от метки и строку под ней — на бланке СТС номер
    // печатается рядом с меткой или строкой ниже.
    if (!strongVin()) {
      const labelTargets = collectLabelTargets(passes).slice(0, 3);
      for (let i = 0; i < labelTargets.length; i += 1) {
        setVehiclePhotoStatus(
          `Ищем номер по метке VIN… (${i + 1}/${labelTargets.length})`,
          "loading"
        );
        const labelRect = sourceRectForLine(
          labelTargets[i].bbox,
          prepared.scale,
          image.width,
          image.height,
          "word"
        );
        const h = Math.max(12, labelRect.height);
        // Широкий регион вокруг метки: номер печатается справа от метки,
        // строкой ниже или левее (в российских СТС подпись занимает две
        // строки, а номер выровнен по левому краю колонки), и при наклонной
        // съёмке жёсткая геометрия промахивается. Регион перекрывает все
        // расклады, строки внутри него находит повторный OCR (PSM 6), и
        // каждую строку-кандидат уточняет точечный кроп.
        const region = {
          x: labelRect.x - Math.round(h * 9),
          y: labelRect.y - Math.round(h * 1.2),
          width: Math.round(h * 20),
          height: Math.round(h * 3.6),
        };
        region.x = Math.max(0, region.x);
        region.y = Math.max(0, region.y);
        region.width = Math.min(region.width, image.width - region.x);
        region.height = Math.min(region.height, image.height - region.y);
        if (region.width < 40 || region.height < 24) continue;
        const regionChannel = pickBestChannel(image, region);
        const regionScale = Math.max(
          1,
          Math.min(3, 2200 / region.width, 480 / region.height)
        );
        const regionCanvas = cropSourceCanvas(
          image,
          region,
          regionChannel,
          regionScale
        );
        const regionPass = await recognizeOcrPass(worker, regionCanvas, {
          psm: "6",
          source: "vin-label-region",
          bonus: 15,
          allowCompactFrame: true,
          whitelist: OCR_FULL_WHITELIST,
        });
        addPass(regionPass);
        if (strongVin()) break;
        const lineTargets = collectCropTargets([regionPass]).slice(0, 3);
        let done = false;
        for (const target of lineTargets) {
          const bb = target.line.bbox;
          const rect = {
            x: region.x + Math.floor(bb.x0 / regionScale),
            y: region.y + Math.floor(bb.y0 / regionScale),
            width: Math.ceil((bb.x1 - bb.x0) / regionScale),
            height: Math.ceil((bb.y1 - bb.y0) / regionScale),
          };
          rect.width = Math.max(
            24,
            Math.min(rect.width, image.width - Math.max(0, rect.x))
          );
          rect.height = Math.max(
            12,
            Math.min(rect.height, image.height - Math.max(0, rect.y))
          );
          if (await tryCropRect(rect, { full: true })) {
            done = true;
            break;
          }
        }
        if (done || strongVin()) break;
      }
    }

    ocrProgressHandler = null;
    console.info("[vehicle-ocr] распознавание завершено", {
      passes: passes.map((pass) => `${pass.source}:psm${pass.psm}`),
      textLength: primary?.data?.text?.length || 0,
      candidates: candidates.map(
        (item) => `${item.vin}:${item.kind}:${item.kind === "frame" ? "frame" : item.checksumValid ? "ok" : "check"}`
      ),
    });
    if (!candidates.length) {
      setVehiclePhotoStatus(
        "Не удалось распознать VIN или Frame. Попробуйте фото крупнее и без бликов или введите номер вручную.",
        "error"
      );
      return;
    }
    // Доверенный VIN (контрольная сумма + известный WMI + цифровая серийная
    // часть) приоритетнее кандидата с формально большим баллом: одиночные
    // «валидные» фейки из мусорных строк обгонять не должны.
    const best = candidates.find(isTrustedVin) || candidates[0];
    v.candidates = candidates.slice(0, 6);
    const input = $("#vehicle-vin");
    if (input) input.value = best.vin;
    updateVehicleInputHint();
    renderVehicleCandidates();
    if (best.kind === "frame") {
      setVehiclePhotoStatus(
        `Распознан Frame ${best.vin}. Проверьте номер и сохраните.`,
        ""
      );
    } else if (best.checksumValid && isTrustedVin(best)) {
      setVehiclePhotoStatus(
        `Распознан VIN ${best.vin}. Проверьте номер и сохраните.`,
        ""
      );
    } else if (best.checksumValid) {
      setVehiclePhotoStatus(
        `Найдено: ${best.vin}. Контрольная сумма сошлась, но производитель незнаком — сверьте номер с документом перед сохранением.`,
        ""
      );
    } else {
      setVehiclePhotoStatus(
        `Найдено: ${best.vin}. Контрольный символ не совпал или не используется для этого VIN — проверьте номер перед сохранением.`,
        "error"
      );
    }
  } catch (err) {
    ocrProgressHandler = null;
    console.error("[vehicle-ocr] ошибка распознавания", err);
    setVehiclePhotoStatus(
      err?.message || "Не удалось распознать VIN на фото. Введите номер вручную.",
      "error"
    );
  } finally {
    ocrProgressHandler = null;
    v.ocrBusy = false;
    for (const btn of photoBtns) btn.disabled = false;
    if (photoClearBtn) photoClearBtn.disabled = false;
    if (saveBtn) saveBtn.disabled = false;
    renderVehicle();
  }
}

async function submitVehicleForm(event) {
  event.preventDefault();
  const v = state.vehicle;
  if (v.saving) return;
  const input = $("#vehicle-vin");
  const check = validateVehicleId(input?.value || "");
  if (!check.ok) {
    updateVehicleInputHint();
    toast(check.error, true);
    input?.focus();
    return;
  }
  v.saving = true;
  const saveBtn = $("#vehicle-save");
  const label = saveBtn?.textContent || "Сохранить";
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = "Сохраняем…";
  }
  try {
    const data = await api("api/settings/vehicle", {
      method: "PUT",
      body: JSON.stringify({ vin: check.value }),
    });
    applyVehiclePayload(data, { keepPhoto: true });
    toast(data?.warning ? "VIN сохранён — проверьте данные автомобиля" : "VIN сохранён");
  } catch (err) {
    if (err?.status === 400) {
      const hint = $("#vehicle-hint");
      if (hint) {
        hint.textContent = err.message || "Некорректный VIN";
        hint.className = "vehicle-hint vehicle-hint-error";
      }
    }
    toast(err.message || "Не удалось сохранить VIN", true);
  } finally {
    v.saving = false;
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = label;
    }
  }
}

async function clearVehicleSettings() {
  const v = state.vehicle;
  if (v.saving) return;
  v.saving = true;
  try {
    const data = await api("api/settings/vehicle", { method: "DELETE", body: "{}" });
    applyVehiclePayload(data, { keepPhoto: false });
    toast("VIN и фото удалены");
  } catch (err) {
    toast(err.message || "Не удалось очистить VIN", true);
  } finally {
    v.saving = false;
  }
}

function renderAuth() {
  const area = $("#auth-area");
  if (!area) return;
  if (state.user) {
    area.innerHTML = `
      <span class="user-chip" title="${esc(state.user.login)}">👤 ${esc(state.user.login)}</span>
      <button type="button" class="btn btn-ghost btn-sm" id="logout-btn">Выйти</button>`;
  } else {
    area.innerHTML = `<button type="button" class="btn" id="auth-open">Войти</button>`;
  }
}

function hideAuthError() {
  const el = $("#auth-error");
  el.hidden = true;
  el.textContent = "";
}

function showAuthError(message) {
  const el = $("#auth-error");
  el.textContent = message;
  el.hidden = false;
}

function setAuthMode(mode) {
  state.authMode = mode === "register" ? "register" : "login";
  const isRegister = state.authMode === "register";
  document.querySelectorAll("[data-auth-tab]").forEach((btn) => {
    const active = btn.dataset.authTab === state.authMode;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });
  $("#auth-submit").textContent = isRegister ? "Зарегистрироваться" : "Войти";
  $("#auth-password").autocomplete = isRegister ? "new-password" : "current-password";
  hideAuthError();
}

function openAuth(mode) {
  setAuthMode(mode || "login");
  $("#auth-login").value = "";
  $("#auth-password").value = "";
  $("#auth-overlay").hidden = false;
  setTimeout(() => $("#auth-login")?.focus(), 0);
}

function closeAuth() {
  $("#auth-overlay").hidden = true;
  hideAuthError();
}

async function submitAuth(e) {
  e.preventDefault();
  if (state.authBusy) return;
  const login = $("#auth-login").value.trim();
  const password = $("#auth-password").value;
  if (/^\S{3,64}$/u.test(login) === false) {
    showAuthError("Логин должен содержать от 3 до 64 символов без пробелов");
    return;
  }
  if (password.length < 4) {
    showAuthError("Пароль должен быть не короче 4 символов");
    return;
  }
  hideAuthError();
  const isRegister = state.authMode === "register";
  state.authBusy = true;
  const btn = $("#auth-submit");
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Подождите…";
  try {
    const data = await api(isRegister ? "api/auth/register" : "api/auth/login", {
      method: "POST",
      body: JSON.stringify({ login, password }),
    });
    state.user = data?.user || null;
    renderAuth();
    closeAuth();
    refreshVehicleSettings({ keepPhoto: false });
    toast(isRegister ? "Регистрация выполнена" : `Вы вошли как ${state.user?.login || login}`);
  } catch (err) {
    showAuthError(err.message || "Не удалось выполнить действие");
  } finally {
    state.authBusy = false;
    btn.disabled = false;
    btn.textContent = label;
  }
}

async function logout() {
  try {
    await api("api/auth/logout", { method: "POST", body: "{}" });
  } catch {}
  state.user = null;
  renderAuth();
  await refreshVehicleSettings({ keepPhoto: false });
  toast("Вы вышли из аккаунта");
}

function bindEvents() {
  $("#cart-toggle").addEventListener("click", () => {
    if ($("#cart-drawer").hidden) openCart();
    else closeCart();
  });
  $("#cart-close").addEventListener("click", closeCart);
  $("#drawer-overlay").addEventListener("click", closeCart);
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!$("#vehicle-cam-overlay").hidden) stopVehicleCamera();
    else if (!$("#vehicle-overlay").hidden) closeVehicle();
    else if (!$("#auth-overlay").hidden) closeAuth();
    else if (!$("#cart-drawer").hidden) closeCart();
  });

  $("#vehicle-open").addEventListener("click", openVehicle);
  $("#vehicle-close").addEventListener("click", closeVehicle);
  $("#vehicle-overlay").addEventListener("click", (e) => {
    if (e.target === e.currentTarget) closeVehicle();
  });
  $("#vehicle-form").addEventListener("submit", submitVehicleForm);
  $("#vehicle-vin").addEventListener("input", () => {
    updateVehicleInputHint();
    renderVehicleCandidates();
  });
  $("#vehicle-camera-btn").addEventListener("click", async () => {
    if (state.vehicle.ocrBusy) return;
    const opened = await openVehicleCamera();
    if (!opened) toast("Камера недоступна — введите VIN или Frame-номер вручную");
  });
  $("#vehicle-cam-shot").addEventListener("click", shootVehicleCamera);
  $("#vehicle-cam-cancel").addEventListener("click", stopVehicleCamera);
  $("#vehicle-cam-close").addEventListener("click", stopVehicleCamera);
  $("#vehicle-photo-clear").addEventListener("click", clearVehiclePhoto);
  $("#vehicle-clear").addEventListener("click", clearVehicleSettings);
  $("#vehicle-candidates").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-vin]");
    if (!btn) return;
    const input = $("#vehicle-vin");
    if (input) {
      input.value = btn.dataset.vin || "";
      input.focus();
    }
    updateVehicleInputHint();
    renderVehicleCandidates();
  });

  $("#auth-area").addEventListener("click", (e) => {
    if (e.target.closest("#auth-open")) openAuth("login");
    if (e.target.closest("#logout-btn")) logout();
  });
  $("#auth-close").addEventListener("click", closeAuth);
  $("#auth-overlay").addEventListener("click", (e) => {
    if (e.target === e.currentTarget) closeAuth();
  });
  document.querySelectorAll("[data-auth-tab]").forEach((btn) => {
    btn.addEventListener("click", () => setAuthMode(btn.dataset.authTab));
  });
  $("#auth-form").addEventListener("submit", submitAuth);

  $("#cart-items").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-action]");
    if (!btn) return;
    const row = btn.closest(".cart-item");
    const item = state.cart.items.find((it) => it.id === row?.dataset.itemId);
    if (!item) return;
    const action = btn.dataset.action;
    if (action === "inc") updateCartItem(item.id, item.quantity + 1);
    if (action === "dec") updateCartItem(item.id, item.quantity - 1);
    if (action === "remove") removeCartItem(item.id);
  });

  $("#cart-clear").addEventListener("click", clearCart);

  $("#assistant-clear").addEventListener("click", () => {
    const a = state.assistant;
    if (a.controller) a.controller.abort();
    a.messages = [];
    a.offerMap = new Map();
    renderAssistantMessages();
    scrollAssistant({ force: true });
    toast("Память ассистента очищена");
    $("#assistant-input")?.focus();
  });
  $("#assistant-form").addEventListener("submit", (e) => {
    e.preventDefault();
    if (state.assistant.busy) {
      state.assistant.controller?.abort();
      return;
    }
    const input = $("#assistant-input");
    const q = input.value.trim();
    if (!q || input.disabled) return;
    input.value = "";
    autoResizeAssistantInput();
    sendAssistant(q);
  });
  $("#assistant-input").addEventListener("input", autoResizeAssistantInput);
  $("#assistant-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (state.assistant.busy || e.currentTarget.disabled) return;
      $("#assistant-form").requestSubmit();
    }
  });
  $("#assistant-messages").addEventListener("click", (e) => {
    const qtyBtn = e.target.closest("[data-assistant-qty]");
    if (qtyBtn) {
      const item = cartItemForOffer(qtyBtn.dataset.offerId);
      if (!item) return;
      const action = qtyBtn.dataset.assistantQty;
      const nextQty = action === "inc" ? item.quantity + 1 : item.quantity - 1;
      updateCartItem(item.id, nextQty);
      return;
    }
    if (e.target.closest("[data-open-cart]")) {
      openCart();
      return;
    }
    const btn = e.target.closest(".add-btn");
    if (!btn) return;
    addOfferToCart(state.assistant.offerMap.get(btn.dataset.offerId), btn);
  });
}

async function init() {
  bindEvents();
  renderCart();
  renderAuth();
  renderVehicle();
  loadAssistantHistory();
  renderAssistantMessages();
  renderAssistantAvailability();
  if (window.matchMedia?.("(min-width: 721px)").matches) {
    setTimeout(() => {
      if (!$("#assistant-input")?.disabled) $("#assistant-input")?.focus();
    }, 0);
  }
  try {
    const auth = await api("api/auth/me");
    state.user = auth?.user || null;
    renderAuth();
  } catch {}
  try {
    const info = await api("api/info");
    const name = info?.store?.name || "Автозапчасти";
    $("#store-name").textContent = name;
    document.title = `${name} — ИИ-поиск и подбор автозапчастей`;
    state.assistant.enabled = Boolean(info?.assistant?.enabled);
    renderAssistantAvailability();
    renderAssistantMessages();
  } catch {}
  refreshVehicleSettings({ keepPhoto: false });
  try {
    const cart = await api("api/cart");
    setCart(cart);
  } catch {}
}

init();
