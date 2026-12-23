(() => {
  "use strict";

  const CARD_SELECTOR = ".offer, .candidate, .car-article, .cart-item, .assistant-offer";
  const LINK_CLASS = "product-card-link";
  const WRAP_CLASS = "product-link-wrap";

  const textOf = (node, max = 400) =>
    String(node?.textContent ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, max);

  function productHref(card) {
    const brand = textOf(card.querySelector(".part-brand"), 80);
    const article = textOf(card.querySelector(".part-article"), 80);
    if (!brand || !article) return null;

    let name = "";
    if (card.classList.contains("candidate")) {
      name = textOf(card.querySelector(".candidate-desc"));
    } else if (card.classList.contains("car-article")) {
      name = textOf(card.querySelector(".car-article-name"));
    } else if (card.classList.contains("cart-item")) {
      name = textOf(card.querySelector(".cart-item-name"));
    } else {
      name = textOf(card.querySelector(".offer-name"));
    }

    const params = new URLSearchParams({ brand, article });
    if (name && name !== "Запчасть") params.set("name", name);
    return { href: `./product.html?${params.toString()}`, brand, article };
  }

  function createLink(info) {
    const link = document.createElement("a");
    link.className = LINK_CLASS;
    link.href = info.href;
    link.textContent = "Карточка товара →";
    link.setAttribute("aria-label", `Открыть карточку товара ${info.brand} ${info.article}`);
    // Не даём клику по ссылке дойти до обработчиков выбора/корзины,
    // при этом обычный переход по ссылке не отменяем.
    link.addEventListener("click", (event) => event.stopPropagation());
    return link;
  }

  function updateLink(link, info) {
    if (link.getAttribute("href") !== info.href) link.href = info.href;
    const label = `Открыть карточку товара ${info.brand} ${info.article}`;
    if (link.getAttribute("aria-label") !== label) link.setAttribute("aria-label", label);
  }

  function findDirectLink(container) {
    for (const child of container.children) {
      if (child.classList.contains(LINK_CLASS)) return child;
    }
    return null;
  }

  function ensureLink(container, info) {
    let link = findDirectLink(container);
    if (!link) {
      link = createLink(info);
      container.appendChild(link);
    } else {
      updateLink(link, info);
    }
  }

  function processButtonCard(card, kind, wrapperClass) {
    const info = productHref(card);
    if (!info) return;
    const parent = card.parentElement;
    if (!parent) return;

    if (parent.classList.contains(wrapperClass) && parent.classList.contains(WRAP_CLASS)) {
      ensureLink(parent, info);
      return;
    }

    const wrapper = document.createElement("div");
    wrapper.className = `${WRAP_CLASS} ${wrapperClass}`;
    parent.insertBefore(wrapper, card);
    wrapper.appendChild(card);
    ensureLink(wrapper, info);
  }

  function findContentContainer(card) {
    if (card.classList.contains("offer")) {
      return card.querySelector(".offer-main") || card;
    }
    if (card.classList.contains("assistant-offer")) {
      return card.querySelector(".assistant-offer-main") || card;
    }
    if (card.classList.contains("cart-item")) {
      const line = card.querySelector(".part-line");
      return line?.parentElement || null;
    }
    return null;
  }

  function processCard(card) {
    if (!(card instanceof Element)) return;
    if (card.classList.contains("candidate")) {
      processButtonCard(card, "candidate", "product-link-wrap-candidate");
      return;
    }
    if (card.classList.contains("car-article")) {
      processButtonCard(card, "article", "product-link-wrap-article");
      return;
    }
    const info = productHref(card);
    if (!info) return;
    const container = findContentContainer(card);
    if (!container) return;
    ensureLink(container, info);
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
