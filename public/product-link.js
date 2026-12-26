(() => {
  "use strict";

  const CARD_SELECTOR = ".cart-item, .assistant-offer";
  const LINK_CLASS = "product-card-link";

  const textOf = (node, max = 400) =>
    String(node?.textContent ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, max);

  function nameElementOf(card) {
    if (card.classList.contains("cart-item")) {
      return card.querySelector(".cart-item-name");
    }
    return card.querySelector(".offer-name");
  }

  function productInfo(card) {
    const brand = textOf(card.querySelector(".part-brand"), 80);
    const article = textOf(card.querySelector(".part-article"), 80);
    if (!brand || !article) return null;

    const nameEl = nameElementOf(card);
    const name = textOf(nameEl);

    const params = new URLSearchParams({ brand, article });
    if (name && name !== "Запчасть") params.set("name", name);
    return { href: `./product.html?${params.toString()}`, brand, article, name };
  }

  function decorateNameLink(link, info) {
    if (link.getAttribute("href") !== info.href) link.href = info.href;
    const label = `Открыть карточку товара ${info.brand} ${info.article}`;
    if (link.getAttribute("aria-label") !== label) link.setAttribute("aria-label", label);
  }

  function processCard(card) {
    if (!(card instanceof Element)) return;
    const info = productInfo(card);
    if (!info) return;
    const nameEl = nameElementOf(card);
    if (!nameEl) return;

    if (nameEl.tagName === "A" && nameEl.classList.contains(LINK_CLASS)) {
      decorateNameLink(nameEl, info);
      return;
    }

    const link = document.createElement("a");
    link.className = `${nameEl.className} ${LINK_CLASS}`.trim();
    link.textContent = nameEl.textContent.trim() || `${info.brand} ${info.article}`;
    decorateNameLink(link, info);
    // Не даём клику по названию дойти до обработчиков выбора/корзины,
    // при этом обычный переход по ссылке не отменяем.
    link.addEventListener("click", (event) => event.stopPropagation());
    nameEl.replaceWith(link);
  }

  function scan() {
    document.querySelectorAll(CARD_SELECTOR).forEach(processCard);
  }

  let scheduled = false;
  function scheduleScan() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      scan();
    });
  }

  function start() {
    scan();
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          if (node.classList.contains(LINK_CLASS)) continue;
          scheduleScan();
          return;
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
