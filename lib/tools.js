/**
 * Реестр MCP-инструментов поиска автозапчастей.
 * Названия и описания инструментов намеренно нейтральны и не привязаны
 * к конкретному поставщику данных.
 */

export class ToolError extends Error {
  constructor(message, { code = "TOOL_ERROR" } = {}) {
    super(message);
    this.name = "ToolError";
    this.code = code;
  }
}

function cleanText(value, max = 200) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function positiveInt(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n <= 2_000_000_000 ? n : null;
}

function normText(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .trim();
}

function requireText(args, key, { min = 1, max = 200, label = key } = {}) {
  const value = cleanText(args?.[key], max);
  if (value.length < min) {
    throw new ToolError(`Не указан или слишком короткий параметр ${key} (${label})`);
  }
  return value;
}

function requireId(args, key) {
  const id = positiveInt(args?.[key]);
  if (!id) throw new ToolError(`Не указан или некорректен числовой идентификатор ${key}`);
  return id;
}

export function createTools(deps) {
  const {
    searchCandidates,
    getOffers,
    getManufacturers,
    getModels,
    getVehicles,
    getProducts,
    getArticles,
    publicOffer,
  } = deps;

  const definitions = [
    {
      name: "search_parts",
      description:
        "Поиск автозапчастей по артикулу, бренду или названию детали. " +
        "Возвращает подходящие позиции (бренд, артикул, краткое описание) для последующего получения предложений.",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              "Поисковый запрос: артикул, бренд или название детали (например, «OC90», «масляный фильтр», «270-40416»)",
          },
        },
        required: ["query"],
      },
    },
    {
      name: "get_part_offers",
      description:
        "Возвращает предложения по конкретной позиции: цены в рублях, наличие и сроки доставки. " +
        "Нужны бренд и артикул, полученные из search_parts или из каталога по автомобилю.",
      inputSchema: {
        type: "object",
        properties: {
          brand: { type: "string", description: "Бренд (производитель) запчасти" },
          article: { type: "string", description: "Артикул запчасти" },
          name: { type: "string", description: "Название детали (необязательно, улучшает поиск)" },
        },
        required: ["brand", "article"],
      },
    },
    {
      name: "list_car_makes",
      description: "Возвращает список марок автомобилей для подбора запчасти по автомобилю.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Фильтр по названию марки (необязательно)" },
        },
      },
    },
    {
      name: "list_car_models",
      description: "Возвращает список моделей автомобилей выбранной марки.",
      inputSchema: {
        type: "object",
        properties: {
          manufacturer_id: { type: "integer", description: "Идентификатор марки из list_car_makes" },
        },
        required: ["manufacturer_id"],
      },
    },
    {
      name: "list_car_modifications",
      description:
        "Возвращает модификации (поколения/двигатели) выбранной марки и модели автомобиля. " +
        "Можно отфильтровать параметром query по году, двигателю, кузову или приводу.",
      inputSchema: {
        type: "object",
        properties: {
          manufacturer_id: { type: "integer", description: "Идентификатор марки из list_car_makes" },
          model_id: { type: "integer", description: "Идентификатор модели из list_car_models" },
          query: {
            type: "string",
            description: "Фильтр по году, двигателю, кузову или приводу (необязательно)",
          },
        },
        required: ["manufacturer_id", "model_id"],
      },
    },
    {
      name: "list_car_parts",
      description:
        "Возвращает узлы и детали, доступные для выбранной модификации автомобиля " +
        "(категории каталога с количеством позиций). Если нужна конкретная деталь — передайте query.",
      inputSchema: {
        type: "object",
        properties: {
          vehicle_id: {
            type: "integer",
            description: "Идентификатор модификации автомобиля из list_car_modifications",
          },
          query: {
            type: "string",
            description: "Название или тип детали для фильтра (например, «фильтр», «колодки», «генератор»)",
          },
        },
        required: ["vehicle_id"],
      },
    },
    {
      name: "list_car_part_articles",
      description:
        "Возвращает позиции (бренд и артикул) из каталога для выбранной детали автомобиля. " +
        "Полученные бренд и артикул можно передать в get_part_offers.",
      inputSchema: {
        type: "object",
        properties: {
          vehicle_id: {
            type: "integer",
            description: "Идентификатор модификации автомобиля из list_car_modifications",
          },
          part_id: { type: "integer", description: "Идентификатор детали из list_car_parts" },
          offset: { type: "integer", description: "Смещение для постраничной загрузки (по умолчанию 0)" },
          limit: { type: "integer", description: "Сколько позиций вернуть, от 1 до 30 (по умолчанию 20)" },
        },
        required: ["vehicle_id", "part_id"],
      },
    },
  ];

  const handlers = new Map();

  handlers.set("search_parts", async (args) => {
    const query = requireText(args, "query", { min: 2, max: 120, label: "поисковый запрос" });
    const data = await searchCandidates(query);
    const candidates = (data.candidates || []).map((c) => ({
      brand: c.brand,
      article: c.article,
      description: c.description || "",
    }));
    return { query: data.query || query, total: candidates.length, candidates };
  });

  handlers.set("get_part_offers", async (args, ctx) => {
    const brand = requireText(args, "brand", { max: 80, label: "бренд" });
    const article = requireText(args, "article", { max: 80, label: "артикул" });
    const nameHint = cleanText(args?.name, 300);
    const data = await getOffers(brand, article, nameHint);
    if (typeof ctx?.collectOffers === "function") {
      ctx.collectOffers(data.offers || []);
    }
    const best = (data.offers || []).slice(0, 8).map((o) => ({
      brand: o.brand,
      article: o.article,
      name: o.name,
      price: o.price,
      currency: "RUB",
      in_stock: Boolean(o.inStock),
      quantity: o.quantity,
      delivery_days: o.deliveryDays,
    }));
    return {
      part: { brand: data.part?.brand || brand, article: data.part?.article || article, name: data.part?.name || nameHint },
      total_offers: data.total,
      returned: best.length,
      offers: best,
    };
  });

  handlers.set("list_car_makes", async (args) => {
    const query = cleanText(args?.query, 80);
    const list = await getManufacturers(query);
    const limited = list.slice(0, 60).map((m) => ({
      manufacturer_id: m.id,
      name: m.name,
      matchcode: m.matchcode || "",
    }));
    return { total: list.length, returned: limited.length, manufacturers: limited };
  });

  handlers.set("list_car_models", async (args) => {
    const manufacturerId = requireId(args, "manufacturer_id");
    const list = await getModels(manufacturerId);
    const limited = list.slice(0, 80).map((m) => ({
      model_id: m.id,
      name: m.name,
      year_from: m.yearFrom,
      year_to: m.yearTo,
    }));
    return {
      manufacturer_id: manufacturerId,
      total: list.length,
      returned: limited.length,
      models: limited,
    };
  });

  handlers.set("list_car_modifications", async (args) => {
    const manufacturerId = requireId(args, "manufacturer_id");
    const modelId = requireId(args, "model_id");
    const query = normText(args?.query);
    const list = await getVehicles(manufacturerId, modelId);
    const filtered = query
      ? list.filter((v) => {
          const haystack = normText(
            [
              v.fullName,
              v.name,
              v.constructionLabel,
              v.engineCode,
              v.bodyType,
              v.driveType,
              v.displacement,
              v.yearFrom,
              v.yearTo,
            ].join(" ")
          );
          return haystack.includes(query);
        })
      : list;
    const limited = filtered.slice(0, 25).map((v) => ({
      vehicle_id: v.internalId,
      name: v.name,
      full_name: v.fullName,
      year_from: v.yearFrom,
      year_to: v.yearTo,
      engine_code: v.engineCode,
      body_type: v.bodyType,
      drive_type: v.driveType,
      displacement: v.displacement,
      power_ps: v.powerPs,
      construction: v.constructionLabel,
    }));
    return {
      manufacturer_id: manufacturerId,
      model_id: modelId,
      total: filtered.length,
      returned: limited.length,
      truncated: filtered.length > limited.length,
      vehicles: limited,
    };
  });

  handlers.set("list_car_parts", async (args) => {
    const vehicleId = requireId(args, "vehicle_id");
    const query = cleanText(args?.query, 100);
    const list = await getProducts(vehicleId, query);
    const limited = list.slice(0, 40).map((p) => ({
      part_id: p.productId,
      name: p.name,
      group: p.group,
      article_count: p.articleCount,
    }));
    return {
      vehicle_id: vehicleId,
      total: list.length,
      returned: limited.length,
      truncated: list.length > limited.length,
      parts: limited,
    };
  });

  handlers.set("list_car_part_articles", async (args) => {
    const vehicleId = requireId(args, "vehicle_id");
    const partId = requireId(args, "part_id");
    const offset = Math.max(0, Math.floor(Number(args?.offset) || 0));
    const limit = Math.min(30, Math.max(1, Math.floor(Number(args?.limit) || 20)));
    const data = await getArticles(vehicleId, partId, { offset, limit });
    const articles = (data.articles || []).slice(0, limit).map((a) => ({
      brand: a.brand,
      article: a.article,
      name: a.productName || "",
      oem_numbers: Array.isArray(a.oemNumbers) ? a.oemNumbers.slice(0, 5) : [],
    }));
    return {
      vehicle_id: vehicleId,
      part_id: partId,
      total: data.total,
      offset: data.offset ?? offset,
      next_offset: data.nextOffset ?? offset + articles.length,
      has_more: Boolean(data.hasMore),
      articles,
    };
  });

  const byName = new Map(definitions.map((d) => [d.name, d]));

  return {
    definitions() {
      return definitions.map((d) => {
        const schema = { ...d.inputSchema };
        schema.properties = {
          ...(schema.properties || {}),
          goal: {
            type: "string",
            description: "Краткое описание цели вызова инструмента (одно предложение)",
          },
        };
        return { name: d.name, description: d.description, inputSchema: schema };
      });
    },
    has(name) {
      return byName.has(name) && handlers.has(name);
    },
    async call(name, args, ctx = {}) {
      const handler = handlers.get(name);
      if (!handler || !byName.has(name)) {
        throw new ToolError(`Неизвестный инструмент: ${name}`, { code: "UNKNOWN_TOOL" });
      }
      const safeArgs = args && typeof args === "object" && !Array.isArray(args) ? args : {};
      return handler(safeArgs, ctx);
    },
    publicOffer,
  };
}
