(() => {
  "use strict";

  const $ = (selector) => document.querySelector(selector);
  const RUB = new Intl.NumberFormat("ru-RU", {
    style: "currency",
    currency: "RUB",
    maximumFractionDigits: 0,
  });
  const money = (value) => RUB.format(Number(value) || 0);

  const clean = (value, max = 400) =>
    String(value ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, max);

  const query = new URLSearchParams(window.location.search);
  const queryBrand = clean(query.get("brand"), 80);
  const queryArticle = clean(query.get("article"), 80);
  const queryName = clean(query.get("name"), 400);

  const offers = [];
  const offerMap = new Map();
  let storeName = "Автозапчасти";
  let productTitle = "";
  let currentPart = null;
  let sortMode = "default";

  function make(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function pluralDays(n) {
    const n10 = n % 10;
    const n100 = n % 100;
    if (n10 === 1 && n100 !== 11) return `${n} день`;
    if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return `${n} дня`;
    return `${n} дней`;
  }

  function deliveryText(offer) {
    if (offer.own && offer.inStock) return "";
    const days = Math.max(1, Math.round(Number(offer.deliveryDays) || 1));
    return pluralDays(days);
  }

  function sortedOffers() {
    const list = offers.slice();
    if (sortMode === "price-asc") {
      list.sort((a, b) => (Number(a.price) || 0) - (Number(b.price) || 0));
    } else if (sortMode === "price-desc") {
      list.sort((a, b) => (Number(b.price) || 0) - (Number(a.price) || 0));
    } else if (sortMode === "delivery") {
      const deliveryKey = (offer) => [
        offer.inStock ? 0 : 1,
        Math.max(1, Math.round(Number(offer.deliveryDays) || 1)),
        Math.max(0, Math.round(Number(offer.deliveryHoursMax) || 0)),
        Number(offer.price) || 0,
      ];
      list.sort((a, b) => {
        const ka = deliveryKey(a);
        const kb = deliveryKey(b);
        for (let i = 0; i < ka.length; i += 1) {
          if (ka[i] !== kb[i]) return ka[i] - kb[i];
        }
        return 0;
      });
    }
    return list;
  }

  function toast(message, isError) {
    const el = $("#toast");
    if (!el) return;
    el.textContent = message;
    el.className = isError ? "toast err" : "toast";
    el.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => {
      el.hidden = true;
    }, 3200);
  }

  async function api(path, options = {}) {
    const opts = { ...options, headers: { ...(options.headers || {}) } };
    if (options.body !== undefined) opts.headers["content-type"] = "application/json";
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

  function updateTitle() {
    if (productTitle) {
      document.title = `${productTitle} — ${storeName}`;
    } else {
      document.title = `Карточка товара — ${storeName}`;
    }
  }

  function updateCartCount(cart) {
    const count = Math.max(0, Math.floor(Number(cart?.count) || 0));
    const el = $("#cart-count");
    if (!el) return;
    el.textContent = String(count);
    el.className = count ? "cart-count" : "cart-count empty";
  }

  function showError(message) {
    $("#product-loading").hidden = true;
    $("#product-content").hidden = true;
    const error = $("#product-error");
    error.textContent = message;
    error.hidden = false;
  }

  function placeholder(text) {
    const box = make("div", "product-image-placeholder");
    const icon = make("span", "", "📷");
    icon.setAttribute("aria-hidden", "true");
    box.append(icon, make("div", "", text));
    return box;
  }

  function renderGallery(images, alt) {
    const gallery = $("#product-gallery");
    gallery.replaceChildren();
    if (!images.length) {
      gallery.appendChild(placeholder("Фото товара недоступно"));
      return;
    }

    const frame = make("div", "product-image-frame");
    const mainImage = document.createElement("img");
    mainImage.src = images[0];
    mainImage.alt = alt;
    mainImage.loading = "eager";
    mainImage.addEventListener("error", () => {
      frame.replaceChildren(placeholder("Не удалось загрузить изображение"));
    });
    frame.appendChild(mainImage);
    gallery.appendChild(frame);

    if (images.length <= 1) return;

    const thumbs = make("div", "product-thumbs");
    const buttons = [];
    images.forEach((src, index) => {
      const button = make("button", `product-thumb${index === 0 ? " active" : ""}`);
      button.type = "button";
      button.setAttribute("aria-label", `Показать изображение ${index + 1}`);
      const thumb = document.createElement("img");
      thumb.src = src;
      thumb.alt = "";
      thumb.loading = "lazy";
      button.appendChild(thumb);
      button.addEventListener("click", () => {
        mainImage.src = src;
        buttons.forEach((b) => b.classList.toggle("active", b === button));
      });
      buttons.push(button);
      thumbs.appendChild(button);
    });
    gallery.appendChild(thumbs);
  }

  function renderOffers(part) {
    const box = $("#product-offers");
    const countBadge = $("#product-offers-count");
    const note = $("#product-offer-note");
    box.replaceChildren();
    countBadge.textContent = `Предложений: ${offers.length}`;
    const sortWrap = $("#product-sort-wrap");
    if (sortWrap) sortWrap.hidden = offers.length < 2;
    const sortSelect = $("#product-sort");
    if (sortSelect) sortSelect.value = sortMode;

    if (!offers.length) {
      note.textContent = "Для этой позиции сейчас нет доступных предложений.";
      note.hidden = false;
      box.appendChild(
        make("div", "notice", "Для этой позиции сейчас нет доступных предложений.")
      );
      return;
    }
    note.hidden = true;

    for (const offer of sortedOffers()) {
      const card = make("article", "product-offer");
      const main = make("div", "product-offer-main");

      const partLine = make("div", "part-line");
      partLine.append(
        make("span", "part-brand", offer.brand || part.brand),
        make("span", "part-article", offer.article || part.article)
      );
      main.appendChild(partLine);
      main.appendChild(make("p", "offer-name", offer.name || part.name || "Запчасть"));

      const meta = make("div", "product-offer-meta");
      meta.appendChild(
        make(
          "span",
          `badge ${offer.inStock ? "green" : "amber"}`,
          offer.inStock ? "В наличии" : "Под заказ"
        )
      );
      const delivery = deliveryText(offer);
      if (delivery) meta.appendChild(make("span", "", delivery));
      if (Number(offer.quantity) > 0) {
        meta.appendChild(make("span", "", `Доступно: ${offer.quantity} шт.`));
      }
      main.appendChild(meta);

      const buy = make("div", "product-offer-buy");
      buy.appendChild(make("div", "price", money(offer.price)));
      const button = make("button", "btn btn-primary btn-sm product-add-btn", "В корзину");
      button.type = "button";
      button.dataset.offerId = String(offer.id);
      button.setAttribute(
        "aria-label",
        `Добавить ${offer.brand || part.brand} ${offer.article || part.article} в корзину`
      );
      buy.appendChild(button);

      card.append(main, buy);
      box.appendChild(card);
    }
  }

  function renderBadges() {
    const box = $("#product-badges");
    box.replaceChildren();
    if (!offers.length) {
      box.appendChild(make("span", "badge amber", "Нет предложений"));
      return;
    }
    const prices = offers
      .map((o) => Number(o.price))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (prices.length) {
      box.appendChild(
        make("span", "badge", `Цена от ${money(Math.min(...prices))}`)
      );
    }
    const available = offers.some((o) => Number(o.quantity) > 0);
    box.appendChild(
      make("span", `badge ${available ? "green" : "amber"}`, available ? "В наличии" : "Под заказ")
    );
  }

  function renderCharacteristics(list) {
    const box = $("#product-characteristics");
    box.replaceChildren();
    const items = Array.isArray(list)
      ? list.filter((item) => item && typeof item === "object" && clean(item.value))
      : [];
    if (!items.length) {
      box.appendChild(
        make("p", "product-empty-note", "Характеристики товара в каталоге не указаны.")
      );
      return;
    }
    const dl = make("dl", "product-char-list");
    for (const item of items.slice(0, 40)) {
      dl.appendChild(make("dt", "", clean(item.name, 120) || "Характеристика"));
      dl.appendChild(make("dd", "", clean(item.value, 300)));
    }
    box.appendChild(dl);
  }

  function renderProduct(data) {
    const part = data?.part && typeof data.part === "object" ? data.part : {};
    offers.length = 0;
    offerMap.clear();
    if (Array.isArray(data?.offers)) {
      for (const raw of data.offers) {
        if (!raw || typeof raw !== "object" || !raw.id) continue;
        offers.push(raw);
        offerMap.set(String(raw.id), raw);
      }
    }

    const brand = clean(part.brand || queryBrand, 80);
    const article = clean(part.article || queryArticle, 80);
    if (!brand || !article) {
      showError("В каталоге не удалось определить бренд и артикул товара.");
      return;
    }
    const name = clean(part.name || queryName || "Запчасть", 400);
    productTitle = `${brand} ${article} — ${name}`;
    updateTitle();

    $("#product-brand").textContent = brand;
    $("#product-article").textContent = article;
    $("#product-name").textContent = name;

    const rawImages = Array.isArray(part.images)
      ? part.images
      : part.image
      ? [part.image]
      : [];
    const images = rawImages
      .filter((src) => typeof src === "string" && /^(?:\/)?api\/product\/image\?/.test(src))
      .map((src) => src.replace(/^\/+/, ""))
      .slice(0, 12);
    renderGallery(images, `${brand} ${article} ${name}`);

    renderBadges();
    $("#product-summary").textContent = offers.length
      ? `Найдено предложений: ${offers.length}. Цена, наличие и срок доставки указаны для каждого предложения.`
      : "По этой позиции предложения пока не найдены.";
    currentPart = { brand, article, name };
    renderOffers(currentPart);
    renderCharacteristics(part.characteristics);

    $("#product-loading").hidden = true;
    $("#product-error").hidden = true;
    $("#product-content").hidden = false;
  }

  async function addToCart(offer, button) {
    if (!offer || button.disabled) return;
    button.disabled = true;
    const label = button.textContent;
    button.textContent = "Добавляем…";
    try {
      const cart = await api("api/cart/add", {
        method: "POST",
        body: JSON.stringify({
          offerId: offer.id,
          brand: offer.brand || queryBrand,
          article: offer.article || queryArticle,
          name: offer.name || queryName,
          quantity: 1,
        }),
      });
      updateCartCount(cart);
      toast("Товар добавлен в корзину");
    } catch (err) {
      toast(err.message || "Не удалось добавить товар", true);
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  }

  function bindEvents() {
    $("#product-offers").addEventListener("click", (event) => {
      const button = event.target.closest(".product-add-btn");
      if (!button) return;
      addToCart(offerMap.get(button.dataset.offerId), button);
    });
    $("#product-sort").addEventListener("change", (event) => {
      sortMode = event.target.value;
      if (currentPart) renderOffers(currentPart);
    });
  }

  async function init() {
    bindEvents();
    if (!queryBrand || !queryArticle) {
      showError("В ссылке не указан бренд или артикул товара.");
      return;
    }
    updateTitle();

    api("api/info")
      .then((data) => {
        const name = clean(data?.store?.name, 120);
        if (!name) return;
        storeName = name;
        $("#store-name").textContent = name;
        updateTitle();
      })
      .catch(() => {});

    api("api/cart")
      .then(updateCartCount)
      .catch(() => {});

    const params = new URLSearchParams({ brand: queryBrand, article: queryArticle });
    if (queryName) params.set("name", queryName);
    try {
      const data = await api(`api/product?${params.toString()}`);
      renderProduct(data);
    } catch (err) {
      showError(err.message || "Не удалось загрузить товар");
    }
  }

  init();
})();
