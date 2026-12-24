const state = {
  cart: { items: [], total: 0, count: 0 },
  candidates: [],
  candidateOffers: new Map(),
  activeIndex: -1,
  offers: [],
  offerMap: new Map(),
  searchSeq: 0,
  offersSeq: 0,
  cartBusy: false,
  user: null,
  authMode: "login",
  authBusy: false,
  assistant: {
    messages: [],
    busy: false,
    controller: null,
    offerMap: new Map(),
    enabled: false,
  },
  car: {
    manufacturers: null,
    manufacturersLoading: false,
    brand: null,
    models: [],
    modelsLoading: false,
    model: null,
    vehicles: [],
    vehiclesLoading: false,
    vehicle: null,
    products: [],
    productsLoading: false,
    product: null,
    productLimit: 60,
    articles: [],
    articlesLoading: false,
    articlesHasMore: false,
    articlesTotal: 0,
    articlesSeq: 0,
    articlesOffset: 0,
    activeArticleIndex: -1,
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
    itemsEl.innerHTML = `<div class="cart-empty">Корзина пуста.<br />Добавьте запчасти из результатов поиска.</div>`;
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
      `<div class="assistant-msg assistant"><div class="assistant-bubble">${esc(ASSISTANT_WELCOME)}</div></div>`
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
    $("#assistant-input")?.focus();
  }
}

function showError(message) {
  const el = $("#search-error");
  el.textContent = message;
  el.hidden = false;
}

function hideError() {
  $("#search-error").hidden = true;
}

function candidateOffersKey(candidate) {
  return `${String(candidate?.brand || "").trim().toUpperCase()}|${String(candidate?.article || "").trim().toUpperCase()}`;
}

function summarizeOffers(offers) {
  const prices = offers
    .map((o) => Number(o?.price))
    .filter((n) => Number.isFinite(n) && n > 0);
  const days = offers
    .map((o) => Math.max(1, Math.round(Number(o?.deliveryDays) || 1)))
    .filter((n) => Number.isFinite(n));
  return {
    count: offers.length,
    minPrice: prices.length ? Math.min(...prices) : null,
    maxPrice: prices.length ? Math.max(...prices) : null,
    minDeliveryDays: days.length ? Math.min(...days) : null,
  };
}

function renderCandidateSummary(candidate) {
  const entry = state.candidateOffers.get(candidateOffersKey(candidate));
  if (!entry || entry.status === "loading") {
    return `<span class="candidate-summary muted">Загружаем стоимость и сроки доставки…</span>`;
  }
  if (entry.status === "error") {
    return `<span class="candidate-summary muted">Стоимость и сроки недоступны</span>`;
  }
  const summary = entry.data?.summary;
  if (!summary || !summary.count || summary.minPrice === null) {
    return `<span class="candidate-summary muted">Нет предложений</span>`;
  }
  const priceRange =
    summary.minPrice === summary.maxPrice
      ? money(summary.minPrice)
      : `${money(summary.minPrice)} – ${money(summary.maxPrice)}`;
  const parts = [`<span class="candidate-price">${esc(priceRange)}</span>`];
  if (summary.minDeliveryDays !== null) {
    parts.push(
      `<span class="candidate-delivery">Мин. срок доставки: ${esc(pluralDays(summary.minDeliveryDays))}</span>`
    );
  }
  parts.push(`<span class="candidate-offers-count">Предложений: ${summary.count}</span>`);
  return `<span class="candidate-summary">${parts.join("")}</span>`;
}

function renderCandidates() {
  const section = $("#candidates-section");
  const container = $("#candidates");
  const hint = $("#candidates-hint");
  if (!state.candidates.length) {
    section.hidden = true;
    container.innerHTML = "";
    return;
  }
  section.hidden = false;
  hint.textContent = `Позиций: ${state.candidates.length}`;
  container.innerHTML = state.candidates
    .map(
      (c, i) => `
      <button type="button" class="candidate${i === state.activeIndex ? " active" : ""}" data-index="${i}">
        <span class="candidate-top">
          <span class="part-brand">${esc(c.brand)}</span>
          <span class="part-article">${esc(c.article)}</span>
          ${c.inOwnWarehouse ? `<span class="badge green">на складе</span>` : ""}
        </span>
        <span class="candidate-desc">${esc(c.description || "Запчасть")}</span>
        ${renderCandidateSummary(c)}
      </button>`
    )
    .join("");
}

async function fetchOffersForCandidate(candidate) {
  const key = candidateOffersKey(candidate);
  const existing = state.candidateOffers.get(key);
  if (existing?.status === "ready") return existing.data;
  if (existing?.promise) return existing.promise;

  const searchSeq = state.searchSeq;
  const params = new URLSearchParams({
    brand: candidate.brand,
    article: candidate.article,
    name: candidate.description || "",
  });
  const entry = { status: "loading" };
  entry.promise = api(`api/offers?${params.toString()}`)
    .then((data) => {
      const offers = Array.isArray(data.offers) ? data.offers : [];
      const result = {
        part: data.part,
        offers,
        total: data.total,
        summary: summarizeOffers(offers),
      };
      if (searchSeq === state.searchSeq) {
        state.candidateOffers.set(key, { status: "ready", data: result });
        renderCandidates();
      }
      return result;
    })
    .catch((err) => {
      if (searchSeq === state.searchSeq) {
        state.candidateOffers.set(key, { status: "error", error: err.message });
        renderCandidates();
      }
      throw err;
    });
  state.candidateOffers.set(key, entry);
  renderCandidates();
  return entry.promise;
}

async function prefetchCandidateOffers(seq) {
  const list = state.candidates.slice();
  let cursor = 0;
  const worker = async () => {
    while (seq === state.searchSeq) {
      const index = cursor;
      cursor += 1;
      if (index >= list.length) return;
      try {
        await fetchOffersForCandidate(list[index]);
      } catch {}
    }
  };
  const workers = Math.min(4, list.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
}

function renderOfferSkeleton() {
  const box = $("#offers");
  box.innerHTML = `<div class="offer-skeleton"></div><div class="offer-skeleton"></div><div class="offer-skeleton"></div>`;
}

function renderOffers(candidate, data) {
  state.offers = Array.isArray(data.offers) ? data.offers : [];
  state.offerMap = new Map(state.offers.map((o) => [o.id, o]));

  const title = $("#offers-title");
  const subtitle = $("#offers-subtitle");
  const count = $("#offers-count");
  const box = $("#offers");
  const name = data.part?.name || candidate.description || "";
  title.textContent = `${candidate.brand} ${candidate.article}`;
  subtitle.textContent = name;
  count.textContent = `Предложений: ${state.offers.length}`;

  if (!state.offers.length) {
    box.innerHTML = `<div class="notice">Для этой позиции сейчас нет доступных предложений.</div>`;
    return;
  }

  box.innerHTML = state.offers
    .map((o) => {
      const badge = o.inStock
        ? `<span class="badge green">В наличии</span>`
        : `<span class="badge amber">Под заказ</span>`;
      const qty = o.quantity > 0 ? `<span>Доступно: ${o.quantity} шт.</span>` : "";
      const delivery = deliveryLabel(o);
      const deliveryHtml = delivery ? `<span>${esc(delivery)}</span>` : "";
      return `
      <article class="offer">
        <div class="offer-main">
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
        <div class="offer-buy">
          <div class="price">${money(o.price)}</div>
          <button type="button" class="btn btn-primary btn-sm add-btn" data-offer-id="${esc(o.id)}">В корзину</button>
        </div>
      </article>`;
    })
    .join("");
}

function openOffersModal(candidate) {
  $("#offers-title").textContent = `${candidate.brand} ${candidate.article}`;
  $("#offers-subtitle").textContent = candidate.description || "";
  $("#offers-count").textContent = "";
  $("#offers-overlay").hidden = false;
  document.body.classList.add("modal-open");
}

function closeOffers() {
  state.offersSeq += 1;
  const overlay = $("#offers-overlay");
  if (!overlay) return;
  overlay.hidden = true;
  document.body.classList.remove("modal-open");
  const box = $("#offers");
  if (box) box.innerHTML = "";
  state.offers = [];
  state.offerMap = new Map();
}

async function loadOffers(candidate) {
  const seq = ++state.offersSeq;
  openOffersModal(candidate);
  renderOfferSkeleton();

  try {
    const data = await fetchOffersForCandidate(candidate);
    if (seq !== state.offersSeq) return;
    renderOffers(candidate, data);
  } catch (err) {
    if (seq !== state.offersSeq) return;
    state.offers = [];
    state.offerMap = new Map();
    $("#offers-count").textContent = "";
    $("#offers").innerHTML = `<div class="notice err">${esc(err.message)}</div>`;
  }
}

function selectCandidate(index) {
  const candidate = state.candidates[index];
  if (!candidate) return;
  state.activeIndex = index;
  renderCandidates();
  loadOffers(candidate);
}

async function runSearch(query) {
  const q = String(query || "").trim();
  if (q.length < 2) {
    showError("Введите минимум 2 символа");
    return;
  }
  hideError();
  const seq = ++state.searchSeq;
  const btn = $("#search-btn");
  btn.disabled = true;
  btn.textContent = "Поиск…";
  closeOffers();
  state.candidateOffers.clear();
  $("#candidates-section").hidden = true;
  $("#empty-state").hidden = true;

  try {
    const data = await api(`api/search?q=${encodeURIComponent(q)}`);
    if (seq !== state.searchSeq) return;
    state.candidates = Array.isArray(data.candidates) ? data.candidates : [];
    state.activeIndex = -1;
    renderCandidates();
    if (!state.candidates.length) {
      $("#empty-state").hidden = false;
      return;
    }
    prefetchCandidateOffers(seq);
  } catch (err) {
    if (seq !== state.searchSeq) return;
    showError(err.message);
  } finally {
    if (seq === state.searchSeq) {
      btn.disabled = false;
      btn.textContent = "Найти";
    }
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

async function addToCart(offerId, btn) {
  await addOfferToCart(state.offerMap.get(offerId), btn);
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

function switchSearchTab(tab) {
  const isCar = tab === "car";
  const isAssistant = tab === "assistant";
  if (isAssistant && !state.assistant.enabled) return;
  const isArticle = !isCar && !isAssistant;
  $("#hero-title").hidden = isAssistant;
  $("#hero-lead").hidden = isAssistant;
  $("#tab-article").classList.toggle("active", isArticle);
  $("#tab-article").setAttribute("aria-selected", isArticle ? "true" : "false");
  $("#tab-car").classList.toggle("active", isCar);
  $("#tab-car").setAttribute("aria-selected", isCar ? "true" : "false");
  $("#tab-assistant").classList.toggle("active", isAssistant);
  $("#tab-assistant").setAttribute("aria-selected", isAssistant ? "true" : "false");
  $("#panel-article").hidden = !isArticle;
  $("#panel-car").hidden = !isCar;
  $("#panel-assistant").hidden = !isAssistant;
  document.body.classList.toggle("assistant-open", isAssistant);
  if (isCar) loadCarManufacturers();
  if (isAssistant) {
    renderAssistantMessages();
    setTimeout(() => {
      scrollAssistant({ force: true });
      $("#assistant-input")?.focus();
    }, 0);
  }
}

const normText = (value) => String(value ?? "").toLowerCase().replace(/ё/g, "е").trim();

function yearRange(item) {
  const from = item?.yearFrom;
  const to = item?.yearTo;
  if (from && to) return `${from}–${to}`;
  if (from) return `с ${from}`;
  if (to) return `до ${to}`;
  return "";
}

async function loadCarManufacturers() {
  const car = state.car;
  if (car.manufacturers || car.manufacturersLoading) return;
  car.manufacturersLoading = true;
  renderCarBrands();
  try {
    const data = await api("api/cars/manufacturers");
    car.manufacturers = Array.isArray(data.manufacturers) ? data.manufacturers : [];
  } catch (err) {
    car.manufacturers = null;
    toast(err.message, true);
  } finally {
    car.manufacturersLoading = false;
    renderCarBrands();
  }
}

function renderCarBrands() {
  const car = state.car;
  const box = $("#car-brand-list");
  const q = normText($("#car-brand-search").value);
  if (car.manufacturersLoading) {
    box.innerHTML = `<div class="car-empty muted">Загружаем марки…</div>`;
    return;
  }
  const list = (car.manufacturers || []).filter(
    (m) => !q || normText(m.name).includes(q) || normText(m.matchcode).includes(q)
  );
  if (!list.length) {
    box.innerHTML = `<div class="car-empty muted">Марки не найдены</div>`;
    return;
  }
  const shown = list.slice(0, 120);
  box.innerHTML =
    shown
      .map(
        (m) => `
        <button type="button" class="car-option${car.brand?.id === m.id ? " active" : ""}" data-brand-id="${esc(m.id)}">
          <strong>${esc(m.name)}</strong>
          <span class="muted">${esc(m.letter || "")}</span>
        </button>`
      )
      .join("") +
    (list.length > shown.length
      ? `<div class="car-empty muted">Показано ${shown.length} из ${list.length} — уточните запрос</div>`
      : "");
}

function renderCarModels() {
  const car = state.car;
  const box = $("#car-model-list");
  if (!car.brand) return;
  if (car.modelsLoading) {
    box.innerHTML = `<div class="car-empty muted">Загружаем модели…</div>`;
    return;
  }
  const q = normText($("#car-model-search").value);
  const list = car.models.filter((m) => !q || normText(m.name).includes(q) || normText(yearRange(m)).includes(q));
  if (!list.length) {
    box.innerHTML = `<div class="car-empty muted">Модели не найдены</div>`;
    return;
  }
  const shown = list.slice(0, 200);
  box.innerHTML =
    shown
      .map((m) => {
        const years = yearRange(m);
        return `
        <button type="button" class="car-option car-option-wide${car.model?.id === m.id ? " active" : ""}" data-model-id="${esc(m.id)}">
          <strong>${esc(m.name)}</strong>
          ${years ? `<small>${esc(years)}</small>` : ""}
        </button>`;
      })
      .join("") +
    (list.length > shown.length
      ? `<div class="car-empty muted">Показано ${shown.length} из ${list.length} — уточните запрос</div>`
      : "");
}

function renderCarVehicles() {
  const car = state.car;
  const box = $("#car-vehicle-list");
  if (!car.model) return;
  if (car.vehiclesLoading) {
    box.innerHTML = `<div class="car-empty muted">Загружаем модификации…</div>`;
    return;
  }
  const q = normText($("#car-vehicle-search").value);
  const list = car.vehicles.filter((v) => {
    if (!q) return true;
    const haystack = normText(
      [v.fullName, v.name, v.constructionLabel, v.engineCode, v.bodyType, v.driveType, v.displacement].join(" ")
    );
    return haystack.includes(q);
  });
  if (!list.length) {
    box.innerHTML = `<div class="car-empty muted">Модификации не найдены</div>`;
    return;
  }
  box.innerHTML = list
    .map((v) => {
      const details = [
        v.constructionLabel,
        v.displacement,
        v.powerPs ? `${Math.round(v.powerPs)} л.с.` : "",
        v.engineCode ? `двигатель ${v.engineCode}` : "",
        v.bodyType,
        v.driveType,
      ]
        .filter(Boolean)
        .join(" · ");
      return `
        <button type="button" class="car-option car-option-wide${car.vehicle?.internalId === v.internalId ? " active" : ""}" data-vehicle-id="${esc(v.internalId)}">
          <strong>${esc(v.fullName || v.name)}</strong>
          ${details ? `<small>${esc(details)}</small>` : ""}
        </button>`;
    })
    .join("");
}

function renderCarProducts() {
  const car = state.car;
  const box = $("#car-product-list");
  const more = $("#car-product-more");
  if (!car.vehicle) return;
  if (car.productsLoading) {
    box.innerHTML = `<div class="car-empty muted">Загружаем каталог деталей…</div>`;
    more.hidden = true;
    return;
  }
  const q = normText($("#car-product-search").value);
  const filtered = car.products.filter(
    (p) => !q || normText(p.name).includes(q) || normText(p.group).includes(q)
  );
  if (!filtered.length) {
    box.innerHTML = `<div class="car-empty muted">Детали не найдены</div>`;
    more.hidden = true;
    return;
  }
  const shown = filtered.slice(0, car.productLimit);
  box.innerHTML = shown
    .map(
      (p) => `
      <button type="button" class="car-option car-option-wide${car.product?.productId === p.productId ? " active" : ""}" data-product-id="${esc(p.productId)}">
        <strong>${esc(p.name)}</strong>
        <small>${esc(p.group || "Каталог")}${p.articleCount ? ` · позиций: ${p.articleCount}` : ""}</small>
      </button>`
    )
    .join("");
  more.hidden = filtered.length <= shown.length;
  more.textContent = `Показать ещё (${filtered.length - shown.length})`;
}

function renderCarArticles() {
  const car = state.car;
  const box = $("#car-article-list");
  const more = $("#car-article-more");
  const countEl = $("#car-article-count");
  const titleEl = $("#car-article-title");
  if (!car.product) return;
  titleEl.textContent = `Каталог: ${car.product.name}`;
  if (car.articlesLoading && !car.articles.length) {
    countEl.textContent = "";
    box.innerHTML = `<div class="car-empty muted">Загружаем позиции каталога…</div>`;
    more.hidden = true;
    return;
  }
  if (!car.articles.length) {
    countEl.textContent = "";
    box.innerHTML = `<div class="car-empty muted">Для этой детали сейчас нет позиций в каталоге.</div>`;
    more.hidden = true;
    return;
  }
  countEl.textContent = `Позиций: ${car.articlesTotal || car.articles.length}`;
  box.innerHTML = car.articles
    .map((a, index) => {
      const oem = a.oemNumbers?.length ? `OE: ${a.oemNumbers.join(", ")}` : "";
      return `
      <button type="button" class="car-article${car.activeArticleIndex === index ? " active" : ""}" data-article-index="${index}">
        <span class="car-article-main">
          <span class="part-line">
            <span class="part-brand">${esc(a.brand)}</span>
            <span class="part-article">${esc(a.article)}</span>
          </span>
          <span class="car-article-name">${esc(a.productName || car.product.name)}</span>
          ${oem ? `<span class="car-article-oem">${esc(oem)}</span>` : ""}
        </span>
        <span class="car-article-go">Подобрать →</span>
      </button>`;
    })
    .join("");
  more.hidden = !car.articlesHasMore || car.articlesLoading;
  more.textContent = car.articlesLoading ? "Загружаем…" : "Показать ещё";
}

async function selectCarBrand(brand) {
  const car = state.car;
  car.brand = brand;
  car.model = null;
  car.models = [];
  car.vehicles = [];
  car.vehicle = null;
  car.products = [];
  car.product = null;
  car.articles = [];
  car.articlesHasMore = false;
  car.articlesTotal = 0;
  car.articlesSeq += 1;
  car.activeArticleIndex = -1;

  $("#car-brand-picked").textContent = brand.name;
  $("#car-model-picked").textContent = "";
  $("#car-vehicle-picked").textContent = "";
  $("#car-product-picked").textContent = "";
  $("#car-model-step").hidden = false;
  $("#car-vehicle-step").hidden = true;
  $("#car-product-step").hidden = true;
  $("#car-article-step").hidden = true;
  $("#car-model-search").value = "";
  $("#car-vehicle-search").value = "";
  $("#car-product-search").value = "";
  renderCarBrands();
  renderCarModels();

  car.modelsLoading = true;
  renderCarModels();
  try {
    const data = await api(`api/cars/models?manufacturerId=${encodeURIComponent(brand.id)}`);
    if (car.brand !== brand) return;
    car.models = Array.isArray(data.models) ? data.models : [];
  } catch (err) {
    if (car.brand !== brand) return;
    car.models = [];
    toast(err.message, true);
  } finally {
    if (car.brand === brand) {
      car.modelsLoading = false;
      renderCarModels();
    }
  }
}

async function selectCarModel(model) {
  const car = state.car;
  if (!car.brand) return;
  car.model = model;
  car.vehicle = null;
  car.vehicles = [];
  car.products = [];
  car.product = null;
  car.articles = [];
  car.articlesHasMore = false;
  car.articlesTotal = 0;
  car.articlesSeq += 1;
  car.activeArticleIndex = -1;

  $("#car-model-picked").textContent = model.name;
  $("#car-vehicle-picked").textContent = "";
  $("#car-product-picked").textContent = "";
  $("#car-vehicle-step").hidden = false;
  $("#car-product-step").hidden = true;
  $("#car-article-step").hidden = true;
  $("#car-vehicle-search").value = "";
  $("#car-product-search").value = "";
  renderCarModels();
  renderCarVehicles();

  car.vehiclesLoading = true;
  renderCarVehicles();
  const brand = car.brand;
  try {
    const params = new URLSearchParams({
      manufacturerId: String(brand.id),
      modelId: String(model.id),
    });
    const data = await api(`api/cars/vehicles?${params.toString()}`);
    if (car.model !== model || car.brand !== brand) return;
    car.vehicles = Array.isArray(data.vehicles) ? data.vehicles : [];
  } catch (err) {
    if (car.model !== model || car.brand !== brand) return;
    car.vehicles = [];
    toast(err.message, true);
  } finally {
    if (car.model === model && car.brand === brand) {
      car.vehiclesLoading = false;
      renderCarVehicles();
    }
  }
}

async function selectCarVehicle(vehicle) {
  const car = state.car;
  car.vehicle = vehicle;
  car.products = [];
  car.product = null;
  car.articles = [];
  car.articlesHasMore = false;
  car.articlesTotal = 0;
  car.articlesSeq += 1;
  car.activeArticleIndex = -1;

  $("#car-vehicle-picked").textContent = vehicle.fullName || vehicle.name;
  $("#car-product-picked").textContent = "";
  $("#car-product-step").hidden = false;
  $("#car-article-step").hidden = true;
  $("#car-product-search").value = "";
  car.productLimit = 60;
  renderCarVehicles();
  renderCarProducts();

  car.productsLoading = true;
  renderCarProducts();
  try {
    const data = await api(`api/cars/products?vehicleId=${encodeURIComponent(vehicle.internalId)}`);
    if (car.vehicle !== vehicle) return;
    car.products = Array.isArray(data.products) ? data.products : [];
  } catch (err) {
    if (car.vehicle !== vehicle) return;
    car.products = [];
    toast(err.message, true);
  } finally {
    if (car.vehicle === vehicle) {
      car.productsLoading = false;
      renderCarProducts();
    }
  }
}

async function loadCarArticles(product, offset, append) {
  const car = state.car;
  if (!car.vehicle) return;
  const seq = ++car.articlesSeq;
  car.articlesLoading = true;
  if (!append) {
    car.articles = [];
    car.articlesTotal = 0;
    car.articlesHasMore = false;
    car.activeArticleIndex = -1;
    car.articlesOffset = 0;
  }
  renderCarArticles();
  const params = new URLSearchParams({
    vehicleId: String(car.vehicle.internalId),
    productId: String(product.productId),
    offset: String(offset || 0),
    limit: "60",
  });
  try {
    const data = await api(`api/cars/articles?${params.toString()}`);
    if (seq !== car.articlesSeq) return;
    const list = Array.isArray(data.articles) ? data.articles : [];
    car.articles = append ? [...car.articles, ...list] : list;
    car.articlesTotal = Number(data.total) || car.articles.length;
    car.articlesHasMore = Boolean(data.hasMore) && list.length > 0;
    car.articlesOffset = Number.isFinite(Number(data.nextOffset))
      ? Number(data.nextOffset)
      : (offset || 0) + list.length;
  } catch (err) {
    if (seq !== car.articlesSeq) return;
    if (!append) car.articles = [];
    toast(err.message, true);
  } finally {
    if (seq === car.articlesSeq) {
      car.articlesLoading = false;
      renderCarArticles();
    }
  }
}

async function selectCarProduct(product) {
  const car = state.car;
  car.product = product;
  $("#car-product-picked").textContent = product.name;
  $("#car-article-step").hidden = false;
  renderCarProducts();
  await loadCarArticles(product, 0, false);
}

async function showCatalogOffers(article, index) {
  const car = state.car;
  car.activeArticleIndex = index;
  renderCarArticles();
  hideError();
  $("#empty-state").hidden = true;
  const candidate = {
    brand: article.brand,
    article: article.article,
    description: article.productName || car.product?.name || "",
  };
  await loadOffers(candidate);
}

function bindEvents() {
  $("#search-form").addEventListener("submit", (e) => {
    e.preventDefault();
    runSearch($("#search-input").value);
  });

  document.querySelectorAll("[data-query]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const q = btn.dataset.query;
      $("#search-input").value = q;
      runSearch(q);
    });
  });

  $("#candidates").addEventListener("click", (e) => {
    const btn = e.target.closest(".candidate");
    if (!btn) return;
    selectCandidate(Number(btn.dataset.index));
  });

  $("#offers").addEventListener("click", (e) => {
    const btn = e.target.closest(".add-btn");
    if (!btn) return;
    addToCart(btn.dataset.offerId, btn);
  });
  $("#offers-close").addEventListener("click", closeOffers);
  $("#offers-overlay").addEventListener("click", (e) => {
    if (e.target === e.currentTarget) closeOffers();
  });

  $("#cart-toggle").addEventListener("click", () => {
    if ($("#cart-drawer").hidden) openCart();
    else closeCart();
  });
  $("#cart-close").addEventListener("click", closeCart);
  $("#drawer-overlay").addEventListener("click", closeCart);
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!$("#offers-overlay").hidden) closeOffers();
    else if (!$("#auth-overlay").hidden) closeAuth();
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

  $("#tab-article").addEventListener("click", () => switchSearchTab("article"));
  $("#tab-car").addEventListener("click", () => switchSearchTab("car"));
  $("#tab-assistant").addEventListener("click", () => switchSearchTab("assistant"));

  $("#car-brand-search").addEventListener("input", renderCarBrands);
  $("#car-brand-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-brand-id]");
    if (!btn) return;
    const brand = (state.car.manufacturers || []).find((m) => String(m.id) === btn.dataset.brandId);
    if (brand) selectCarBrand(brand);
  });
  $("#car-model-search").addEventListener("input", renderCarModels);
  $("#car-model-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-model-id]");
    if (!btn) return;
    const model = state.car.models.find((m) => String(m.id) === btn.dataset.modelId);
    if (model) selectCarModel(model);
  });
  $("#car-vehicle-search").addEventListener("input", renderCarVehicles);
  $("#car-vehicle-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-vehicle-id]");
    if (!btn) return;
    const vehicle = state.car.vehicles.find((v) => String(v.internalId) === btn.dataset.vehicleId);
    if (vehicle) selectCarVehicle(vehicle);
  });
  $("#car-product-search").addEventListener("input", () => {
    state.car.productLimit = 60;
    renderCarProducts();
  });
  $("#car-product-more").addEventListener("click", () => {
    state.car.productLimit += 60;
    renderCarProducts();
  });
  $("#car-product-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-product-id]");
    if (!btn) return;
    const product = state.car.products.find((p) => String(p.productId) === btn.dataset.productId);
    if (product) selectCarProduct(product);
  });
  $("#car-article-more").addEventListener("click", () => {
    if (state.car.product && !state.car.articlesLoading) {
      loadCarArticles(state.car.product, state.car.articlesOffset, true);
    }
  });
  $("#car-article-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-article-index]");
    if (!btn) return;
    const index = Number(btn.dataset.articleIndex);
    const article = state.car.articles[index];
    if (article) showCatalogOffers(article, index);
  });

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
    if (!q) return;
    input.value = "";
    sendAssistant(q);
  });
  $("#assistant-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (state.assistant.busy) return;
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
  try {
    const auth = await api("api/auth/me");
    state.user = auth?.user || null;
    renderAuth();
  } catch {}
  try {
    const info = await api("api/info");
    const name = info?.store?.name || "Автозапчасти";
    $("#store-name").textContent = name;
    document.title = `${name} — поиск и заказ автозапчастей`;
    state.assistant.enabled = Boolean(info?.assistant?.enabled);
    $("#tab-assistant").hidden = !state.assistant.enabled;
  } catch {}
  loadAssistantHistory();
  renderAssistantMessages();
  try {
    const cart = await api("api/cart");
    setCart(cart);
  } catch {}
}

init();
