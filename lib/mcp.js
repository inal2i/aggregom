import { timingSafeEqual } from "node:crypto";

const SUPPORTED_PROTOCOLS = ["2024-11-05", "2025-03-26", "2025-06-18"];
const LATEST_PROTOCOL = "2025-06-18";
const MAX_BODY_BYTES = 512 * 1024;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "Слишком большой запрос");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id, code, message) {
  return {
    jsonrpc: "2.0",
    id: id === undefined ? null : id,
    error: { code, message },
  };
}

function tokensEqual(a, b) {
  const left = Buffer.from(String(a || ""), "utf8");
  const right = Buffer.from(String(b || ""), "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function createMcpServer({ tools, token = "", serverInfo = {} }) {
  const info = {
    name: serverInfo.name || "parts-search-mcp",
    version: serverInfo.version || "1.0.0",
  };
  const requiredToken = String(token || "").trim();

  function authorized(req, url) {
    if (!requiredToken) {
      return { ok: false, status: 503, message: "MCP не настроен: задайте MCP_TOKEN (config.json mcp.token или переменная MCP_TOKEN)" };
    }
    const header = String(req.headers.authorization || "");
    const bearer = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
    const query = url.searchParams.get("token") || "";
    if (tokensEqual(bearer, requiredToken) || tokensEqual(query, requiredToken)) return { ok: true };
    return { ok: false, status: 401, message: "Неверный токен MCP" };
  }

  async function handleMessage(message, ctx) {
    if (!message || typeof message !== "object" || Array.isArray(message) || message.jsonrpc !== "2.0") {
      return jsonRpcError(message?.id, -32600, "Некорректный JSON-RPC запрос");
    }
    const hasId = Object.hasOwn(message, "id") && message.id !== null;
    const id = hasId ? message.id : null;
    const method = message.method;

    if (typeof method !== "string" || !method) {
      return hasId ? jsonRpcError(id, -32600, "Не указан метод") : null;
    }
    if (method.startsWith("notifications/")) return null;

    if (method === "initialize") {
      const requested = message.params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : LATEST_PROTOCOL;
      return jsonRpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: info,
        instructions:
          "Инструменты поиска и подбора автозапчастей: поиск по артикулу, бренду или названию, " +
          "поиск OEM-артикулов и аналогов в каталогах, поиск автомобиля по VIN/Frame и подбор деталей " +
          "по каталогу автомобиля, предложения с ценами и сроками доставки, подбор по марке, модели и модификации.",
      });
    }

    if (method === "ping") {
      return hasId ? jsonRpcResult(id, {}) : null;
    }

    if (method === "tools/list") {
      return jsonRpcResult(id, { tools: tools.definitions() });
    }

    if (method === "tools/call") {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      if (typeof name !== "string" || !name) {
        return jsonRpcError(id, -32602, "Не указано имя инструмента");
      }
      try {
        const value = await tools.call(name, args, ctx);
        return jsonRpcResult(id, {
          content: [{ type: "text", text: JSON.stringify(value) }],
          structuredContent: value,
          isError: false,
        });
      } catch (err) {
        if (err?.code === "UNKNOWN_TOOL") {
          return jsonRpcError(id, -32602, err.message || "Неизвестный инструмент");
        }
        if (err?.name === "ToolError" || err?.code === "TOOL_ERROR") {
          return jsonRpcResult(id, {
            content: [{ type: "text", text: String(err.message || "Ошибка инструмента") }],
            isError: true,
          });
        }
        console.error("[mcp] tool error:", err);
        return jsonRpcResult(id, {
          content: [{ type: "text", text: "Внутренняя ошибка инструмента" }],
          isError: true,
        });
      }
    }

    if (!hasId) return null;
    return jsonRpcError(id, -32601, `Метод не поддерживается: ${method}`);
  }

  async function handleHttp(req, res) {
    const url = new URL(req.url, "http://localhost");
    const auth = authorized(req, url);
    if (!auth.ok) {
      res.writeHead(auth.status, {
        "content-type": "application/json; charset=utf-8",
        "www-authenticate": 'Bearer realm="mcp"',
      });
      res.end(JSON.stringify({ error: auth.message }));
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, {
        "content-type": "application/json; charset=utf-8",
        allow: "POST",
      });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32000, message: "Используйте POST с JSON-RPC для этого MCP-сервера" },
        })
      );
      return;
    }

    let raw;
    try {
      raw = await readBody(req);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 400;
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(jsonRpcError(null, -32600, err.message || "Ошибка чтения запроса")));
      return;
    }

    let payload;
    try {
      payload = raw ? JSON.parse(raw) : null;
    } catch {
      res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(jsonRpcError(null, -32700, "Некорректный JSON")));
      return;
    }

    if (payload === null) {
      res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(jsonRpcError(null, -32600, "Пустой запрос")));
      return;
    }

    const ctx = {};
    let response;
    if (Array.isArray(payload)) {
      if (!payload.length) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(jsonRpcError(null, -32600, "Пустой пакет запросов")));
        return;
      }
      const results = [];
      for (const item of payload) {
        const result = await handleMessage(item, ctx);
        if (result) results.push(result);
      }
      response = results.length ? results : null;
    } else {
      response = await handleMessage(payload, ctx);
    }

    if (!response) {
      res.writeHead(202);
      res.end();
      return;
    }
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(response));
  }

  return { handleHttp, handleMessage };
}
