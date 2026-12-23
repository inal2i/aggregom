import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const defaults = () => ({
  carts: {},
  users: {},
  sessions: {},
});

export function createStore(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const file = join(dir, "db.json");

  let data = defaults();
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      data = { ...data, ...parsed };
      data.carts = data.carts && typeof data.carts === "object" ? data.carts : {};
      data.users = data.users && typeof data.users === "object" ? data.users : {};
      data.sessions = data.sessions && typeof data.sessions === "object" ? data.sessions : {};
    } catch {
      const backup = `${file}.broken-${Date.now()}`;
      try {
        writeFileSync(backup, readFileSync(file));
      } catch {}
      data = defaults();
    }
  }

  let timer = null;
  const write = () => {
    try {
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(data));
      renameSync(tmp, file);
    } catch (err) {
      console.error("Не удалось сохранить базу:", err.message);
    }
  };

  const save = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    write();
  };

  const touch = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      write();
    }, 200);
    if (typeof timer.unref === "function") timer.unref();
  };

  Object.defineProperty(data, "save", { value: save, enumerable: false });
  Object.defineProperty(data, "touch", { value: touch, enumerable: false });

  return { data, save, touch, file };
}
