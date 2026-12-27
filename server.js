import http from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { createStore } from "./lib/store.js";
import { ShopClient, ShopError } from "./lib/shop.js";
import { fetchShopImage } from "./lib/shop-image.js";
import { TadamClient, TadamError } from "./lib/tadam.js";
import { loadConfig } from "./lib/config.js";
import { GigaChatClient, GigaChatError } from "./lib/gigachat.js";
import { createTools } from "./lib/tools.js";
import { createMcpServer } from "./lib/mcp.js";
import { createAssistant, sanitizeMessages } from "./lib/assistant.js";
import { createRateLimiter } from "./lib/limit.js";
import {
  cleanText,
  normText,
  numberOr,
  optionalNumber,
  positiveInt,
} from "./lib/util.js";
import {
  extractCharacteristics,
  extractImagePaths,
  normalizeImagePath,
  productImageUrl,
} from "./lib/product.js";
import {
  normalizeVin,
  validateVehicleId,
  vinKey,
} from "./public/vin.js";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(ROOT, "public");

let config;
try {
  config = loadConfig(ROOT);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

const PORT = Number(process.env.PORT || 3011);
const HOST = process.env.HOST || "0.0.0.0";
const DATA_DIR = process.env.DATA_DIR || join(ROOT, "data");
const CART_COOKIE = "st_cid";
const AUTH_COOKIE = "st_sid";
const VEHICLE_COOKIE = "st_vin";
const VEHICLE_COOKIE_TTL_SEC = 365 * 24 * 60 * 60;
const CART_TTL_MS = config.server.cartTtlDays * 24 * 60 * 60 * 1000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SEARCH_TTL_MS = 2 * 60 * 1000;
const OFFERS_TTL_MS = 5 * 60 * 1000;
const OFFER_INDEX_TTL_MS = 15 * 60 * 1000;
const CAR_CACHE_TTL_MS = 30 * 60 * 1000;
const TADAM_CACHE_TTL_MS = 30 * 60 * 1000;

const store = createStore(DATA_DIR);
const db = store.data;
db.users = Object.assign(
  Object.create(null),
  db.users && typeof db.users === "object" ? db.users : {}
);
db.sessions = Object.assign(
  Object.create(null),
  db.sessions && typeof db.sessions === "object" ? db.sessions : {}
);

// Периодическая чистка устаревших корзин и сессий (раньше — только при записи).
const pruneTimer = setInterval(() => {
  pruneCarts();
  pruneSessions();
}, 15 * 60 * 1000);
if (typeof pruneTimer.unref === "function") pruneTimer.unref();

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".gz": "application/gzip",
  ".wasm": "application/wasm",
};

class ClientError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

let shopClient = null;
let shopLoginPromise = null;

const tadamClient = config.tadam.enabled
  ? new TadamClient({
      baseUrl: config.tadam.baseUrl,
      token: config.tadam.token,
      workerId: config.tadam.workerId,
      timeoutMs: config.tadam.timeoutMs,
    })
  : null;

if (!tadamClient) {
  console.warn(`[tadam] Поиск по каталогам недоступен: ${config.tadam.reason}`);
}

function requireTadam() {
  if (!tadamClient) {
    throw new TadamError(
      `Поиск по каталогам не настроен: ${config.tadam.reason || "задайте TADAM_TOKEN и TADAM_WORKER_ID"}`,
      { code: "CONFIG" }
    );
  }
  return tadamClient;
}

async function ensureShopLogin() {
  if (shopClient?.authenticated) return shopClient;
  if (!shopLoginPromise) {
    const client = shopClient || new ShopClient(config.shop.url);
    shopClient = client;
    shopLoginPromise = client
      .login(config.shop.login, config.shop.password)
      .then(() => client)
      .finally(() => {
        shopLoginPromise = null;
      });
  }
  return shopLoginPromise;
}

async function shopGet(path) {
  await ensureShopLogin();
  try {
    return await shopClient.getJSON(path, { timeout: 60000 });
  } catch (err) {
    if (err?.code !== "AUTH") throw err;
    shopClient = new ShopClient(config.shop.url);
    await ensureShopLogin();
    return shopClient.getJSON(path, { timeout: 60000 });
  }
}

async function shopGetBinary(path) {
  await ensureShopLogin();
  try {
    return await fetchShopImage(shopClient, config.shop.url, path, { timeout: 30000 });
  } catch (err) {
    if (err?.code !== "AUTH") throw err;
    shopClient = new ShopClient(config.shop.url);
    await ensureShopLogin();
    return fetchShopImage(shopClient, config.shop.url, path, { timeout: 30000 });
  }
}

function ceilTo(value, step) {
  return Math.ceil(value / step) * step;
}

function normalizeKey(brand, article) {
  return `${String(brand || "").trim().toUpperCase()}|${String(article || "").trim().toUpperCase()}`;
}

function buildOffer(raw, fallbackBrand, fallbackArticle, fallbackName) {
  if (!raw || typeof raw !== "object") return null;
  const supplierId = String(raw.supplierId || "");
  const own = supplierId === "supplier_own";
  const priceValue = numberOr(raw.price, 0);
  const costValue = numberOr(raw.supplierPrice, 0);
  const base = own ? priceValue : costValue > 0 ? costValue : priceValue;
  if (!(base > 0)) return null;

  const price = own
    ? Math.ceil(base)
    : ceilTo(base * (1 + config.storefront.marginPercent / 100), config.storefront.priceRounding);

  const brand = cleanText(raw.brand || fallbackBrand, 80);
  const article = cleanText(raw.article || fallbackArticle, 80);
  if (!brand || !article) return null;

  const externalKey = String(raw.externalId || `${raw.warehouse || ""}|${priceValue}`);
  const id = createHash("sha1")
    .update(
      `${supplierId}|${externalKey}|${brand.toUpperCase()}|${article.toUpperCase()}|${own ? "own" : "ext"}`
    )
    .digest("hex")
    .slice(0, 20);

  const deliveryHoursMin = Math.max(1, Math.round(numberOr(raw.deliveryHoursMin, numberOr(raw.deliveryHours, 24))));
  const deliveryHoursMax = Math.max(
    deliveryHoursMin,
    Math.round(numberOr(raw.deliveryHoursMax, numberOr(raw.deliveryHours, deliveryHoursMin)))
  );
  const deliveryDays =
    numberOr(raw.deliveryDays, 0) > 0
      ? Math.max(1, Math.round(Number(raw.deliveryDays)))
      : Math.max(1, Math.ceil(deliveryHoursMax / 24));
  const quantity = Math.max(0, Math.floor(numberOr(raw.quantityAvailable, 0)));
  const name = cleanText(raw.name || fallbackName || "Запчасть", 400);

  const offer = {
    id,
    brand,
    article,
    name,
    price,
    deliveryDays,
    deliveryHoursMin,
    deliveryHoursMax,
    quantity,
    own,
    inStock: own && quantity > 0,
  };
  return { offer, supplierId, own };
}

const searchCache = new Map();
const offersCache = new Map();
const offerIndex = new Map();

function pruneCache(map, ttlMs, maxSize = 500) {
  const now = Date.now();
  for (const [key, value] of map) {
    if (now - value.at > ttlMs) map.delete(key);
  }
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function indexOffer(offer, at) {
  offerIndex.set(offer.id, { at, offer });
  if (offerIndex.size > 6000) {
    pruneCache(offerIndex, OFFER_INDEX_TTL_MS, 4000);
  }
}

async function searchCandidates(query) {
  const key = normText(query);
  const cached = searchCache.get(key);
  if (cached && Date.now() - cached.at < SEARCH_TTL_MS) return cached.data;

  const data = await shopGet(`/api/search/brands?q=${encodeURIComponent(query)}`);
  const seen = new Set();
  const candidates = [];
  for (const item of Array.isArray(data?.brands) ? data.brands : []) {
    const brand = cleanText(item?.brand, 80);
    const article = cleanText(item?.article, 80);
    if (!brand || !article) continue;
    const k = normalizeKey(brand, article);
    if (seen.has(k)) continue;
    seen.add(k);
    candidates.push({
      brand,
      article,
      description: cleanText(item?.description, 200),
      inOwnWarehouse: Boolean(item?.inOwnWarehouse),
    });
    if (candidates.length >= 12) break;
  }

  const result = { query: cleanText(data?.query || query, 120), candidates };
  searchCache.set(key, { at: Date.now(), data: result });
  pruneCache(searchCache, SEARCH_TTL_MS, 300);
  return result;
}

async function getOffers(brand, article, nameHint) {
  const key = normalizeKey(brand, article);
  const cached = offersCache.get(key);
  if (cached && Date.now() - cached.at < OFFERS_TTL_MS) return cached.data;

  const params = new URLSearchParams({
    q: article,
    brand,
    mode: "json",
  });
  if (nameHint) params.set("name", cleanText(nameHint, 300));

  const data = await shopGet(`/api/search/parts?${params.toString()}`);
  const rawList = Array.isArray(data?.primary) && data.primary.length
    ? data.primary
    : Array.isArray(data?.offers)
    ? data.offers
    : [];

  const byKey = new Map();
  const at = Date.now();
  for (const raw of rawList) {
    const built = buildOffer(raw, brand, article, nameHint);
    if (!built) continue;
    const { offer, supplierId, own } = built;
    indexOffer(offer, at);
    const dedupeKey = `${supplierId}|${offer.brand.toUpperCase()}|${offer.article.toUpperCase()}|${offer.price}|${own ? "own" : "ext"}`;
    const prev = byKey.get(dedupeKey);
    if (!prev) {
      byKey.set(dedupeKey, offer);
      continue;
    }
    const betterDelivery =
      offer.deliveryDays < prev.deliveryDays ||
      (offer.deliveryDays === prev.deliveryDays && offer.deliveryHoursMax < prev.deliveryHoursMax);
    const merged = {
      ...prev,
      quantity: Math.max(prev.quantity, offer.quantity),
      deliveryDays: betterDelivery ? offer.deliveryDays : prev.deliveryDays,
      deliveryHoursMin: betterDelivery ? offer.deliveryHoursMin : prev.deliveryHoursMin,
      deliveryHoursMax: betterDelivery ? offer.deliveryHoursMax : prev.deliveryHoursMax,
    };
    byKey.set(dedupeKey, merged);
    if (merged.id !== prev.id) indexOffer(merged, at);
  }

  const offers = [...byKey.values()].sort((a, b) => {
    if (a.inStock !== b.inStock) return a.inStock ? -1 : 1;
    if (a.price !== b.price) return a.price - b.price;
    if (a.deliveryDays !== b.deliveryDays) return a.deliveryDays - b.deliveryDays;
    return a.brand.localeCompare(b.brand);
  });

  const images = extractImagePaths(data)
    .map(productImageUrl)
    .filter(Boolean);
  const characteristics = extractCharacteristics(data);

  const result = {
    part: {
      brand: cleanText(brand, 80),
      article: cleanText(article, 80),
      name: cleanText(offers[0]?.name || nameHint || "", 400),
      image: images[0] || null,
      images,
      characteristics,
    },
    offers,
    total: Math.max(offers.length, numberOr(data?.total, offers.length)),
  };

  offersCache.set(key, { at, data: result });
  pruneCache(offersCache, OFFERS_TTL_MS, 300);
  return result;
}

function findCachedOffer(offerId) {
  const entry = offerIndex.get(offerId);
  if (!entry) return null;
  if (Date.now() - entry.at > OFFER_INDEX_TTL_MS) {
    offerIndex.delete(offerId);
    return null;
  }
  return entry.offer;
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) {
      const raw = part.slice(i + 1).trim();
      try {
        out[part.slice(0, i).trim()] = decodeURIComponent(raw);
      } catch {
        out[part.slice(0, i).trim()] = raw;
      }
    }
  }
  return out;
}

function isHttps(req) {
  return (
    req.headers["x-forwarded-proto"] === "https" ||
    req.headers["x-forwarded-ssl"] === "on" ||
    Boolean(req.socket.encrypted)
  );
}

function appendSetCookie(res, value) {
  const prev = res.getHeader("Set-Cookie");
  const list = prev ? (Array.isArray(prev) ? prev : [String(prev)]) : [];
  res.setHeader("Set-Cookie", [...list, value]);
}

function buildCookie(req, name, value, maxAgeSec) {
  const parts = [
    `${name}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSec}`,
  ];
  if (isHttps(req)) parts.push("Secure");
  return parts.join("; ");
}

function setCartCookie(req, res, token, maxAgeSec) {
  appendSetCookie(res, buildCookie(req, CART_COOKIE, token, maxAgeSec));
}

function setAuthCookie(req, res, token, maxAgeSec) {
  appendSetCookie(res, buildCookie(req, AUTH_COOKIE, token, maxAgeSec));
}

function setVehicleCookie(req, res, vin, maxAgeSec = VEHICLE_COOKIE_TTL_SEC) {
  appendSetCookie(
    res,
    buildCookie(req, VEHICLE_COOKIE, encodeURIComponent(vin || ""), maxAgeSec)
  );
}

function clearVehicleCookie(req, res) {
  setVehicleCookie(req, res, "", 0);
}

function hashPassword(password, salt) {
  return scryptSync(password, salt, 64).toString("hex");
}

function verifyPassword(password, salt, expected) {
  const actual = Buffer.from(hashPassword(password, salt), "hex");
  const saved = Buffer.from(String(expected || ""), "hex");
  return actual.length === saved.length && timingSafeEqual(actual, saved);
}

function sessionKey(token) {
  return createHash("sha256").update(token).digest("hex");
}

function parseAuthToken(req) {
  const token = parseCookies(req.headers.cookie)[AUTH_COOKIE];
  return /^[a-f0-9]{64}$/.test(String(token || "")) ? token : null;
}

function pruneSessions() {
  const now = Date.now();
  let changed = false;
  for (const [key, session] of Object.entries(db.sessions)) {
    const expires = Date.parse(session?.expiresAt || 0);
    if (!Number.isFinite(expires) || expires <= now) {
      delete db.sessions[key];
      changed = true;
    }
  }
  if (changed) store.touch();
}

function getSession(req) {
  const token = parseAuthToken(req);
  if (!token) return null;
  const key = sessionKey(token);
  const session = db.sessions[key];
  if (!session) return null;
  if (!Number.isFinite(Date.parse(session.expiresAt || 0)) || Date.parse(session.expiresAt) <= Date.now()) {
    delete db.sessions[key];
    store.touch();
    return null;
  }
  const user = Object.hasOwn(db.users, session.loginLower) ? db.users[session.loginLower] : null;
  if (!user) {
    delete db.sessions[key];
    store.touch();
    return null;
  }
  return { token, key, session, user };
}

function createSession(user) {
  pruneSessions();
  const token = randomBytes(32).toString("hex");
  const now = Date.now();
  db.sessions[sessionKey(token)] = {
    loginLower: user.loginLower,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
  };
  store.touch();
  return token;
}

function publicUser(user) {
  return {
    id: user.id,
    login: user.login,
    createdAt: user.createdAt,
  };
}

function userVehicleId(user) {
  const check = validateVehicleId(user?.settings?.vin);
  return check.ok ? check.value : "";
}

function guestVehicleId(req) {
  const raw = parseCookies(req.headers.cookie)[VEHICLE_COOKIE];
  const check = validateVehicleId(raw);
  return check.ok ? check.value : "";
}

function storedVehicleVin(req) {
  const current = getSession(req);
  if (current) return userVehicleId(current.user);
  return guestVehicleId(req);
}

function migrateGuestVehicle(req, res, user) {
  const guest = guestVehicleId(req);
  if (guest && !userVehicleId(user)) {
    user.settings = {
      ...(user.settings && typeof user.settings === "object" ? user.settings : {}),
      vin: guest,
      updatedAt: new Date().toISOString(),
    };
    store.touch();
  }
  clearVehicleCookie(req, res);
}

function saveUserVehicle(user, vin) {
  user.settings = {
    ...(user.settings && typeof user.settings === "object" ? user.settings : {}),
    vin,
    updatedAt: new Date().toISOString(),
  };
  store.touch();
}

function removeUserVehicle(user) {
  if (!user?.settings || typeof user.settings !== "object" || !user.settings.vin) return;
  delete user.settings.vin;
  user.settings.updatedAt = new Date().toISOString();
  store.touch();
}

function publicVehicle(vehicle) {
  if (!vehicle || typeof vehicle !== "object") return null;
  const params = vehicle.parameters && typeof vehicle.parameters === "object"
    ? vehicle.parameters
    : {};
  return {
    vin: vehicle.vin || null,
    frame: vehicle.frame || null,
    vendor: cleanText(vehicle.vendor, 60),
    model: cleanText(vehicle.model, 120),
    production_year: Number.isFinite(Number(vehicle.production_year))
      ? Number(vehicle.production_year)
      : null,
    engine_model: cleanText(params.engine_model, 80),
    engine_capacity_cc: Number.isFinite(Number(params.engine_capacity_cc))
      ? Number(params.engine_capacity_cc)
      : null,
    production_date: cleanText(params.production_date, 40),
    transmission_type: cleanText(params.transmission_type, 60),
  };
}

async function resolveVehicleByVin(vin) {
  if (!tadamClient) {
    return { vehicle: null, warning: config.tadam.reason || "Каталог не настроен" };
  }
  const lookup = tadamOpenVehicleByVin(vin, { create: false })
    .then((vehicle) => ({ vehicle: publicVehicle(vehicle), warning: "" }))
    .catch((err) => {
      if (err instanceof TadamError) {
        if (err.code === "NOT_FOUND") {
          return { vehicle: null, warning: "Автомобиль с таким VIN не найден в каталоге" };
        }
        if (err.code === "BAD_VIN") {
          return { vehicle: null, warning: "Не удалось проверить VIN в каталоге" };
        }
        if (err.code !== "CONFIG") {
          console.error("[vehicle]", err.code, err.message);
        }
        return { vehicle: null, warning: "Каталог временно недоступен — VIN сохранён" };
      }
      console.error("[vehicle]", err);
      return { vehicle: null, warning: "Не удалось загрузить данные автомобиля" };
    });
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(
      () => resolve({ vehicle: null, warning: "Каталог не ответил вовремя — VIN сохранён" }),
      12000
    );
    timer.unref?.();
  });
  try {
    return await Promise.race([lookup, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function vehiclePayload(vin, source) {
  const check = validateVehicleId(vin);
  if (!check.ok) {
    return {
      vin: null,
      kind: null,
      checksumValid: true,
      vehicle: null,
      warning: "",
      source,
    };
  }
  const resolved = await resolveVehicleByVin(check.value);
  const warnings = [check.warning, resolved.warning].filter(Boolean);
  return {
    vin: check.value,
    kind: check.kind,
    checksumValid: check.checksumValid,
    vehicle: resolved.vehicle,
    warning: warnings.join(". "),
    source,
  };
}

function pruneCarts() {
  const now = Date.now();
  for (const [id, cart] of Object.entries(db.carts)) {
    const ts = Date.parse(cart?.updatedAt || cart?.createdAt || 0);
    if (!Number.isFinite(ts) || now - ts > CART_TTL_MS) delete db.carts[id];
  }
}

function findCart(req) {
  const token = parseCookies(req.headers.cookie)[CART_COOKIE];
  const id = /^[a-f0-9]{32}$/.test(String(token || "")) ? token : null;
  let cart = id ? db.carts[id] : null;
  if (cart) {
    const ts = Date.parse(cart.updatedAt || cart.createdAt || 0);
    if (!Number.isFinite(ts) || Date.now() - ts > CART_TTL_MS) {
      delete db.carts[id];
      cart = null;
      store.touch();
    }
  }
  return cart;
}

function ensureCart(req, res) {
  const cart = findCart(req);
  if (cart) return cart;
  pruneCarts();
  const id = randomBytes(16).toString("hex");
  const now = new Date().toISOString();
  const newCart = { id, createdAt: now, updatedAt: now, items: {} };
  db.carts[id] = newCart;
  setCartCookie(req, res, id, Math.floor(CART_TTL_MS / 1000));
  store.touch();
  return newCart;
}

function publicCart(cart) {
  const items = [];
  let total = 0;
  let count = 0;
  for (const it of Object.values(cart?.items || {})) {
    const price = numberOr(it.price, 0);
    const quantity = Math.max(1, Math.floor(numberOr(it.quantity, 1)));
    const sum = price * quantity;
    total += sum;
    count += quantity;
    items.push({
      id: it.offerId,
      brand: it.brand,
      article: it.article,
      name: it.name,
      price,
      quantity,
      sum,
      own: Boolean(it.own),
      inStock: Boolean(it.inStock),
      deliveryDays: Math.max(1, Math.round(numberOr(it.deliveryDays, 1))),
      availableQty: Math.max(0, Math.floor(numberOr(it.availableQty, 0))),
    });
  }
  return { items, total, count, updatedAt: cart?.updatedAt || null };
}

function touchCart(cart) {
  cart.updatedAt = new Date().toISOString();
  store.touch();
}

function sendJSON(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(body);
}

function sendError(res, status, message, code) {
  sendJSON(res, status, code ? { error: message, code } : { error: message });
}

async function readJson(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new ClientError(413, "Слишком большой запрос");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ClientError(400, "Некорректный JSON");
  }
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const originHost = new URL(origin).hostname;
    const host = String(req.headers.host || "").split(":")[0];
    return originHost === host;
  } catch {
    return false;
  }
}

function publicOffer(offer) {
  return {
    id: offer.id,
    brand: offer.brand,
    article: offer.article,
    name: offer.name,
    price: offer.price,
    deliveryDays: offer.deliveryDays,
    deliveryHoursMin: offer.deliveryHoursMin,
    deliveryHoursMax: offer.deliveryHoursMax,
    quantity: offer.quantity,
    own: offer.own,
    inStock: offer.inStock,
  };
}

const carCache = new Map();

async function carFetch(path) {
  const cached = carCache.get(path);
  if (cached && Date.now() - cached.at < CAR_CACHE_TTL_MS) return cached.data;
  const data = await shopGet(path);
  if (data && data.status === "error") {
    throw new ClientError(502, cleanText(data.error || "Ошибка каталога автомобилей", 200));
  }
  carCache.set(path, { at: Date.now(), data });
  if (carCache.size > 400) pruneCache(carCache, CAR_CACHE_TTL_MS, 300);
  return data;
}


async function getCarManufacturers(query = "") {
  const q = cleanText(query, 80);
  const data = await carFetch(`/api/tecdoc/manufacturers${q ? `?q=${encodeURIComponent(q)}` : ""}`);
  return (Array.isArray(data?.manufacturers) ? data.manufacturers : [])
    .map((item) => ({
      id: Number(item?.id),
      name: cleanText(item?.name, 120),
      matchcode: cleanText(item?.matchcode, 120),
      letter: cleanText(item?.letter, 4),
    }))
    .filter((item) => Number.isFinite(item.id) && item.name);
}

async function getCarModels(manufacturerId) {
  const data = await carFetch(`/api/tecdoc/models?manufacturerId=${manufacturerId}`);
  return (Array.isArray(data?.models) ? data.models : [])
    .map((item) => ({
      id: Number(item?.id),
      name: cleanText(item?.name, 160),
      yearFrom: optionalNumber(item?.yearFrom),
      yearTo: optionalNumber(item?.yearTo),
    }))
    .filter((item) => Number.isFinite(item.id) && item.name);
}

async function getCarVehicles(manufacturerId, modelId) {
  const data = await carFetch(
    `/api/tecdoc/vehicles?manufacturerId=${manufacturerId}&modelId=${modelId}&includeHidden=0`
  );
  return (Array.isArray(data?.vehicles) ? data.vehicles : [])
    .map((item) => {
      const internalId = positiveInt(item?.internalId) || positiveInt(item?.id);
      return {
        internalId,
        name: cleanText(item?.name, 120),
        fullName: cleanText(item?.fullName, 240),
        yearFrom: optionalNumber(item?.yearFrom),
        yearTo: optionalNumber(item?.yearTo),
        constructionLabel: cleanText(item?.constructionLabel, 80),
        bodyType: cleanText(item?.bodyType, 60),
        driveType: cleanText(item?.driveType, 60),
        displacement: cleanText(item?.displacement, 40),
        powerPs: optionalNumber(item?.powerPs),
        powerKw: optionalNumber(item?.powerKw),
        capacityCcm: optionalNumber(item?.capacityCcm),
        cylinders: optionalNumber(item?.cylinders),
        engineCode: cleanText(item?.engineCode, 80),
      };
    })
    .filter((item) => item.internalId);
}

async function getCarProducts(vehicleId, query = "") {
  const q = cleanText(query, 100).toLowerCase();
  const data = await carFetch(`/api/tecdoc/products?vehicleInternalId=${vehicleId}&treeId=1`);
  const seen = new Set();
  const products = [];
  for (const item of Array.isArray(data?.products) ? data.products : []) {
    const productId = positiveInt(item?.productId);
    const name = cleanText(item?.name || item?.nameEn, 200);
    if (!productId || !name || seen.has(productId)) continue;
    const group = cleanText(item?.group || item?.groupEn, 160);
    const groupEn = cleanText(item?.groupEn, 160);
    const nameEn = cleanText(item?.nameEn, 200);
    if (q) {
      const haystack = `${name}\n${nameEn}\n${group}\n${groupEn}`.toLowerCase();
      if (!haystack.includes(q)) continue;
    }
    seen.add(productId);
    products.push({
      productId,
      name,
      group,
      articleCount: Math.max(0, Math.floor(numberOr(item?.articleCount, 0))),
    });
  }
  return products;
}

async function getCarArticles(vehicleId, productId, { offset = 0, limit = 60 } = {}) {
  const safeOffset = Math.max(0, Math.floor(numberOr(offset, 0)));
  const safeLimit = Math.min(100, Math.max(1, Math.floor(numberOr(limit, 60))));
  const data = await carFetch(
    `/api/tecdoc/articles?vehicleInternalId=${vehicleId}&productId=${productId}&treeId=1&limit=${safeLimit}&offset=${safeOffset}`
  );
  const seen = new Set();
  const articles = [];
  const rawArticles = Array.isArray(data?.articles) ? data.articles : [];
  for (const item of rawArticles) {
    const brand = cleanText(item?.brand, 80);
    const article = cleanText(item?.article, 80);
    if (!brand || !article) continue;
    const key = `${brand.toUpperCase()}|${article.toUpperCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const oemNumbers = Array.isArray(item?.oemNumbers)
      ? item.oemNumbers.map((v) => cleanText(v, 80)).filter(Boolean).slice(0, 8)
      : [];
    articles.push({
      brand,
      article,
      productName: cleanText(item?.productName || item?.productNameEn, 200),
      oemNumbers,
    });
  }
  return {
    articles,
    offset: safeOffset,
    limit: safeLimit,
    nextOffset: safeOffset + rawArticles.length,
    hasMore: Boolean(data?.hasMore),
    total: Math.max(articles.length, Math.floor(numberOr(data?.totalCount, articles.length))),
  };
}

const tadamVehicleCache = new Map();
const tadamOrderInfoCache = new Map();
const tadamTreeCache = new Map();

function cachedEntry(map, key) {
  const entry = map.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > TADAM_CACHE_TTL_MS) {
    map.delete(key);
    return null;
  }
  return entry.data;
}

function buildVehicle({ orderId, vin, info, car, modifications, created = false }) {
  const params = info?.parameters && typeof info.parameters === "object" ? info.parameters : {};
  const productionDate = cleanText(params.productionDate, 40);
  const yearMatch = /^(\d{4})/.exec(productionDate);
  return {
    order_id: cleanText(orderId, 80),
    car_id: cleanText(info?.id || car?.id || "", 80) || null,
    vin: cleanText(info?.vin || car?.vin || vin, 40),
    frame: cleanText(info?.vin2 || car?.vin2 || "", 40) || null,
    vendor: cleanText(info?.vendor || car?.vendor || "", 60),
    model: cleanText(info?.model || car?.model || "", 120),
    production_year: yearMatch ? Number(yearMatch[1]) : null,
    parameters: {
      engine_model: cleanText(params.engineModel, 80) || null,
      engine_capacity_cc: optionalNumber(params.engineCapacity),
      production_date: productionDate || null,
      transmission_type: cleanText(params.transmissionType, 60) || null,
      speed_count: optionalNumber(params.speedCount),
    },
    has_catalog: Boolean(info?.hasCatalog),
    catalog_loaded: Boolean(info?.catalogIsLoaded),
    is_allow_search: Boolean(info?.isAllowSearch),
    is_trusty_catalog: Boolean(info?.isTrustyCatalog),
    created: Boolean(created),
    modifications: (Array.isArray(modifications) ? modifications : []).map((m) => ({
      modification_id: cleanText(m?.carInCatalogModificationId, 80) || null,
      model: cleanText(m?.model, 120) || null,
      vendor: cleanText(m?.vendor, 60) || null,
      parameters: Object.fromEntries(
        (Array.isArray(m?.parameters) ? m.parameters : [])
          .map((p) => [cleanText(p?.key, 60), cleanText(p?.value, 400)])
          .filter(([key, value]) => key && value)
      ),
    })),
  };
}

function vehicleSummary(vehicle) {
  return {
    order_id: vehicle.order_id,
    car_id: vehicle.car_id,
    vin: vehicle.vin,
    frame: vehicle.frame,
    vendor: vehicle.vendor,
    model: vehicle.model,
    production_year: vehicle.production_year,
  };
}

async function tadamGetCarInfo(orderId) {
  const key = cleanText(orderId, 80);
  const cached = cachedEntry(tadamOrderInfoCache, key);
  if (cached) return cached;
  const info = await requireTadam().getCarInfo(key);
  if (!info || typeof info !== "object") {
    throw new TadamError("Автомобиль не найден в каталоге", { code: "NOT_FOUND" });
  }
  tadamOrderInfoCache.set(key, { at: Date.now(), data: info });
  pruneCache(tadamOrderInfoCache, TADAM_CACHE_TTL_MS, 300);
  return info;
}

async function tadamFindCarByVin(vin) {
  const data = await requireTadam().listCars({ query: vin, skip: 0, take: 20 });
  const list = Array.isArray(data?.list) ? data.list : [];
  const key = vinKey(vin);
  const exact = list.find((car) =>
    [car?.vin, car?.vin2].some((value) => value && vinKey(value) === key)
  );
  if (exact) return exact;
  return (
    list.find((car) =>
      [car?.vin, car?.vin2].some((value) => value && vinKey(value).includes(key))
    ) || null
  );
}

async function tadamOpenVehicleByVin(rawVin, { create = true } = {}) {
  const vin = normalizeVin(rawVin);
  if (vin.length < 5) {
    throw new TadamError("Укажите корректный VIN или Frame-номер", { code: "BAD_VIN" });
  }
  const key = vinKey(vin);
  const cached = cachedEntry(tadamVehicleCache, key);
  if (cached) return { ...cached, created: false };

  let car = await tadamFindCarByVin(vin);
  let created = false;
  let orderId = cleanText(car?.orderId, 80);
  if (!car) {
    if (!create) {
      throw new TadamError(`Автомобиль с VIN ${vin} не найден в каталоге`, { code: "NOT_FOUND" });
    }
    const order = await requireTadam().createCarOrder(vin);
    orderId = cleanText(order?.id || order?.orderId, 80);
    if (!orderId) {
      throw new TadamError("Сервис каталога не вернул заказ для VIN", { code: "TADAM_ERROR" });
    }
    created = true;
  }

  const info = await tadamGetCarInfo(orderId);
  let modifications = [];
  try {
    modifications = await requireTadam().getCarModifications(orderId);
  } catch (err) {
    if (err?.code === "AUTH" || err?.code === "CONFIG" || err?.code === "LIMIT") throw err;
  }
  const vehicle = buildVehicle({ orderId, vin, info, car, modifications, created });
  tadamVehicleCache.set(key, { at: Date.now(), data: vehicle });
  if (vehicle.order_id) {
    tadamOrderInfoCache.set(vehicle.order_id, { at: Date.now(), data: info });
  }
  pruneCache(tadamVehicleCache, TADAM_CACHE_TTL_MS, 300);
  return vehicle;
}

async function tadamResolveVehicleRef({ vin, orderId }) {
  const cleanVin = normalizeVin(vin);
  const cleanOrderId = cleanText(orderId, 80);
  if (cleanVin) return tadamOpenVehicleByVin(cleanVin);
  if (cleanOrderId) {
    for (const [, entry] of tadamVehicleCache) {
      if (
        Date.now() - entry.at <= TADAM_CACHE_TTL_MS &&
        entry.data?.order_id === cleanOrderId
      ) {
        return { ...entry.data, created: false };
      }
    }
    const info = await tadamGetCarInfo(cleanOrderId);
    const vehicle = buildVehicle({ orderId: cleanOrderId, info });
    if (vehicle.vin) {
      tadamVehicleCache.set(vinKey(vehicle.vin), { at: Date.now(), data: vehicle });
      pruneCache(tadamVehicleCache, TADAM_CACHE_TTL_MS, 300);
    }
    return vehicle;
  }
  throw new TadamError("Укажите VIN (Frame) или order_id автомобиля", { code: "BAD_ARGS" });
}

async function tadamSearchCatalogArticles(query) {
  const data = await requireTadam().searchArticles(query);
  const raw = Array.isArray(data) ? data : [];
  const seen = new Set();
  const articles = [];
  for (const item of raw) {
    const brand = cleanText(item?.vendor, 80);
    const article = cleanText(item?.article, 80);
    if (!brand || !article) continue;
    const key = normalizeKey(brand, article);
    if (seen.has(key)) continue;
    seen.add(key);
    articles.push({
      brand,
      article,
      name: cleanText(item?.name, 200),
      is_original: Boolean(item?.isOriginal),
      usage_weight: numberOr(item?.usageWeight, 0),
    });
  }
  return { query, total: articles.length, articles };
}

async function tadamGetCatalogTree(carId) {
  const key = cleanText(carId, 80);
  const cached = cachedEntry(tadamTreeCache, key);
  if (cached) return cached;
  const tree = await requireTadam().getCatalogTree(key);
  if (!tree || typeof tree !== "object") {
    throw new TadamError("Каталог автомобиля не найден", { code: "NOT_FOUND" });
  }
  tadamTreeCache.set(key, { at: Date.now(), data: tree });
  pruneCache(tadamTreeCache, TADAM_CACHE_TTL_MS, 100);
  return tree;
}

function flattenQuickTree(nodes, path, out) {
  for (const node of Array.isArray(nodes) ? nodes : []) {
    const name = cleanText(node?.name, 200);
    if (!name) continue;
    const nextPath = path ? `${path} > ${name}` : name;
    out.push({
      id: cleanText(node?.id, 80),
      name,
      synonyms: cleanText(node?.synonyms, 200),
      type: cleanText(node?.type, 60),
      path: nextPath,
    });
    flattenQuickTree(node?.nodes, nextPath, out);
  }
  return out;
}

async function tadamGetVehicleCatalog({ vin, orderId, query = "", limit = 50 }) {
  const vehicle = await tadamResolveVehicleRef({ vin, orderId });
  if (!vehicle.car_id) {
    throw new TadamError("Для автомобиля не загружен каталог", { code: "NO_CATALOG" });
  }
  const tree = await tadamGetCatalogTree(vehicle.car_id);
  const q = normText(query);
  const schemaGroups = Array.isArray(tree.schemasTree) ? tree.schemasTree : [];

  if (q) {
    const flat = flattenQuickTree(tree.quickTree, "", []);
    const nodeMatches = flat
      .filter((node) => normText(`${node.name} ${node.synonyms}`).includes(q))
      .map((node) => ({
        group_id: node.type === "parts-on-schema" ? node.id : undefined,
        id: node.id,
        name: node.name,
        path: node.path,
        type: node.type,
      }));
    const schemaMatches = [];
    for (const group of schemaGroups) {
      for (const schema of Array.isArray(group?.schemas) ? group.schemas : []) {
        const name = cleanText(schema?.name, 200);
        if (!name || !normText(name).includes(q)) continue;
        schemaMatches.push({
          schema_id: cleanText(schema?.id, 80),
          name,
          group: cleanText(group?.name, 200),
          image_url: schema?.imageUrl || null,
        });
      }
    }
    const categories = nodeMatches.slice(0, limit);
    const schemas = schemaMatches.slice(0, limit);
    return {
      vehicle: vehicleSummary(vehicle),
      order_id: vehicle.order_id,
      query: cleanText(query, 120),
      categories_total: nodeMatches.length,
      categories_returned: categories.length,
      schemas_total: schemaMatches.length,
      schemas_returned: schemas.length,
      truncated: nodeMatches.length > categories.length || schemaMatches.length > schemas.length,
      categories,
      schemas,
    };
  }

  const categories = (Array.isArray(tree.quickTree) ? tree.quickTree : []).map((category) => ({
    id: cleanText(category?.id, 80),
    name: cleanText(category?.name, 200),
    children: (Array.isArray(category?.nodes) ? category.nodes : []).map((node) => ({
      id: cleanText(node?.id, 80),
      name: cleanText(node?.name, 200),
      type: cleanText(node?.type, 60),
      has_children: Array.isArray(node?.nodes) && node.nodes.length > 0,
    })),
  }));
  const schema_groups = schemaGroups.map((group) => ({
    id: cleanText(group?.id, 80),
    name: cleanText(group?.name, 200),
    schema_count: Array.isArray(group?.schemas) ? group.schemas.length : 0,
  }));
  return {
    vehicle: vehicleSummary(vehicle),
    order_id: vehicle.order_id,
    categories,
    schema_groups,
    hint:
      "Передайте query, чтобы найти узлы и схемы по названию, либо используйте search_vehicle_catalog для поиска детали по названию/позиции.",
  };
}

function normalizeArticleRef(article) {
  return {
    brand: cleanText(article?.vendor, 80),
    article: cleanText(article?.value, 80),
    name: cleanText(article?.text, 200),
    formatted: cleanText(article?.formattedValue, 80),
  };
}

function mapSchemaPosition(position) {
  return {
    position: cleanText(position?.position, 40),
    name: cleanText(position?.name, 200),
    is_found: Boolean(position?.isFound),
    coordinates:
      position?.coordinates && typeof position.coordinates === "object"
        ? {
            x: optionalNumber(position.coordinates.x),
            y: optionalNumber(position.coordinates.y),
            width: optionalNumber(position.coordinates.width),
            height: optionalNumber(position.coordinates.height),
            unit: cleanText(position.coordinates.unit, 10),
          }
        : null,
    parts: (Array.isArray(position?.parts) ? position.parts : []).slice(0, 6).map((part) => ({
      name: cleanText(part?.name, 200),
      description: cleanText(part?.description, 160),
      attributes: (Array.isArray(part?.attributes) ? part.attributes : [])
        .slice(0, 5)
        .map((attr) => ({ key: cleanText(attr?.key, 40), value: cleanText(attr?.value, 120) }))
        .filter((attr) => attr.key && attr.value),
      articles: (Array.isArray(part?.articles) ? part.articles : [])
        .slice(0, 6)
        .map(normalizeArticleRef)
        .filter((article) => article.article || article.brand),
    })),
  };
}

function normalizeCatalogSchema(schema, { position = "", limit = 120 } = {}) {
  const allPositions = Array.isArray(schema?.positions) ? schema.positions : [];
  const posQuery = normText(position);
  const filtered = posQuery
    ? allPositions.filter((item) => {
        const pos = normText(item?.position);
        const name = normText(item?.name);
        const partNames = (Array.isArray(item?.parts) ? item.parts : [])
          .map((part) => normText(part?.name))
          .join(" ");
        const articles = (Array.isArray(item?.parts) ? item.parts : [])
          .flatMap((part) => (Array.isArray(part?.articles) ? part.articles : []))
          .map((a) => normText(a?.value))
          .join(" ");
        return (
          pos === posQuery ||
          pos.includes(posQuery) ||
          name.includes(posQuery) ||
          partNames.includes(posQuery) ||
          articles.includes(posQuery)
        );
      })
    : allPositions;
  const positions = filtered.slice(0, limit).map(mapSchemaPosition);
  return {
    schema_id: cleanText(schema?.schemaId || schema?.id, 80),
    name: cleanText(schema?.name, 200),
    image_url: schema?.image || schema?.imageUrl || null,
    positions_total: allPositions.length,
    positions_matched: filtered.length,
    positions_returned: positions.length,
    positions,
  };
}

async function tadamSearchVehicleCatalog({ vin, orderId, query, limit = 10 }) {
  const vehicle = await tadamResolveVehicleRef({ vin, orderId });
  const data = await requireTadam().searchCatalogWithSchema({
    orderId: vehicle.order_id,
    query,
    searchId: randomUUID(),
    sessionId: randomUUID(),
  });
  const items = Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : [];
  const seen = new Set();
  const results = [];

  const pushResult = (result) => {
    const key = [
      result.schema_id || "",
      result.position || "",
      result.articles?.[0]?.article || "",
      result.name || "",
    ].join("|");
    if (seen.has(key)) return;
    seen.add(key);
    results.push(result);
  };

  for (const item of items) {
    const schema = item?.schema && typeof item.schema === "object" ? item.schema : {};
    const schemaId = cleanText(schema.schemaId || item?.schemaId, 80);
    const schemaName = cleanText(schema.name || item?.schemaName, 200);
    const positions = Array.isArray(schema.positions) ? schema.positions : [];
    const foundPositions = positions.filter((pos) => pos?.isFound);
    if (foundPositions.length) {
      for (const position of foundPositions) {
        for (const part of Array.isArray(position?.parts) ? position.parts : []) {
          const articles = (Array.isArray(part?.articles) ? part.articles : [])
            .map((a) => ({
              brand: cleanText(a?.vendor, 80),
              article: cleanText(a?.value, 80),
              name: cleanText(a?.text, 200),
            }))
            .filter((a) => a.brand || a.article);
          if (!articles.length) continue;
          pushResult({
            name: cleanText(part?.name || position?.name || item?.name, 200),
            position: cleanText(position?.position, 40),
            articles: articles.slice(0, 4),
            schema_id: schemaId || null,
            schema_name: schemaName,
            group_id: cleanText(item?.groupId, 80) || null,
            rank: numberOr(item?.rank, 0),
            description: cleanText(part?.description, 160),
            attributes: (Array.isArray(part?.attributes) ? part.attributes : [])
              .slice(0, 4)
              .map((attr) => ({ key: cleanText(attr?.key, 40), value: cleanText(attr?.value, 120) }))
              .filter((attr) => attr.key && attr.value),
            image_url: schema.image || item?.image || null,
          });
        }
      }
      continue;
    }
    const fallbackArticles = Array.isArray(item?.articles)
      ? item.articles.map((value) => ({ brand: "", article: cleanText(value, 80), name: "" }))
      : item?.article
      ? [{ brand: "", article: cleanText(item.article, 80), name: cleanText(item?.topName, 200) }]
      : [];
    if (!fallbackArticles.length) continue;
    pushResult({
      name: cleanText(item?.name || item?.topName, 200),
      position: cleanText(item?.position, 40),
      articles: fallbackArticles.slice(0, 4),
      schema_id: schemaId || null,
      schema_name: schemaName,
      group_id: cleanText(item?.groupId, 80) || null,
      rank: numberOr(item?.rank, 0),
      description: "",
      attributes: [],
      image_url: schema.image || item?.image || null,
    });
  }

  const limited = results.slice(0, limit);
  return {
    vehicle: vehicleSummary(vehicle),
    order_id: vehicle.order_id,
    query,
    total_found: results.length,
    returned: limited.length,
    truncated: results.length > limited.length,
    results: limited,
  };
}

async function tadamGetCatalogSchema({ vin, orderId, schemaId, groupId, position = "", limit = 120 }) {
  const vehicle = await tadamResolveVehicleRef({ vin, orderId });
  let source = "catalog";
  let rawSchemas = [];
  if (groupId) {
    source = "group";
    const data = await requireTadam().getGroupQuick({
      orderId: vehicle.order_id,
      groupId,
    });
    rawSchemas = Array.isArray(data?.schemas) ? data.schemas : [];
  } else {
    const data = await requireTadam().getCatalogSchema({
      orderId: vehicle.order_id,
      schemaId,
    });
    rawSchemas = data && typeof data === "object" ? [data] : [];
  }
  const schemas = rawSchemas
    .slice(0, 10)
    .map((schema) => normalizeCatalogSchema(schema, { position, limit }));
  return {
    vehicle: vehicleSummary(vehicle),
    order_id: vehicle.order_id,
    source,
    schema_id: schemaId || null,
    group_id: groupId || null,
    position_filter: cleanText(position, 80) || null,
    schemas_total: rawSchemas.length,
    schemas,
  };
}

const tools = createTools({
  searchCandidates,
  getOffers,
  getManufacturers: getCarManufacturers,
  getModels: getCarModels,
  getVehicles: getCarVehicles,
  getProducts: getCarProducts,
  getArticles: getCarArticles,
  searchCatalogArticles: tadamSearchCatalogArticles,
  getVehicleByVin: (vin) => tadamOpenVehicleByVin(vin),
  getVehicleCatalog: tadamGetVehicleCatalog,
  searchVehicleCatalog: tadamSearchVehicleCatalog,
  getCatalogSchema: tadamGetCatalogSchema,
  publicOffer,
});

const mcp = createMcpServer({
  tools,
  token: config.mcp.token,
  serverInfo: { name: "auto-parts-mcp", version: "1.0.0" },
});

const assistant = config.assistant.enabled
  ? createAssistant({
      client: new GigaChatClient({
        ...config.assistant.gigachat,
        model: config.assistant.model,
        temperature: config.assistant.temperature,
        timeoutMs: config.assistant.timeoutMs,
        allowInsecureTls: config.assistant.allowInsecureTls,
      }),
      tools,
      temperature: config.assistant.temperature,
      maxToolRounds: config.assistant.maxToolRounds,
      maxHistoryMessages: config.assistant.maxHistoryMessages,
      timeoutMs: config.assistant.timeoutMs,
    })
  : null;

if (!assistant) {
  console.warn(`[assistant] ИИ-ассистент отключён: ${config.assistant.reason}`);
}

const assistantHits = new Map();

function clientIp(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return forwarded || req.socket?.remoteAddress || "unknown";
}

function assistantErrorInfo(err) {
  if (err.code === "RATE_LIMIT") {
    return {
      status: 429,
      message: "Лимит запросов к ИИ-сервису исчерпан. Подождите минуту и попробуйте снова",
    };
  }
  if (err.code === "AUTH" || err.code === "NETWORK" || err.code === "TIMEOUT") {
    return { status: 503, message: "ИИ-сервис временно недоступен" };
  }
  return { status: 502, message: "Не удалось получить ответ ИИ-сервиса" };
}

function assistantRateLimited(req) {
  const limit = config.assistant.rateLimitPerMinute;
  const now = Date.now();
  const key = clientIp(req);
  const hits = (assistantHits.get(key) || []).filter((t) => now - t < 60000);
  if (hits.length >= limit) {
    assistantHits.set(key, hits);
    return true;
  }
  hits.push(now);
  assistantHits.set(key, hits);
  if (assistantHits.size > 5000) {
    for (const [k, v] of assistantHits) {
      if (!v.length || now - v[v.length - 1] > 60000) assistantHits.delete(k);
    }
  }
  return false;
}

const productLimiter = createRateLimiter({ perMinute: 40 });
const cartLimiter = createRateLimiter({ perMinute: 60 });

function apiLimited(req, limiter) {
  if (!limiter) return false;
  return limiter.hit(clientIp(req)) ? false : true;
}

async function handleAPI(req, res, url) {
  const path = url.pathname;
  const method = req.method;
  const isGet = method === "GET" || method === "HEAD";
  const isPost = method === "POST";

  if (path === "/api/product" && isGet && apiLimited(req, productLimiter)) {
    return sendError(res, 429, "Слишком много запросов к поиску — подождите минуту");
  }
  if (path.startsWith("/api/cart") && apiLimited(req, cartLimiter)) {
    return sendError(res, 429, "Слишком много запросов к корзине — подождите минуту");
  }

  if (path === "/api/health" && isGet) {
    return sendJSON(res, 200, { ok: true, time: new Date().toISOString() });
  }

  if (path === "/api/info" && method === "GET") {
    return sendJSON(res, 200, {
      store: { name: config.shop.name || "Автозапчасти" },
      assistant: { enabled: Boolean(assistant) },
    });
  }

  if (!["GET", "HEAD", "OPTIONS"].includes(method) && !sameOrigin(req)) {
    return sendError(res, 403, "Запрос с другого источника отклонён");
  }

  try {
    if (path === "/api/auth/me" && isGet) {
      const current = getSession(req);
      return sendJSON(res, 200, { user: current ? publicUser(current.user) : null });
    }

    if (path === "/api/auth/register" && method === "POST") {
      const body = await readJson(req, 8 * 1024);
      const login = String(body.login ?? "").trim();
      const password = String(body.password ?? "");
      if (!/^\S{3,64}$/u.test(login)) {
        return sendError(res, 400, "Логин должен содержать от 3 до 64 символов без пробелов");
      }
      if (password.length < 4) {
        return sendError(res, 400, "Пароль должен быть не короче 4 символов");
      }
      if (password.length > 128) {
        return sendError(res, 400, "Пароль слишком длинный");
      }
      const loginLower = login.toLowerCase();
      if (Object.hasOwn(db.users, loginLower)) {
        return sendError(res, 409, "Пользователь с таким логином уже зарегистрирован");
      }
      const salt = randomBytes(16).toString("hex");
      const user = {
        id: randomBytes(8).toString("hex"),
        login,
        loginLower,
        salt,
        passwordHash: hashPassword(password, salt),
        createdAt: new Date().toISOString(),
      };
      db.users[loginLower] = user;
      store.touch();
      const token = createSession(user);
      setAuthCookie(req, res, token, Math.floor(SESSION_TTL_MS / 1000));
      migrateGuestVehicle(req, res, user);
      return sendJSON(res, 201, { user: publicUser(user) });
    }

    if (path === "/api/auth/login" && method === "POST") {
      const body = await readJson(req, 8 * 1024);
      const login = String(body.login ?? "").trim();
      const password = String(body.password ?? "");
      if (!login || !password) {
        return sendError(res, 400, "Укажите логин и пароль");
      }
      const user = Object.hasOwn(db.users, login.toLowerCase()) ? db.users[login.toLowerCase()] : null;
      if (!user || !verifyPassword(password, user.salt, user.passwordHash)) {
        return sendError(res, 401, "Неверный логин или пароль");
      }
      const token = createSession(user);
      setAuthCookie(req, res, token, Math.floor(SESSION_TTL_MS / 1000));
      migrateGuestVehicle(req, res, user);
      return sendJSON(res, 200, { user: publicUser(user) });
    }

    if (path === "/api/auth/logout" && method === "POST") {
      const token = parseAuthToken(req);
      if (token) {
        const key = sessionKey(token);
        if (db.sessions[key]) {
          delete db.sessions[key];
          store.touch();
        }
      }
      setAuthCookie(req, res, "", 0);
      clearVehicleCookie(req, res);
      return sendJSON(res, 200, { ok: true });
    }

    if (path === "/api/settings/vehicle" && isGet) {
      const current = getSession(req);
      const source = current ? "account" : "cookie";
      const vin = current ? userVehicleId(current.user) : guestVehicleId(req);
      return sendJSON(res, 200, await vehiclePayload(vin, source));
    }

    if (path === "/api/settings/vehicle" && method === "PUT") {
      const body = await readJson(req, 4 * 1024);
      const check = validateVehicleId(body.vin);
      if (!check.ok) return sendError(res, 400, check.error, "BAD_VIN");
      const current = getSession(req);
      if (current) {
        saveUserVehicle(current.user, check.value);
        clearVehicleCookie(req, res);
      } else {
        setVehicleCookie(req, res, check.value, VEHICLE_COOKIE_TTL_SEC);
      }
      return sendJSON(
        res,
        200,
        await vehiclePayload(check.value, current ? "account" : "cookie")
      );
    }

    if (path === "/api/settings/vehicle" && method === "DELETE") {
      const current = getSession(req);
      if (current) removeUserVehicle(current.user);
      clearVehicleCookie(req, res);
      return sendJSON(res, 200, {
        vin: null,
        kind: null,
        checksumValid: true,
        vehicle: null,
        warning: "",
        source: current ? "account" : "cookie",
      });
    }

    if (path === "/api/assistant/stream" && method === "POST") {
      if (!assistant) return sendError(res, 503, "ИИ-ассистент не настроен");
      if (assistantRateLimited(req)) {
        return sendError(res, 429, "Слишком много запросов — подождите минуту");
      }
      const body = await readJson(req, 64 * 1024);
      const history = sanitizeMessages(body.messages, {
        maxMessages: config.assistant.maxHistoryMessages,
        maxChars: 2000,
      });
      if (!history.length || history[history.length - 1].role !== "user") {
        return sendError(res, 400, "Введите вопрос");
      }

      const startedAt = Date.now();
      const controller = new AbortController();
      const onClose = () => controller.abort();
      req.on("close", onClose);
      res.on("close", onClose);
      const vehicleContext = storedVehicleVin(req);

      let headersSent = false;
      let heartbeat = null;
      const startSSE = () => {
        if (headersSent) return;
        headersSent = true;
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.flushHeaders?.();
        res.socket?.setNoDelay?.(true);
        heartbeat = setInterval(() => {
          if (res.writableEnded || res.destroyed) return;
          try {
            res.write(": ping\n\n");
          } catch {}
        }, 15000);
        heartbeat.unref?.();
      };
      const sendEvent = (event, data) => {
        if (res.writableEnded || res.destroyed) return false;
        startSSE();
        try {
          const payload = typeof data === "string" ? data : JSON.stringify(data);
          res.write(`event: ${event}\ndata: ${payload}\n\n`);
          return true;
        } catch {
          return false;
        }
      };
      const endSSE = () => {
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = null;
        }
        if (!res.writableEnded && !res.destroyed) res.end();
      };

      const toolSteps = [];
      let offersCount = 0;
      let finished = false;
      let aborted = false;

      try {
        for await (const item of assistant.chatStream(history, {
          signal: controller.signal,
          vehicleContext,
        })) {
          if (controller.signal.aborted) {
            aborted = true;
            break;
          }
          const event = item?.event;
          const data = item?.data || {};
          if (event === "tool") {
            if (data.phase === "start") {
              toolSteps.push({ name: data.name, ok: true });
            } else if (data.phase === "end") {
              for (let i = toolSteps.length - 1; i >= 0; i -= 1) {
                if (toolSteps[i].name === data.name) {
                  toolSteps[i].ok = data.ok !== false;
                  break;
                }
              }
            }
          }
          let payload = data;
          if (event === "offers") {
            payload = { offers: (Array.isArray(data.offers) ? data.offers : []).map(publicOffer) };
            offersCount = payload.offers.length;
          } else if (event === "done") {
            payload = {
              reply: data.reply || "",
              offers: (Array.isArray(data.offers) ? data.offers : []).map(publicOffer),
            };
            offersCount = payload.offers.length;
            finished = true;
          }
          sendEvent(event, payload);
        }

        const toolNames =
          toolSteps.map((s) => (s.ok ? s.name : `${s.name}:error`)).join(",") || "-";
        if (aborted || controller.signal.aborted) {
          console.log(
            `[assistant] stream cancelled msg=${history.length} tools=${toolNames} offers=${offersCount} took=${Date.now() - startedAt}ms`
          );
        } else if (!finished) {
          sendEvent("error", { message: "Не удалось получить ответ ИИ-сервиса" });
          console.error(
            `[assistant] stream ended without done msg=${history.length} tools=${toolNames} offers=${offersCount} took=${Date.now() - startedAt}ms`
          );
        } else {
          console.log(
            `[assistant] stream msg=${history.length} tools=${toolNames} offers=${offersCount} took=${Date.now() - startedAt}ms`
          );
        }
      } catch (err) {
        if (controller.signal.aborted || err?.code === "ABORTED") {
          console.log(
            `[assistant] stream cancelled msg=${history.length} tools=${toolSteps
              .map((s) => (s.ok ? s.name : `${s.name}:error`))
              .join(",") || "-"} took=${Date.now() - startedAt}ms`
          );
        } else if (err instanceof GigaChatError) {
          console.error(
            `[assistant] GigaChat error (${err.code}${err.status ? ` ${err.status}` : ""}): ${err.message}`
          );
          const info = assistantErrorInfo(err);
          if (!headersSent && !res.headersSent) sendError(res, info.status, info.message);
          else sendEvent("error", { message: info.message });
        } else {
          console.error("[assistant] stream error", err);
          if (!headersSent && !res.headersSent) sendError(res, 500, "Внутренняя ошибка");
          else sendEvent("error", { message: "Внутренняя ошибка" });
        }
      } finally {
        req.off("close", onClose);
        res.off("close", onClose);
        endSSE();
      }
      return;
    }

    if (path === "/api/product" && isGet) {
      const brand = cleanText(url.searchParams.get("brand") || "", 80);
      const article = cleanText(url.searchParams.get("article") || "", 80);
      const name = cleanText(url.searchParams.get("name") || "", 400);
      if (!brand || !article) {
        return sendError(res, 400, "Не указан артикул или бренд");
      }
      const result = await getOffers(brand, article, name);
      return sendJSON(res, 200, {
        part: result.part,
        offers: result.offers.map(publicOffer),
        total: result.total,
      });
    }

    if (path === "/api/product/image" && isGet) {
      const src = normalizeImagePath(url.searchParams.get("src") || "");
      if (!src) return sendError(res, 400, "Некорректный адрес изображения");
      const image = await shopGetBinary(src);
      res.writeHead(200, {
        "content-type": image.contentType,
        "content-length": image.data.length,
        "cache-control": "public, max-age=3600",
        "x-content-type-options": "nosniff",
      });
      return res.end(image.data);
    }

    if (path === "/api/cart" && isGet) {
      const cart = findCart(req);
      return sendJSON(res, 200, publicCart(cart));
    }

    if (path === "/api/cart/add" && isPost) {
      const body = await readJson(req);
      const offerId = cleanText(body.offerId, 64);
      const brand = cleanText(body.brand, 80);
      const article = cleanText(body.article, 80);
      const nameHint = cleanText(body.name, 400);
      const quantity = Math.floor(numberOr(body.quantity, 1));
      if (!offerId || !brand || !article) {
        return sendError(res, 400, "Не указан товар");
      }
      if (quantity < 1 || quantity > 99) {
        return sendError(res, 400, "Некорректное количество");
      }

      let offer = findCachedOffer(offerId);
      if (!offer || normalizeKey(offer.brand, offer.article) !== normalizeKey(brand, article)) {
        const result = await getOffers(brand, article, nameHint);
        offer = result.offers.find((o) => o.id === offerId) || null;
      }
      if (!offer) return sendError(res, 404, "Товар недоступен", "NOT_FOUND");

      const cart = ensureCart(req, res);
      const existing = cart.items[offer.id];
      const maxQty = Math.min(99, Math.max(1, offer.quantity || 99));
      const nextQty = Math.min(maxQty, (existing?.quantity || 0) + quantity);
      cart.items[offer.id] = {
        offerId: offer.id,
        brand: offer.brand,
        article: offer.article,
        name: offer.name,
        price: offer.price,
        own: offer.own,
        inStock: offer.inStock,
        deliveryDays: offer.deliveryDays,
        deliveryHoursMin: offer.deliveryHoursMin,
        deliveryHoursMax: offer.deliveryHoursMax,
        availableQty: offer.quantity,
        quantity: nextQty,
      };
      touchCart(cart);
      return sendJSON(res, 200, publicCart(cart));
    }

    if (path === "/api/cart/update" && method === "POST") {
      const body = await readJson(req);
      const itemId = cleanText(body.itemId, 64);
      const quantity = Math.floor(numberOr(body.quantity, NaN));
      if (!itemId || !Number.isFinite(quantity)) {
        return sendError(res, 400, "Некорректные данные");
      }
      const cart = ensureCart(req, res);
      const item = cart.items[itemId];
      if (!item) return sendError(res, 404, "Товар не найден в корзине");
      if (quantity <= 0) {
        delete cart.items[itemId];
      } else {
        const maxQty = Math.min(99, Math.max(1, numberOr(item.availableQty, 99) || 99));
        item.quantity = Math.min(maxQty, quantity);
      }
      touchCart(cart);
      return sendJSON(res, 200, publicCart(cart));
    }

    if (path === "/api/cart/remove" && method === "POST") {
      const body = await readJson(req);
      const itemId = cleanText(body.itemId, 64);
      if (!itemId) return sendError(res, 400, "Не указан товар");
      const cart = ensureCart(req, res);
      if (cart.items[itemId]) {
        delete cart.items[itemId];
        touchCart(cart);
      }
      return sendJSON(res, 200, publicCart(cart));
    }

    if (path === "/api/cart/clear" && method === "POST") {
      const cart = ensureCart(req, res);
      if (Object.keys(cart.items || {}).length) {
        cart.items = {};
        touchCart(cart);
      }
      return sendJSON(res, 200, publicCart(cart));
    }
  } catch (err) {
    if (err instanceof ClientError) {
      return sendError(res, err.status, err.message);
    }
    if (err instanceof ShopError) {
      console.error("Каталог:", err.code, err.status || "", err.message);
      if (err.code === "AUTH") {
        return sendError(res, 502, "Каталог временно недоступен", "CATALOG");
      }
      if (err.code === "NETWORK") {
        return sendError(res, 503, "Каталог временно недоступен", "CATALOG");
      }
      return sendError(res, 502, "Не удалось получить данные каталога", "CATALOG");
    }
    throw err;
  }

  return sendError(res, 404, "Не найдено");
}

async function serveStatic(req, res, path) {
  let relative = path === "/" ? "/index.html" : path;
  relative = normalize(relative).replace(/^(\.\.[/\\])+/, "");
  const file = join(PUBLIC_DIR, relative);
  if (!file.startsWith(PUBLIC_DIR)) return sendError(res, 403, "Доступ запрещён");

  const ext = extname(file).toLowerCase();
  try {
    const content = await readFile(file);
    const type = MIME[ext] || "application/octet-stream";
    res.writeHead(200, {
      "content-type": type,
      "cache-control": "no-cache",
    });
    res.end(content);
    return;
  } catch {
    // Существующий файл с расширением (robots.txt, иконка и т.п.) — честный 404.
    if (ext && MIME[ext]) return sendError(res, 404, "Не найдено");
    try {
      const index = await readFile(join(PUBLIC_DIR, "index.html"));
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-cache",
      });
      res.end(index);
      return;
    } catch {
      sendError(res, 404, "Не найдено");
    }
  }
}

const server = http.createServer(async (req, res) => {
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("x-frame-options", "DENY");
  res.setHeader(
    "content-security-policy",
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
  );

  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (url.pathname === "/mcp" || url.pathname === "/api/mcp") {
    if (url.pathname === "/api/mcp" && !sameOrigin(req)) {
      sendError(res, 403, "Запрос с другого источника отклонён");
      return;
    }
    try {
      await mcp.handleHttp(req, res);
    } catch (err) {
      console.error("[mcp]", err);
      if (!res.headersSent) sendError(res, 500, "Внутренняя ошибка");
    }
    return;
  }

  if (url.pathname.startsWith("/api/")) {
    try {
      await handleAPI(req, res, url);
    } catch (err) {
      console.error(err);
      if (!res.headersSent) sendError(res, 500, "Внутренняя ошибка");
    }
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    return sendError(res, 405, "Метод не поддерживается");
  }

  await serveStatic(req, res, url.pathname);
});

server.listen(PORT, HOST, () => {
  console.log(`auto-parts-store: http://${HOST}:${PORT}`);
  console.log(`MCP: http://${HOST}:${PORT}/mcp`);
  console.log(
    assistant
      ? `ИИ-ассистент: включён (${config.assistant.model})`
      : `ИИ-ассистент: отключён — ${config.assistant.reason}`
  );
});

function shutdown() {
  store.save();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
