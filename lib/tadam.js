import { catalogSlot } from "./limit.js";
import { cleanText } from "./util.js";

const DEFAULT_BASE_URL = "https://back.tadam.ai";
const DEFAULT_TIMEOUT_MS = 60000;

export class TadamError extends Error {
  constructor(message, { status = 0, code = "TADAM_ERROR" } = {}) {
    super(message);
    this.name = "TadamError";
    this.status = status;
    this.code = code;
  }
}

function errorMessage(data, status) {
  const raw = data && typeof data === "object" ? data.body : data;
  const text =
    typeof raw === "string"
      ? raw
      : raw && typeof raw === "object"
      ? JSON.stringify(raw)
      : typeof data === "string"
      ? data
      : "";
  return cleanText(text || `Ошибка сервиса каталога (${status})`, 300);
}

function classifyError(status, message) {
  const lower = String(message || "").toLowerCase();
  if (
    status === 401 ||
    status === 403 ||
    lower.includes("worker is not found") ||
    lower.includes("unauthorized") ||
    lower.includes("token")
  ) {
    return {
      code: "AUTH",
      message: "Сервис каталога отклонил авторизацию (проверьте TADAM_TOKEN и TADAM_WORKER_ID)",
    };
  }
  if (lower.includes("requests limit reached") || lower.includes("not activated")) {
    return {
      code: "LIMIT",
      message: "Исчерпан лимит запросов к сервису каталога",
    };
  }
  return { code: "TADAM_ERROR", message };
}

/**
 * HTTP-клиент сервиса подбора по каталогам (Ta-Dam).
 * Токен и workerId хранятся только на сервере.
 */
export class TadamClient {
  constructor({ baseUrl = DEFAULT_BASE_URL, token, workerId, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    this.baseUrl = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.token = String(token || "").trim();
    this.workerId = String(workerId || "").trim();
    this.timeoutMs = Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
    if (!/^https?:\/\//i.test(this.baseUrl)) {
      throw new TadamError("Некорректный адрес сервиса каталога", { code: "CONFIG" });
    }
  }

  get configured() {
    return Boolean(this.token && this.workerId);
  }

  async request(path, { method = "GET", query, body, timeoutMs = this.timeoutMs } = {}) {
    if (!this.configured) {
      throw new TadamError(
        "Сервис каталога не настроен: задайте TADAM_TOKEN и TADAM_WORKER_ID",
        { code: "CONFIG" }
      );
    }

    return catalogSlot.run(async () => {
    const url = new URL(this.baseUrl + path);
    if (query && typeof query === "object") {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null || value === "") continue;
        url.searchParams.set(key, String(value));
      }
    }

    const headers = {
      accept: "application/json",
      authorization: `Bearer ${this.token}`,
      "worker-id": this.workerId,
    };
    if (body !== undefined) headers["content-type"] = "application/json";

    let res;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || this.timeoutMs)),
      });
    } catch (err) {
      const cause = err?.cause?.code || err?.name || "NETWORK";
      throw new TadamError(`Сервис каталога недоступен (${cause})`, { code: "NETWORK" });
    }

    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }

    const apiStatus = data && typeof data === "object" ? data.status : null;
    if (res.status === 401 || res.status === 403) {
      const info = classifyError(res.status, errorMessage(data, res.status));
      throw new TadamError(info.message, { status: res.status, code: info.code });
    }
    if (!res.ok || apiStatus === "error") {
      const message = errorMessage(data, res.status);
      const info = classifyError(res.status, message);
      throw new TadamError(info.message, { status: res.status, code: info.code });
    }
    if (data && typeof data === "object" && apiStatus === "ok") return data.body;
    return data;
    });
  }

  searchArticles(query) {
    return this.request("/articles/list/search", { query: { query } });
  }

  listCars({ query = "", skip = 0, take = 10 } = {}) {
    return this.request("/car/list/v2", {
      method: "POST",
      body: {
        workerId: this.workerId,
        filters: { byOwner: "all", onlyWithCart: false },
        query,
        skip,
        take,
      },
    });
  }

  createCarOrder(vin) {
    return this.request("/order/create", {
      method: "POST",
      body: { vins: [vin] },
    });
  }

  getCarInfo(orderId) {
    return this.request("/car/info", {
      query: { orderId, workerId: this.workerId },
    });
  }

  getCarModifications(orderId) {
    return this.request("/car/catalog/modification/list", {
      query: { orderId, workerId: this.workerId },
    });
  }

  getCatalogTree(carOfClientId) {
    return this.request("/parts/catalog/tree", {
      query: { carOfClientId },
      timeoutMs: 60000,
    });
  }

  searchCatalogWithSchema({ orderId, query, searchId, sessionId }) {
    return this.request("/parts/catalog/search/with-schema", {
      query: { orderId, query, searchId, sessionId },
      timeoutMs: 60000,
    });
  }

  getCatalogSchema({ orderId, schemaId, groupId }) {
    return this.request("/schemas/catalog/get", {
      query: { orderId, schemaId, groupId },
    });
  }

  getGroupQuick({ orderId, groupId }) {
    return this.request("/parts/catalog/group/quick", {
      query: { orderId, groupId },
    });
  }
}
