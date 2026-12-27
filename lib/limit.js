const CLEANUP_INTERVAL_MS = 60 * 1000;
const MAX_KEY_AGE_MS = 2 * 60 * 1000;

function prune(map) {
  const now = Date.now();
  for (const [key, bucket] of map) {
    if (!Array.isArray(bucket) || !bucket.length || now - bucket[bucket.length - 1] > MAX_KEY_AGE_MS) {
      map.delete(key);
    }
  }
}

/**
 * Простой счётчик событий по ключу (IP, IP+путь) за скользящее окно 60 секунд.
 * Возвращает true, пока лимит не исчерпан. Стареющие ключи убираются по таймеру.
 */
export function createRateLimiter({ perMinute }) {
  const hits = new Map();
  const limit = Math.max(1, Math.floor(perMinute) || 30);

  const timer = setInterval(() => prune(hits), CLEANUP_INTERVAL_MS);
  if (typeof timer.unref === "function") timer.unref();

  return {
    hit(key) {
      const now = Date.now();
      const bucket = hits.get(key) || [];
      const fresh = bucket.filter((t) => now - t < 60000);
      if (fresh.length >= limit) {
        hits.set(key, fresh);
        return false;
      }
      fresh.push(now);
      hits.set(key, fresh);
      if (hits.size > 20000) prune(hits);
      return true;
    },
    size() {
      return hits.size;
    },
  };
}

/**
 * Семафор: ограничивает число одновременно выполняемых fn (внешние HTTP-вызовы
 * каталога/поиска), чтобы один клиент не уводил процесс в шторм запросов.
 * Отпускает слот при resolve и reject.
 */
export function createSlotLimiter(max) {
  const slots = Math.max(1, Math.floor(max) || 8);
  let running = 0;
  const queue = [];

  function runNext() {
    if (running >= slots || !queue.length) return;
    const next = queue.shift();
    const run = () => Promise.resolve().then(() => next.fn()).then(next.resolve, next.reject);
    running += 1;
    run()
      .catch(() => {})
      .finally(() => {
        running -= 1;
        runNext();
      });
  }

  return {
    async run(fn) {
      if (running < slots) {
        running += 1;
        try {
          return await fn();
        } finally {
          running -= 1;
          runNext();
        }
      }
      return new Promise((resolve, reject) => {
        queue.push({ fn, resolve, reject });
      });
    },
    running() {
      return running;
    },
    waiting() {
      return queue.length;
    },
  };
}

export const catalogSlot = createSlotLimiter(8);