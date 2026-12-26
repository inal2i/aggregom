const state = {
  cart: { items: [], total: 0, count: 0 },
  cartBusy: false,
  user: null,
  authMode: "login",
  authBusy: false,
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
    if (!$("#auth-overlay").hidden) closeAuth();
    else if (!$("#cart-drawer").hidden) closeCart();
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
  try {
    const cart = await api("api/cart");
    setCart(cart);
  } catch {}
}

init();
