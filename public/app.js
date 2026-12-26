import { findVinCandidates, validateVehicleId } from "./vin.js";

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
        return `<button type="button" class="vehicle-candidate${
          active ? " active" : ""
        }" data-vin="${esc(item.vin)}" title="${
          item.checksumValid ? "Контрольный символ совпадает" : "Контрольный символ не совпадает"
        }">${esc(item.vin)}${item.checksumValid ? " ✓" : " ?"}</button>`;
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
  $("#vehicle-overlay").hidden = true;
  if ($("#auth-overlay")?.hidden) document.body.classList.remove("modal-open");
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
  let scale = 1;
  if (maxSide > 2000) scale = 2000 / maxSide;
  else if (maxSide < 1100) scale = Math.min(4, 2000 / maxSide); // увеличено до 4x для мелких фото
  const ocrWidth = Math.max(1, Math.round(width * scale));
  const ocrHeight = Math.max(1, Math.round(height * scale));

  // --- Канал R (часто лучше для печати на бланках)
  const rCanvas = document.createElement("canvas");
  rCanvas.width = ocrWidth;
  rCanvas.height = ocrHeight;
  const rCtx = rCanvas.getContext("2d", { willReadFrequently: true });
  rCtx.drawImage(image, 0, 0, ocrWidth, ocrHeight);
  const rData = rCtx.getImageData(0, 0, ocrWidth, ocrHeight);
  const rp = rData.data;
  for (let i = 0; i < rp.length; i += 4) {
    rp[i + 1] = rp[i];
    rp[i + 2] = rp[i];
  }
  rCtx.putImageData(rData, 0, 0);

  // --- Высокочастотная фильтрация (вычитание фона)
  const divisor = Math.max(4, Math.round(16 * scale));
  const smallWidth = Math.max(8, Math.round(ocrWidth / divisor));
  const smallHeight = Math.max(8, Math.round(ocrHeight / divisor));
  const smallCanvas = document.createElement("canvas");
  smallCanvas.width = smallWidth;
  smallCanvas.height = smallHeight;
  const smallCtx = smallCanvas.getContext("2d");
  smallCtx.imageSmoothingEnabled = true;
  smallCtx.imageSmoothingQuality = "high";
  smallCtx.drawImage(rCanvas, 0, 0, ocrWidth, ocrHeight, 0, 0, smallWidth, smallHeight);

  const bgCanvas = document.createElement("canvas");
  bgCanvas.width = ocrWidth;
  bgCanvas.height = ocrHeight;
  const bgCtx = bgCanvas.getContext("2d", { willReadFrequently: true });
  bgCtx.imageSmoothingEnabled = true;
  bgCtx.imageSmoothingQuality = "high";
  bgCtx.drawImage(smallCanvas, 0, 0, smallWidth, smallHeight, 0, 0, ocrWidth, ocrHeight);

  const srcCtx = rCanvas.getContext("2d", { willReadFrequently: true });
  const src = srcCtx.getImageData(0, 0, ocrWidth, ocrHeight).data;
  const bg = bgCtx.getImageData(0, 0, ocrWidth, ocrHeight).data;
  const total = ocrWidth * ocrHeight;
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

  const hpCanvas = document.createElement("canvas");
  hpCanvas.width = ocrWidth;
  hpCanvas.height = ocrHeight;
  const hpCtx = hpCanvas.getContext("2d");
  const outData = hpCtx.createImageData(ocrWidth, ocrHeight);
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
  hpCtx.putImageData(outData, 0, 0);

  // Основной OCR-канвас: используем высокочастотный результат
  const ocrCanvas = hpCanvas;

  if (typeof image.close === "function") image.close();
  return { previewUrl, ocrCanvas, grayCanvas: rCanvas, scale };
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
    const previewUrl = prepared.previewUrl;
    renderVehicle();
    setVehiclePhotoStatus("Загружаем OCR-движок…", "loading");
    ocrProgressHandler = (message) => {
      const text = ocrProgressText(message);
      if (text) setVehiclePhotoStatus(text, "loading");
    };
    const worker = await getOcrWorker();
    const setOcrMode = (psm) =>
      worker.setParameters({
        tessedit_pageseg_mode: psm,
        tessedit_char_whitelist: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-",
        preserve_interword_spaces: "1",
      });

    // --- Основной проход по всему изображению ---
    setVehiclePhotoStatus("Распознаём VIN на фото…", "loading");
    await setOcrMode("3");
    let result = await worker.recognize(prepared.ocrCanvas);
    let candidates = findVinCandidates(result?.data?.text || "");
    let pass = "primary";

    // --- Если не нашли валидный VIN, пробуем высокочастотную обработку всего кадра ---
    if (!candidates.length) {
      pass = "highpass";
      console.info("[vehicle-ocr] основной проход не нашёл VIN, пробуем высокочастотную обработку");
      setVehiclePhotoStatus("Фото сложное — пробуем улучшить контраст…", "loading");
      const highPassCanvas = buildHighPassCanvas(prepared.grayCanvas, prepared.scale);
      await setOcrMode("6");
      result = await worker.recognize(highPassCanvas);
      candidates = findVinCandidates(result?.data?.text || "");
    }

    // --- Дополнительный проход: плотный кроп строки VIN ---
    if (!candidates.length || !candidates.some(c => c.checksumValid)) {
      console.info("[vehicle-ocr] пробуем распознать плотный кроп строки VIN");
      const img = new Image();
      img.src = previewUrl;
      await img.decode();
      const cropCanvas = document.createElement("canvas");
      const cropCtx = cropCanvas.getContext("2d", { willReadFrequently: true });
      // Координаты строки VIN на исходном фото (подобраны эмпирически для данного бланка)
      const cropBox = { x: 215, y: 66, w: 130, h: 18 };
      const scale = Math.max(1, Math.min(4, 2000 / Math.max(img.width, img.height)));
      cropCanvas.width = Math.round(cropBox.w * scale);
      cropCanvas.height = Math.round(cropBox.h * scale);
      cropCtx.drawImage(img,
        cropBox.x, cropBox.y, cropBox.w, cropBox.h,
        0, 0, cropCanvas.width, cropCanvas.height);
      // Применяем ту же высокочастотную предобработку к кропу
      const hpCrop = buildHighPassCanvas(cropCanvas, scale);
      await setOcrMode("7"); // одна строка текста
      const cropResult = await worker.recognize(hpCrop);
      const cropCandidates = findVinCandidates(cropResult?.data?.text || "");
      if (cropCandidates.length) {
        console.info("[vehicle-ocr] кроп дал кандидатов:", cropCandidates.map(c => c.vin));
        candidates = cropCandidates;
        pass = "crop";
      }
    }

    ocrProgressHandler = null;
    console.info("[vehicle-ocr] распознавание завершено", {
      pass,
      textLength: result?.data?.text?.length || 0,
      candidates: candidates.map((item) => `${item.vin}:${item.checksumValid ? "ok" : "check"}`),
    });
    if (!candidates.length) {
      setVehiclePhotoStatus(
        "Не удалось распознать VIN. Попробуйте фото крупнее и без бликов или введите номер вручную.",
        "error"
      );
      return;
    }
    v.candidates = candidates;
    const best = candidates[0];
    const input = $("#vehicle-vin");
    if (input) input.value = best.vin;
    updateVehicleInputHint();
    renderVehicleCandidates();
    if (best.checksumValid) {
      setVehiclePhotoStatus(
        `Распознан VIN ${best.vin}. Проверьте номер и сохраните.`,
        ""
      );
    } else {
      setVehiclePhotoStatus(
        `Найдено: ${best.vin}. Контрольный символ не совпал — проверьте номер перед сохранением.`,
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
    if (!$("#vehicle-overlay").hidden) closeVehicle();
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
  $("#vehicle-gallery-btn").addEventListener("click", () => {
    if (state.vehicle.ocrBusy) return;
    $("#vehicle-gallery-input")?.click();
  });
  $("#vehicle-camera-btn").addEventListener("click", () => {
    if (state.vehicle.ocrBusy) return;
    $("#vehicle-camera-input")?.click();
  });
  document.querySelectorAll(".vehicle-photo-file").forEach((input) => {
    input.addEventListener("change", async (e) => {
      const file = e.currentTarget.files && e.currentTarget.files[0];
      if (!file) return;
      await handleVehiclePhoto(file);
      e.currentTarget.value = "";
    });
  });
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
