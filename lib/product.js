const IMAGE_PATH_PREFIX = "/api/tecdoc/images/";
const IMAGE_BASE = "http://catalog.local";

function cleanText(value, max = 400) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/**
 * Принимает только относительные пути к изображениям каталога TecDoc.
 * Полные URL и любые другие адреса отбрасываются, чтобы сервер не мог
 * использоваться как открытый прокси.
 */
export function normalizeImagePath(value) {
  const raw = String(value ?? "").trim();
  if (!raw || raw.length > 600) return null;
  let url;
  try {
    url = new URL(raw, IMAGE_BASE);
  } catch {
    return null;
  }
  if (url.origin !== IMAGE_BASE) return null;
  if (!url.pathname.startsWith(IMAGE_PATH_PREFIX)) return null;
  if (url.pathname.includes("..") || url.pathname.length <= IMAGE_PATH_PREFIX.length) return null;
  return `${url.pathname}${url.search}`;
}

export function productImageUrl(path) {
  const normalized = normalizeImagePath(path);
  if (!normalized) return null;
  // Относительный адрес, чтобы карточка работала и в подкаталоге (например, /projects/aggregom/).
  return `api/product/image?src=${encodeURIComponent(normalized)}`;
}

export function extractImagePaths(data) {
  const candidates = [];
  if (typeof data?.targetImageUrl === "string") candidates.push(data.targetImageUrl);
  if (typeof data?.imageUrl === "string") candidates.push(data.imageUrl);
  if (typeof data?.image === "string") candidates.push(data.image);
  if (Array.isArray(data?.images)) {
    for (const item of data.images) {
      if (typeof item === "string") candidates.push(item);
      else if (item && typeof item === "object") {
        if (typeof item.url === "string") candidates.push(item.url);
        if (typeof item.src === "string") candidates.push(item.src);
      }
    }
  }
  const result = [];
  const seen = new Set();
  for (const candidate of candidates.slice(0, 16)) {
    const path = normalizeImagePath(candidate);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    result.push(path);
  }
  return result;
}

function normalizeCharacteristicValue(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") return "";
  return cleanText(value, 300);
}

function characteristicPairs(raw) {
  const pairs = [];
  if (Array.isArray(raw)) {
    for (const item of raw.slice(0, 60)) {
      if (typeof item === "string" || typeof item === "number") {
        const value = normalizeCharacteristicValue(item);
        if (value) pairs.push({ name: "", value });
        continue;
      }
      if (!item || typeof item !== "object") continue;
      const name = cleanText(
        item.name ?? item.label ?? item.title ?? item.key ?? item.attribute ?? item.param,
        120
      );
      const value = normalizeCharacteristicValue(
        item.value ?? item.val ?? item.description ?? item.text
      );
      if (name && value) pairs.push({ name, value });
      else if (!name && value) pairs.push({ name: "", value });
    }
    return pairs;
  }
  if (raw && typeof raw === "object") {
    for (const [key, value] of Object.entries(raw).slice(0, 60)) {
      const name = cleanText(key, 120);
      const text = normalizeCharacteristicValue(value);
      if (name && text) pairs.push({ name, value: text });
    }
  }
  return pairs;
}

/**
 * Извлекает характеристики, только если каталог реально вернул их
 * в одном из известных полей. Ничего не придумывает.
 */
export function extractCharacteristics(data) {
  if (!data || typeof data !== "object") return [];
  const keys = ["characteristics", "attributes", "properties", "params", "specs"];
  for (const key of keys) {
    const raw = data[key];
    if (raw === null || raw === undefined) continue;
    const pairs = characteristicPairs(raw);
    if (pairs.length) return pairs.slice(0, 40);
  }
  return [];
}
