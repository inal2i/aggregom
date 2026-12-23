import { ShopError } from "./shop.js";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/**
 * Загружает бинарное изображение из каталога, используя уже
 * авторизованный ShopClient. Куки каталога остаются только на сервере.
 */
export async function fetchShopImage(
  client,
  baseUrl,
  path,
  { timeout = 30000, maxBytes = 8 * 1024 * 1024 } = {}
) {
  const base = String(baseUrl || "").replace(/\/+$/, "");
  if (!base) throw new ShopError("Не задан адрес каталога", { code: "CONFIG" });

  const headers = {
    "user-agent": UA,
    accept: "image/*,*/*;q=0.8",
    "accept-language": "ru-RU,ru;q=0.9",
  };
  if (client?.cookie) headers.cookie = client.cookie;

  let res;
  try {
    res = await fetch(base + path, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(timeout),
    });
  } catch (err) {
    const cause = err?.cause?.code || err?.name || "NETWORK";
    throw new ShopError(`Каталог недоступен (${cause})`, { code: "NETWORK" });
  }

  const setCookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : res.headers.get("set-cookie")
      ? [res.headers.get("set-cookie")]
      : [];
  client?.absorbCookies?.(setCookies);

  if (res.status === 401) {
    if (client) client.authenticated = false;
    throw new ShopError("Сессия каталога истекла", { status: 401, code: "AUTH" });
  }
  if (res.status !== 200) {
    throw new ShopError(`Изображение недоступно (${res.status})`, { status: res.status });
  }
  const contentType = String(res.headers.get("content-type") || "").toLowerCase();
  if (!/^image\/[a-z0-9.+-]+/.test(contentType)) {
    throw new ShopError("Каталог вернул не изображение", { status: res.status, code: "FORMAT" });
  }
  const contentLength = Number(res.headers.get("content-length") || 0);
  if (contentLength > maxBytes) {
    throw new ShopError("Изображение слишком большое", { code: "FORMAT" });
  }
  const data = Buffer.from(await res.arrayBuffer());
  if (!data.length || data.length > maxBytes) {
    throw new ShopError("Некорректный размер изображения", { code: "FORMAT" });
  }
  return { data, contentType: contentType.split(";")[0] };
}
