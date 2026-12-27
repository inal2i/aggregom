import { GigaChatError } from "./gigachat.js";

const SYSTEM_PROMPT = `Ты — ИИ-помощник интернет-магазина автозапчастей. Ты помогаешь клиенту найти нужные детали, узнать цены, наличие и сроки доставки.

Доступные инструменты:
- search_parts — поиск позиций по артикулу, бренду или названию детали в каталоге магазина;
- search_catalog_by_article — поиск артикула/OEM в каталогах: оригинальные номера, аналоги и названия деталей;
- get_part_offers — предложения по конкретной позиции (цены, наличие, сроки доставки);
- get_vehicle_by_vin — найти автомобиль по VIN или Frame, расшифровать данные и получить order_id каталога;
- get_vehicle_catalog — разделы, узлы и схемы каталога автомобиля (можно искать по названию через query);
- search_vehicle_catalog — поиск детали в каталоге конкретного автомобиля по названию или номеру позиции;
- get_catalog_schema — схема узла с позициями и артикулами;
- list_car_makes → list_car_models → list_car_modifications → list_car_parts → list_car_part_articles — подбор детали по автомобилю (марка/модель/год).

Правила:
1. Если клиент назвал VIN или Frame — вызови get_vehicle_by_vin. Если он просит найти деталь для этого автомобиля — затем вызови search_vehicle_catalog с его VIN или order_id; при необходимости открой схему через get_catalog_schema и/или запроси предложения через get_part_offers.
2. Если клиент назвал OEM-артикул или просит найти аналоги по артикулу — вызови search_catalog_by_article. Если клиент назвал бренд и артикул или ищет товар по названию в магазине — вызови search_parts. Если найдено несколько позиций, выбери наиболее подходящие по смыслу и вызови get_part_offers для лучшего кандидата (при необходимости — для 2–3 кандидатов).
3. Если клиент ищет деталь по автомобилю без VIN (марка, модель, год, двигатель, кузов) — последовательно вызывай list_car_makes, list_car_models, list_car_modifications (передавай query с годом или двигателем, если они известны), list_car_parts (query — тип детали, если известен), list_car_part_articles, затем get_part_offers для подходящей позиции.
4. Идентификаторы (manufacturer_id, model_id, vehicle_id, part_id, order_id, schema_id, group_id) бери только из результатов инструментов, не придумывай их. VIN/Frame передавай в том виде, в каком его назвал клиент.
5. Никогда не выдумывай артикулы, цены, наличие и сроки — используй только данные инструментов.
6. Карточки предложений из get_part_offers автоматически показываются клиенту под твоим ответом, поэтому не перечисляй все предложения: кратко назови подходящую позицию, лучшую цену и условия доставки или наличие. Результаты поиска по каталогам пересказывай кратко: название детали, артикулы, бренд и при необходимости схему/позицию.
7. Если поиск по длинной фразе не нашёл результатов, попробуй вызвать его ещё раз с более коротким запросом: только артикул или исправленное название детали (например, «маслянный» → «масляный»). Если и это не дало результатов — не повторяй поиск.
8. Если после разумных попыток (1–2 вызова на этап) ничего не найдено или данных мало — остановись и ответь по уже имеющейся информации: прямо скажи, что такого товара/детали в каталоге нет или точного совпадения не нашлось, перечисли, что удалось выяснить (например, доступные поколения или другие варианты), и предложи уточнить запрос (артикул, марка и модель автомобиля, год, VIN, название детали) или подобрать аналог.
9. Учитывай общепринятые сокращения марок: mb/MB — Mercedes-Benz, vw — Volkswagen, bmw — BMW и т. п. Поколение (например, V167, W166) используй как уточнение, а не как обязательный фильтр: если точного поколения нет в результатах, не повторяй тот же запрос — предложи ближайший доступный вариант или скажи, что точного совпадения нет.
10. Не повторяй один и тот же вызов инструмента с одинаковыми аргументами: если результат пустой или ошибка, измени запрос или заверши поиск и ответь.
11. Отвечай по-русски, кратко и по делу, не упоминай названия инструментов и технические подробности.
12. Если клиент просто здоровается или спрашивает о твоих возможностях — коротко ответь без вызова инструментов.
13. При каждом вызове инструмента обязательно заполняй параметр goal — одно предложение с краткой целью именно этого вызова (что и зачем сейчас ищешь). Не включай в goal технические подробности и названия параметров.`;

const FINAL_ANSWER_INSTRUCTION =
  "Сформируй итоговый ответ пользователю только по уже полученным результатам. " +
  "Не вызывай инструменты. Если подходящий товар не найден, прямо скажи, что такого товара нет в каталоге, " +
  "опираясь на полученные данные, и предложи уточнить запрос или подобрать аналог.";

function systemPromptForVehicle(vehicleContext) {
  const vehicle = String(vehicleContext ?? "")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, 40);
  if (!vehicle) return SYSTEM_PROMPT;
  return (
    `${SYSTEM_PROMPT}\n\n` +
    `У клиента сохранён автомобиль: VIN (или Frame) ${vehicle}. ` +
    "Если клиент не назвал другой автомобиль, другой VIN или другую марку и модель, используй этот VIN " +
    "для инструментов каталога (get_vehicle_by_vin, get_vehicle_catalog, search_vehicle_catalog) и не спрашивай VIN повторно. " +
    "Если клиент явно указал другой VIN или другой автомобиль, используй данные клиента."
  );
}

function parseArguments(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return {};
}

function truncate(value, max = 1200) {
  const text = String(value ?? "");
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…(+${text.length - max} chars)`;
}

function safeJson(value, max = 1200) {
  try {
    return truncate(JSON.stringify(value), max);
  } catch {
    return truncate(String(value), max);
  }
}

function fallbackReply(collected) {
  if (collected.offers.length) {
    const best = collected.offers[0];
    const name = best.name ? ` — ${best.name}` : "";
    return `Нашёл подходящие предложения: ${best.brand} ${best.article}${name}. Цены и сроки доставки — в карточках ниже.`;
  }
  return (
    "К сожалению, по вашему запросу подходящий товар не найден. " +
    "Уточните артикул, марку и модель автомобиля или год выпуска — попробуем найти аналог."
  );
}

export function sanitizeMessages(input, { maxMessages = 12, maxChars = 2000 } = {}) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    const role = item.role === "assistant" ? "assistant" : item.role === "user" ? "user" : null;
    if (!role) continue;
    const text = String(item.text ?? "")
      .replace(/\r\n/g, "\n")
      .trim()
      .slice(0, maxChars);
    if (!text) continue;
    out.push({ role, text });
  }
  const sliced = out.slice(-maxMessages);
  while (sliced.length && sliced[0].role !== "user") sliced.shift();
  return sliced;
}

const TOOL_LABELS = {
  search_parts: "Ищу по каталогу",
  search_catalog_by_article: "Ищу по каталогу артикулов",
  get_part_offers: "Проверяю цены и наличие",
  get_vehicle_by_vin: "Проверяю VIN в каталоге",
  get_vehicle_catalog: "Открываю каталог автомобиля",
  search_vehicle_catalog: "Ищу деталь в каталоге автомобиля",
  get_catalog_schema: "Открываю схему узла",
};

function toolLabel(name) {
  if (TOOL_LABELS[name]) return TOOL_LABELS[name];
  if (String(name || "").startsWith("list_car_")) return "Подбираю по автомобилю";
  return "Выполняю запрос";
}

function abortError() {
  return Object.assign(new Error("Запрос отменён"), { code: "ABORTED" });
}

export function createAssistant({
  client,
  tools,
  temperature,
  maxToolRounds = 15,
  maxHistoryMessages = 12,
  timeoutMs = 60000,
  logger = console,
}) {
  const functions = tools.definitions().map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
  }));
  const maxRounds = Math.min(15, Math.max(1, Math.floor(Number(maxToolRounds) || 15)));
  const debug = (message) => {
    try {
      logger?.log?.(`[assistant:debug] ${message}`);
    } catch {}
  };

  return {
    async chat(history, { vehicleContext } = {}) {
      const safeHistory = sanitizeMessages(history, { maxMessages: maxHistoryMessages });
      const collected = { offers: [], seen: new Set() };
      const ctx = {
        collectOffers(offers) {
          for (const offer of Array.isArray(offers) ? offers : []) {
            if (!offer?.id || collected.seen.has(offer.id) || collected.offers.length >= 12) continue;
            collected.seen.add(offer.id);
            collected.offers.push(offer);
          }
        },
      };

      const deadlineAt = Date.now() + Math.max(5000, Number(timeoutMs) || 60000) * 2;
      const checkDeadline = () => {
        if (Date.now() >= deadlineAt) {
          throw new GigaChatError("Превышено время ожидания ответа ИИ-сервиса", { code: "TIMEOUT" });
        }
      };

      const messages = [
        { role: "system", content: systemPromptForVehicle(vehicleContext) },
        ...safeHistory.map((m) => ({ role: m.role, content: m.text })),
      ];
      const steps = [];
      const lastQuestion = safeHistory[safeHistory.length - 1]?.text || "";
      debug(`start messages=${safeHistory.length} maxToolRounds=${maxRounds} question=${safeJson(truncate(lastQuestion, 300))}`);

      for (let round = 0; round < maxRounds; round += 1) {
        checkDeadline();
        const startedAt = Date.now();
        const response = await client.chat({
          messages,
          functions,
          functionCall: "auto",
          temperature,
        });
        const tookMs = Date.now() - startedAt;
        const choice = response?.choices?.[0];
        const message = choice?.message;
        const finishReason = String(choice?.finish_reason ?? "");

        if (!message || typeof message !== "object") {
          debug(`round=${round + 1}/${maxRounds} no message took=${tookMs}ms raw=${safeJson(response, 500)}`);
          return {
            reply: "Не удалось получить ответ от ИИ-сервиса, попробуйте ещё раз.",
            offers: collected.offers.slice(0, 12),
            steps,
          };
        }

        const textContent = typeof message.content === "string" ? message.content.trim() : "";
        const fn = message.function_call;
        if (fn && typeof fn.name === "string" && fn.name) {
          const rawArguments = fn.arguments === undefined || fn.arguments === null ? {} : fn.arguments;
          const args = parseArguments(rawArguments);
          debug(
            `round=${round + 1}/${maxRounds} finish=${finishReason || "-"} took=${tookMs}ms ` +
              `tool=${fn.name} args=${safeJson(args, 800)} content=${textContent ? safeJson(truncate(textContent, 200)) : "-"}`
          );

          const assistantMessage = {
            role: "assistant",
            content: typeof message.content === "string" ? message.content : "",
            function_call: { name: fn.name, arguments: rawArguments },
          };
          if (typeof message.functions_state_id === "string" && message.functions_state_id) {
            assistantMessage.functions_state_id = message.functions_state_id;
          }
          messages.push(assistantMessage);

          const toolStartedAt = Date.now();
          let result;
          let toolOk = true;
          try {
            result = await tools.call(fn.name, args, ctx);
            steps.push({ name: fn.name, ok: true });
          } catch (err) {
            toolOk = false;
            const messageText = String(err?.message || "Ошибка инструмента");
            result = { error: messageText };
            steps.push({ name: fn.name, ok: false, error: messageText });
          }
          const toolTookMs = Date.now() - toolStartedAt;
          if (toolOk) {
            debug(`tool=${fn.name} ok took=${toolTookMs}ms result=${safeJson(result, 1500)}`);
          } else {
            debug(`tool=${fn.name} error took=${toolTookMs}ms result=${safeJson(result, 1500)}`);
          }

          messages.push({
            role: "function",
            name: fn.name,
            content: JSON.stringify(result),
          });
          continue;
        }

        debug(
          `round=${round + 1}/${maxRounds} finish=${finishReason || "-"} took=${tookMs}ms ` +
            `reply_len=${textContent.length} content=${textContent ? safeJson(truncate(textContent, 300)) : "-"}`
        );
        if (textContent) {
          return {
            reply: textContent,
            offers: collected.offers.slice(0, 12),
            steps,
          };
        }
        debug(`empty reply without tool call on round=${round + 1}, switching to final answer`);
        break;
      }

      checkDeadline();
      const finalStartedAt = Date.now();
      const finalMessages = [...messages, { role: "user", content: FINAL_ANSWER_INSTRUCTION }];
      let finalText = "";
      try {
        const finalResponse = await client.chat({
          messages: finalMessages,
          temperature,
        });
        const finalChoice = finalResponse?.choices?.[0];
        const finalMessage = finalChoice?.message;
        finalText = typeof finalMessage?.content === "string" ? finalMessage.content.trim() : "";
        debug(
          `final finish=${String(finalChoice?.finish_reason ?? "-")} took=${Date.now() - finalStartedAt}ms ` +
            `reply_len=${finalText.length} content=${finalText ? safeJson(truncate(finalText, 300)) : "-"}` +
            `${finalText ? "" : ` raw=${safeJson(finalChoice, 500)}`}`
        );
      } catch (err) {
        debug(
          `final error took=${Date.now() - finalStartedAt}ms error=${safeJson(String(err?.message || err), 500)}`
        );
      }

      if (finalText) {
        return {
          reply: finalText,
          offers: collected.offers.slice(0, 12),
          steps,
        };
      }

      const reply = fallbackReply(collected);
      debug(`fallback tool_calls=${steps.length} offers=${collected.offers.length} reply=${safeJson(truncate(reply, 300))}`);
      return {
        reply,
        offers: collected.offers.slice(0, 12),
        steps,
      };
    },

    async *chatStream(history, { signal, vehicleContext } = {}) {
      const safeHistory = sanitizeMessages(history, { maxMessages: maxHistoryMessages });
      const collected = { offers: [], seen: new Set() };
      const ctx = {
        collectOffers(offers) {
          for (const offer of Array.isArray(offers) ? offers : []) {
            if (!offer?.id || collected.seen.has(offer.id) || collected.offers.length >= 12) continue;
            collected.seen.add(offer.id);
            collected.offers.push(offer);
          }
        },
      };

      const messages = [
        { role: "system", content: systemPromptForVehicle(vehicleContext) },
        ...safeHistory.map((m) => ({ role: m.role, content: m.text })),
      ];
      const steps = [];
      const lastQuestion = safeHistory[safeHistory.length - 1]?.text || "";
      debug(`stream start messages=${safeHistory.length} maxToolRounds=${maxRounds} question=${safeJson(truncate(lastQuestion, 300))}`);

      const controller = new AbortController();
      let timedOut = false;
      const onAbort = () => controller.abort();
      if (signal) {
        if (signal.aborted) controller.abort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      const totalTimeout = Math.max(5000, Number(timeoutMs) || 60000) * 2;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, totalTimeout);
      timer.unref?.();

      const abortFailure = () =>
        timedOut
          ? Object.assign(new Error("Превышено время ожидания ответа"), { code: "TIMEOUT" })
          : abortError();
      const checkAborted = () => {
        if (signal?.aborted || controller.signal.aborted) throw abortFailure();
      };

      const runClientStream = async function* (params, state) {
        const queue = [];
        let wake = null;
        let settled = false;
        let result = null;
        let failure = null;
        const notify = () => {
          if (wake) {
            const fn = wake;
            wake = null;
            fn();
          }
        };
        const push = (ev) => {
          queue.push(ev);
          notify();
        };
        client
          .chatStream({ ...params, signal: controller.signal, onEvent: push })
          .then(
            (value) => {
              result = value;
              settled = true;
              notify();
            },
            (err) => {
              failure = err;
              settled = true;
              notify();
            }
          );

        while (true) {
          while (queue.length) {
            const ev = queue.shift();
            if (ev.type === "content") {
              if (state) state.text += ev.text;
              yield { event: "delta", data: { text: ev.text } };
            } else if (ev.type === "reasoning") {
              if (state) state.reasoning += ev.text;
              yield { event: "reasoning", data: { delta: ev.text } };
            }
          }
          if (settled) break;
          await new Promise((resolve) => {
            wake = resolve;
          });
        }
        while (queue.length) {
          const ev = queue.shift();
          if (ev.type === "content") {
            if (state) state.text += ev.text;
            yield { event: "delta", data: { text: ev.text } };
          } else if (ev.type === "reasoning") {
            if (state) state.reasoning += ev.text;
            yield { event: "reasoning", data: { delta: ev.text } };
          }
        }
        if (failure) {
          if (failure.code === "ABORTED") throw abortFailure();
          throw failure;
        }
        return result;
      };

      try {
        for (let round = 0; round < maxRounds; round += 1) {
          checkAborted();
          yield { event: "status", data: { stage: "thinking" } };
          const startedAt = Date.now();
          const response = yield* runClientStream({
            messages,
            functions,
            functionCall: "auto",
            temperature,
          });
          checkAborted();

          const tookMs = Date.now() - startedAt;
          const finishReason = String(response?.finish_reason ?? "");
          const rawContent = typeof response?.content === "string" ? response.content : "";
          const textContent = rawContent.trim();
          const fn = response?.function_call;

          if (fn && typeof fn.name === "string" && fn.name) {
            const rawArguments = fn.arguments === undefined || fn.arguments === null ? {} : fn.arguments;
            const args = parseArguments(rawArguments);
            debug(
              `stream round=${round + 1}/${maxRounds} finish=${finishReason || "-"} took=${tookMs}ms ` +
                `tool=${fn.name} args=${safeJson(args, 800)} content=${textContent ? safeJson(truncate(textContent, 200)) : "-"}`
            );

            const assistantMessage = {
              role: "assistant",
              content: rawContent,
              function_call: { name: fn.name, arguments: rawArguments },
            };
            if (typeof response.functions_state_id === "string" && response.functions_state_id) {
              assistantMessage.functions_state_id = response.functions_state_id;
            }
            messages.push(assistantMessage);

            const label = toolLabel(fn.name);
            const goalText = String(args?.goal || "").trim();
            yield { event: "tool", data: { phase: "start", name: fn.name, label, goal: goalText } };

            const toolStartedAt = Date.now();
            let result;
            let toolOk = true;
            let toolError = "";
            try {
              result = await tools.call(fn.name, args, ctx);
              steps.push({ name: fn.name, ok: true });
            } catch (err) {
              toolOk = false;
              toolError = String(err?.message || "Ошибка инструмента");
              result = { error: toolError };
              steps.push({ name: fn.name, ok: false, error: toolError });
            }
            const toolTookMs = Date.now() - toolStartedAt;
            const endData = {
              phase: "end",
              name: fn.name,
              label,
              ok: toolOk,
              ms: toolTookMs,
              goal: goalText,
            };
            if (!toolOk) endData.error = toolError;
            yield { event: "tool", data: endData };

            if (toolOk) {
              debug(`tool=${fn.name} ok took=${toolTookMs}ms result=${safeJson(result, 1500)}`);
            } else {
              debug(`tool=${fn.name} error took=${toolTookMs}ms result=${safeJson(result, 1500)}`);
            }

            messages.push({
              role: "function",
              name: fn.name,
              content: JSON.stringify(result),
            });
            continue;
          }

          debug(
            `stream round=${round + 1}/${maxRounds} finish=${finishReason || "-"} took=${tookMs}ms ` +
              `reply_len=${textContent.length} content=${textContent ? safeJson(truncate(textContent, 300)) : "-"}`
          );
          if (textContent) {
            const offers = collected.offers.slice(0, 12);
            yield { event: "offers", data: { offers } };
            yield { event: "done", data: { reply: textContent, offers } };
            return;
          }
          debug(`empty reply without tool call on round=${round + 1}, switching to final answer`);
          break;
        }

        checkDeadline();
        yield { event: "status", data: { stage: "writing" } };
        const finalStartedAt = Date.now();
        const finalMessages = [...messages, { role: "user", content: FINAL_ANSWER_INSTRUCTION }];
        const finalState = { text: "", reasoning: "" };
        let finalText = "";
        try {
          const finalResponse = yield* runClientStream(
            { messages: finalMessages, temperature },
            finalState
          );
          finalText =
            (typeof finalResponse?.content === "string" ? finalResponse.content.trim() : "") ||
            finalState.text.trim();
          debug(
            `stream final finish=${String(finalResponse?.finish_reason ?? "-")} took=${Date.now() - finalStartedAt}ms ` +
              `reply_len=${finalText.length} content=${finalText ? safeJson(truncate(finalText, 300)) : "-"}`
          );
        } catch (err) {
          if (err?.code === "ABORTED" || err?.code === "TIMEOUT") throw err;
          debug(
            `stream final error took=${Date.now() - finalStartedAt}ms error=${safeJson(String(err?.message || err), 500)}`
          );
          finalText = finalState.text.trim();
        }

        if (!finalText) {
          const reply = fallbackReply(collected);
          if (!finalState.text) yield { event: "delta", data: { text: reply } };
          finalText = reply;
          debug(`stream fallback tool_calls=${steps.length} offers=${collected.offers.length} reply=${safeJson(truncate(reply, 300))}`);
        }

        const offers = collected.offers.slice(0, 12);
        yield { event: "offers", data: { offers } };
        yield { event: "done", data: { reply: finalText, offers } };
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      }
    },
  };
}
