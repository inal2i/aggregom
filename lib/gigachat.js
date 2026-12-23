import http from "node:http";
import https from "node:https";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

const TLS_FALLBACK_CODES = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "CERT_HAS_EXPIRED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
]);

export class GigaChatError extends Error {
  constructor(message, { status = 0, code = "API" } = {}) {
    super(message);
    this.name = "GigaChatError";
    this.status = status;
    this.code = code;
  }
}

function rawRequest(target, { method = "GET", headers = {}, body, timeoutMs = 30000, rejectUnauthorized = true }) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(target);
    } catch {
      reject(new GigaChatError("Некорректный адрес сервиса ИИ", { code: "CONFIG" }));
      return;
    }

    if (url.protocol !== "https:" && url.protocol !== "http:") {
      reject(new GigaChatError("Неподдерживаемый протокол сервиса ИИ", { code: "CONFIG" }));
      return;
    }

    const mod = url.protocol === "http:" ? http : https;
    const payload = body === undefined || body === null ? null : Buffer.from(String(body), "utf8");
    const req = mod.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === "http:" ? 80 : 443),
        path: url.pathname + url.search,
        method,
        headers: {
          ...headers,
          ...(payload ? { "content-length": String(payload.length) } : {}),
        },
        rejectUnauthorized,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data = null;
          if (text) {
            try {
              data = JSON.parse(text);
            } catch {
              data = text;
            }
          }
          resolve({ status: res.statusCode || 0, data, text });
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(Object.assign(new Error("Таймаут запроса к сервису ИИ"), { code: "TIMEOUT" }));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * Потоковый HTTP-запрос: для статуса 200 отдаёт res в onResponse (без буферизации),
 * иначе собирает тело ошибки целиком. Таймаут — idle-таймаут между чанками.
 */
function rawStreamRequest(
  target,
  { method = "GET", headers = {}, body, timeoutMs = 60000, rejectUnauthorized = true, signal, onResponse }
) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(target);
    } catch {
      reject(new GigaChatError("Некорректный адрес сервиса ИИ", { code: "CONFIG" }));
      return;
    }

    if (url.protocol !== "https:" && url.protocol !== "http:") {
      reject(new GigaChatError("Неподдерживаемый протокол сервиса ИИ", { code: "CONFIG" }));
      return;
    }

    let settled = false;
    let req = null;

    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const finishResolve = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      const err = Object.assign(new Error("Запрос отменён"), { code: "ABORTED" });
      try {
        req?.destroy(err);
      } catch {}
      finishReject(err);
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    const mod = url.protocol === "http:" ? http : https;
    const payload = body === undefined || body === null ? null : Buffer.from(String(body), "utf8");

    try {
      req = mod.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || (url.protocol === "http:" ? 80 : 443),
          path: url.pathname + url.search,
          method,
          headers: {
            ...headers,
            ...(payload ? { "content-length": String(payload.length) } : {}),
          },
          rejectUnauthorized,
          timeout: timeoutMs,
        },
        (res) => {
          const status = res.statusCode || 0;
          if (status !== 200 || !onResponse) {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("error", finishReject);
            res.on("end", () => {
              const text = Buffer.concat(chunks).toString("utf8");
              let data = null;
              if (text) {
                try {
                  data = JSON.parse(text);
                } catch {
                  data = text;
                }
              }
              finishResolve({ status, data, text });
            });
            return;
          }

          res.on("error", finishReject);
          Promise.resolve()
            .then(() => onResponse(res, status))
            .then((result) => finishResolve({ status, ...(result || {}) }))
            .catch((err) => {
              try {
                res.destroy();
              } catch {}
              finishReject(err);
            });
        }
      );
    } catch (err) {
      finishReject(err);
      return;
    }

    req.on("timeout", () => {
      req.destroy(Object.assign(new Error("Таймаут запроса к сервису ИИ"), { code: "TIMEOUT" }));
    });
    req.on("error", finishReject);
    if (payload) req.write(payload);
    req.end();
  });
}

function createStreamAssembler(onEvent) {
  let buffer = "";
  let content = "";
  let reasoning = "";
  let finishReason = "";
  let functionsStateId = "";
  let fcName = "";
  let fcArgsString = "";
  let fcArgsObject = null;
  let hasFunctionCall = false;

  const processBlock = (block) => {
    const dataLines = [];
    for (const line of block.split("\n")) {
      if (!line.startsWith("data:")) continue;
      let value = line.slice(5);
      if (value.startsWith(" ")) value = value.slice(1);
      dataLines.push(value);
    }
    if (!dataLines.length) return;
    const raw = dataLines.join("\n").trim();
    if (!raw || raw === "[DONE]") return;

    let chunk;
    try {
      chunk = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof chunk?.functions_state_id === "string" && chunk.functions_state_id) {
      functionsStateId = chunk.functions_state_id;
    }
    const choice = chunk?.choices?.[0];
    if (!choice) return;
    if (typeof choice.functions_state_id === "string" && choice.functions_state_id) {
      functionsStateId = choice.functions_state_id;
    }
    if (typeof choice.finish_reason === "string" && choice.finish_reason) {
      finishReason = choice.finish_reason;
    }
    const delta = choice.delta || choice.message || {};
    if (typeof delta.functions_state_id === "string" && delta.functions_state_id) {
      functionsStateId = delta.functions_state_id;
    }

    const fc = delta.function_call;
    if (fc && typeof fc === "object") {
      hasFunctionCall = true;
      if (typeof fc.name === "string" && fc.name) fcName += fc.name;
      if (typeof fc.arguments === "string") {
        fcArgsString += fc.arguments;
      } else if (fc.arguments && typeof fc.arguments === "object") {
        fcArgsObject = fc.arguments;
      }
    }

    const reasoningPiece =
      typeof delta.reasoning_content === "string"
        ? delta.reasoning_content
        : typeof delta.reasoning === "string"
        ? delta.reasoning
        : "";
    if (reasoningPiece) {
      reasoning += reasoningPiece;
      try {
        onEvent?.({ type: "reasoning", text: reasoningPiece });
      } catch {}
    }

    const piece = typeof delta.content === "string" ? delta.content : "";
    if (piece) {
      content += piece;
      // Текст, пришедший в одном чанке с function_call, — промежуточный, не стримим его.
      if (!fc) {
        try {
          onEvent?.({ type: "content", text: piece });
        } catch {}
      }
    }
  };

  return {
    push(text) {
      buffer = (buffer + text).replace(/\r\n/g, "\n");
      let idx;
      while ((idx = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        processBlock(block);
      }
    },
    finish() {
      if (buffer.trim()) {
        const rest = buffer;
        buffer = "";
        processBlock(rest);
      }
      let functionCall = null;
      if (hasFunctionCall) {
        const args = fcArgsObject !== null ? fcArgsObject : fcArgsString;
        functionCall = { name: fcName, arguments: args === "" ? {} : args };
      }
      return {
        content,
        reasoning,
        function_call: functionCall,
        functions_state_id: functionsStateId,
        finish_reason: finishReason,
      };
    },
  };
}

function parseCompletionStream(res, onEvent) {
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder("utf8");
    const assembler = createStreamAssembler(onEvent);
    res.on("data", (chunk) => {
      try {
        assembler.push(decoder.write(chunk));
      } catch (err) {
        reject(err);
        res.destroy();
      }
    });
    res.on("error", reject);
    res.on("aborted", () => reject(new Error("Соединение прервано")));
    res.on("end", () => {
      try {
        assembler.push(decoder.end());
        resolve({ message: assembler.finish() });
      } catch (err) {
        reject(err);
      }
    });
  });
}

function errorMessageFrom(res) {
  const data = res?.data;
  if (typeof data === "string" && data.trim()) return data.trim().slice(0, 300);
  if (data && typeof data === "object") {
    const msg =
      data.message ||
      data.error_description ||
      data.error?.message ||
      data.error ||
      data.detail;
    if (typeof msg === "string" && msg.trim()) return msg.trim().slice(0, 300);
  }
  return `Ошибка сервиса ИИ (${res?.status || "?"})`;
}

/**
 * Клиент GigaChat: OAuth по client_id/client_secret и chat/completions
 * с поддержкой function calling. Использует те же учётные данные, что и ../resume.
 */
export class GigaChatClient {
  constructor({
    clientId,
    clientSecret,
    scope = "GIGACHAT_API_PERS",
    baseUrl = "https://api.giga.chat/v1/",
    authUrl = "https://ngw.devices.sberbank.ru:9443/api/v2/oauth",
    model = "GigaChat-2-Max",
    temperature = 0.2,
    timeoutMs = 60000,
    allowInsecureTls = true,
  }) {
    if (!clientId || !clientSecret) {
      throw new GigaChatError("Не заданы учётные данные сервиса ИИ", { code: "CONFIG" });
    }
    this.clientId = String(clientId);
    this.clientSecret = String(clientSecret);
    this.scope = String(scope || "GIGACHAT_API_PERS");
    this.baseUrl = String(baseUrl || "https://api.giga.chat/v1/").replace(/\/+$/, "");
    this.authUrl = String(authUrl || "https://ngw.devices.sberbank.ru:9443/api/v2/oauth");
    this.model = String(model || "GigaChat-2-Max");
    this.temperature = Number.isFinite(Number(temperature)) ? Number(temperature) : 0.2;
    this.timeoutMs = Math.max(5000, Number(timeoutMs) || 60000);
    this.allowInsecureTls = allowInsecureTls !== false;
    this.token = null;
    this.tokenPromise = null;
    this.insecureTlsWarned = false;
  }

  async request(target, opts = {}) {
    const timeoutMs = Math.min(this.timeoutMs, Number(opts.timeoutMs) || this.timeoutMs);
    try {
      return await rawRequest(target, { ...opts, timeoutMs, rejectUnauthorized: true });
    } catch (err) {
      if (!this.allowInsecureTls || !TLS_FALLBACK_CODES.has(err?.code)) {
        throw this.wrapNetworkError(err);
      }
      if (!this.insecureTlsWarned) {
        this.insecureTlsWarned = true;
        console.warn(`[gigachat] Не удалось проверить TLS-сертификат (${err.code}); продолжаю без проверки цепочки, как в ../resume`);
      }
      try {
        return await rawRequest(target, { ...opts, timeoutMs, rejectUnauthorized: false });
      } catch (retryErr) {
        throw this.wrapNetworkError(retryErr);
      }
    }
  }

  async streamRequest(target, opts = {}) {
    const timeoutMs = Math.min(this.timeoutMs, Number(opts.timeoutMs) || this.timeoutMs);
    const requestOpts = { ...opts, timeoutMs, rejectUnauthorized: true };
    try {
      return await rawStreamRequest(target, requestOpts);
    } catch (err) {
      const aborted = opts.signal?.aborted || err?.code === "ABORTED" || err?.name === "AbortError";
      if (aborted) throw this.wrapNetworkError(Object.assign(err || {}, { code: "ABORTED" }));
      if (!this.allowInsecureTls || !TLS_FALLBACK_CODES.has(err?.code)) {
        throw this.wrapNetworkError(err);
      }
      if (!this.insecureTlsWarned) {
        this.insecureTlsWarned = true;
        console.warn(`[gigachat] Не удалось проверить TLS-сертификат (${err.code}); продолжаю без проверки цепочки, как в ../resume`);
      }
      try {
        return await rawStreamRequest(target, { ...requestOpts, rejectUnauthorized: false });
      } catch (retryErr) {
        throw this.wrapNetworkError(retryErr);
      }
    }
  }

  wrapNetworkError(err) {
    if (err instanceof GigaChatError) return err;
    if (err?.code === "ABORTED" || err?.name === "AbortError") {
      return new GigaChatError("Запрос отменён", { code: "ABORTED" });
    }
    if (err?.code === "TIMEOUT") {
      return new GigaChatError("Сервис ИИ не ответил вовремя", { code: "TIMEOUT" });
    }
    return new GigaChatError(`Сервис ИИ недоступен (${err?.code || "NETWORK"})`, { code: "NETWORK" });
  }

  async fetchToken() {
    const basic = Buffer.from(`${this.clientId}:${this.clientSecret}`, "utf8").toString("base64");
    const res = await this.request(this.authUrl, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        RqUID: randomUUID(),
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "User-Agent": "aggregom-assistant/1.0",
      },
      body: `scope=${encodeURIComponent(this.scope)}`,
      timeoutMs: 20000,
    });

    const accessToken = res?.data && typeof res.data === "object" ? res.data.access_token : null;
    if (res.status !== 200 || !accessToken) {
      const code = res.status === 400 || res.status === 401 || res.status === 403 ? "AUTH" : "API";
      throw new GigaChatError(errorMessageFrom(res), { status: res.status, code });
    }

    const expiresAt = Number(res.data.expires_at);
    const now = Date.now();
    const lifetime = Number.isFinite(expiresAt) && expiresAt > now ? expiresAt - now : 25 * 60 * 1000;
    return {
      value: String(accessToken),
      refreshAt: now + Math.floor(lifetime * 0.95),
    };
  }

  async getToken(force = false) {
    if (!force && this.token && this.token.refreshAt > Date.now()) return this.token.value;
    if (!this.tokenPromise) {
      this.tokenPromise = this.fetchToken()
        .then((token) => {
          this.token = token;
          return token.value;
        })
        .finally(() => {
          this.tokenPromise = null;
        });
    }
    return this.tokenPromise;
  }

  async postCompletion(token, payload) {
    return this.request(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "aggregom-assistant/1.0",
      },
      body: JSON.stringify(payload),
    });
  }

  async chat({ messages, functions, functionCall, temperature }) {
    const payload = {
      model: this.model,
      messages,
      stream: false,
      profanity_check: false,
      temperature: Number.isFinite(Number(temperature)) ? Number(temperature) : this.temperature,
    };
    if (Array.isArray(functions) && functions.length) {
      payload.functions = functions;
      payload.function_call = functionCall || "auto";
    }

    let token = await this.getToken();
    let res = await this.postCompletion(token, payload);

    if (res.status === 401) {
      token = await this.getToken(true);
      res = await this.postCompletion(token, payload);
    }

    if (res.status === 429) {
      throw new GigaChatError("Лимит запросов к сервису ИИ исчерпан", { status: 429, code: "RATE_LIMIT" });
    }
    if (res.status !== 200 || !res.data || typeof res.data !== "object") {
      throw new GigaChatError(errorMessageFrom(res), { status: res.status, code: "API" });
    }
    return res.data;
  }

  async postCompletionStream(token, payload, { signal, onEvent } = {}) {
    return this.streamRequest(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        "User-Agent": "aggregom-assistant/1.0",
      },
      body: JSON.stringify(payload),
      signal,
      onResponse: (res) => parseCompletionStream(res, onEvent),
    });
  }

  async chatStream({ messages, functions, functionCall, temperature, signal, onEvent }) {
    const payload = {
      model: this.model,
      messages,
      stream: true,
      profanity_check: false,
      temperature: Number.isFinite(Number(temperature)) ? Number(temperature) : this.temperature,
    };
    if (Array.isArray(functions) && functions.length) {
      payload.functions = functions;
      payload.function_call = functionCall || "auto";
    }

    let token = await this.getToken();
    let res = await this.postCompletionStream(token, payload, { signal, onEvent });

    if (res.status === 401) {
      token = await this.getToken(true);
      res = await this.postCompletionStream(token, payload, { signal, onEvent });
    }

    if (res.status === 429) {
      throw new GigaChatError("Лимит запросов к сервису ИИ исчерпан", { status: 429, code: "RATE_LIMIT" });
    }
    if (res.status !== 200 || !res.message) {
      throw new GigaChatError(errorMessageFrom(res), { status: res.status, code: "API" });
    }
    return res.message;
  }
}
