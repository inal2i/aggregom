import { catalogSlot } from "./limit.js";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export class ShopError extends Error {
  constructor(message, { status = 0, code = "ERROR" } = {}) {
    super(message);
    this.name = "ShopError";
    this.status = status;
    this.code = code;
  }
}

/**
 * Серверный HTTP-клиент каталога. Учётные данные и сессионная cookie
 * остаются только в памяти процесса и никогда не отдаются наружу.
 */
export class ShopClient {
  constructor(base) {
    this.base = String(base || "").replace(/\/+$/, "");
    if (!this.base) throw new ShopError("Не задан адрес каталога", { code: "CONFIG" });
    this.cookie = "";
    this.authenticated = false;
  }

  cookiePairs() {
    if (!this.cookie) return new Map();
    const map = new Map();
    for (const part of this.cookie.split("; ")) {
      const i = part.indexOf("=");
      if (i > 0) map.set(part.slice(0, i), part.slice(i + 1));
    }
    return map;
  }

  absorbCookies(list) {
    if (!list || !list.length) return;
    const jar = this.cookiePairs();
    for (const raw of list) {
      const first = String(raw).split(";")[0];
      const i = first.indexOf("=");
      if (i > 0) jar.set(first.slice(0, i).trim(), first.slice(i + 1).trim());
    }
    this.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  async request(path, { method = "GET", body, timeout = 30000 } = {}) {
    return catalogSlot.run(async () => {
      const headers = {
        "user-agent": UA,
        accept: "application/json, text/plain, */*",
        "accept-language": "ru-RU,ru;q=0.9",
      };
      if (body !== undefined) headers["content-type"] = "application/json";
      if (this.cookie) headers.cookie = this.cookie;

      let res;
      try {
        res = await fetch(this.base + path, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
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
      this.absorbCookies(setCookies);

      const text = await res.text();
      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = text;
        }
      }
      return { status: res.status, data, text };
    });
  }

  async login(login, password) {
    const res = await this.request("/api/auth/login", {
      method: "POST",
      body: { login, password, remember: true },
      timeout: 20000,
    });
    if (res.status === 401 || res.status === 403 || res.status === 400) {
      throw new ShopError("Каталог отклонил учётные данные", { status: res.status, code: "AUTH" });
    }
    if (res.status !== 200) {
      throw new ShopError(`Не удалось войти в каталог (${res.status})`, { status: res.status });
    }
    this.authenticated = true;
    return res.data;
  }

  async getJSON(path, { timeout = 30000 } = {}) {
    const res = await this.request(path, { timeout });
    if (res.status === 401) {
      this.authenticated = false;
      throw new ShopError("Сессия каталога истекла", { status: 401, code: "AUTH" });
    }
    if (res.status !== 200) {
      const message =
        typeof res.data?.error === "string"
          ? res.data.error
          : `Ошибка каталога (${res.status})`;
      throw new ShopError(message, { status: res.status });
    }
    return res.data;
  }
}
