// Compares ways to go through a large array of objects in a file.
// Each measurement runs in its own process, so that the peak memory usage is not affected by the others.
//
// usage: pnpm bench [size in MB]...
import { execFileSync } from "node:child_process";
import { createReadStream, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

/** @type {unknown} */
const library = await import(new URL("../dist/index.js", import.meta.url).href);
const { parse, parseStream, streamValues } = /** @type {typeof import("../src/index.js")} */ (library);

/** @typedef {{ id: number }} Item */
/** @typedef {(file: string, onItem: (id: number) => void) => void | Promise<void>} Scenario */

/** @type {Record<string, Scenario>} */
const SCENARIOS = {
  "JSON.parse()": (file, onItem) => {
    /** @type {unknown} */
    const value = JSON.parse(readFileSync(file, "utf8"));
    const items = /** @type {Item[]} */ (value);
    items.forEach(({ id }) => onItem(id));
  },
  "parse()": (file, onItem) => {
    const items = /** @type {Item[]} */ (parse(readFileSync(file, "utf8")));
    items.forEach(({ id }) => onItem(id));
  },
  "parseStream()": async (file, onItem) => {
    const items = /** @type {Item[]} */ (await parseStream(createReadStream(file)));
    items.forEach(({ id }) => onItem(id));
  },
  'streamValues(["*"])': async (file, onItem) => {
    for await (const { value } of streamValues(createReadStream(file), ["*"])) {
      onItem(/** @type {Item} */ (value).id);
    }
  },
  'streamValues(["*", "id"])': async (file, onItem) => {
    for await (const { value } of streamValues(createReadStream(file), ["*", "id"])) {
      onItem(/** @type {number} */ (value));
    }
  },
};

/** @param {string} name @param {string} file */
const measure = async (name, file) => {
  const scenario = SCENARIOS[name];
  if (!scenario) {
    throw new Error(`Unknown scenario: ${name}`);
  }
  // `monitorEventLoopDelay()` doesn't notice a block by synchronous code right after a timer
  let longestBlock = 0;
  let lastTick = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    longestBlock = Math.max(longestBlock, now - lastTick);
    lastTick = now;
  }, 1);
  await setTimeout(50);
  longestBlock = 0;

  let count = 0;
  let sum = 0;
  let firstItemAt = 0;
  const cpu = process.cpuUsage();
  const start = performance.now();
  await scenario(file, (id) => {
    firstItemAt ||= performance.now();
    count++;
    sum += id;
  });
  const wall = performance.now() - start;
  const { user, system } = process.cpuUsage(cpu);
  await setTimeout(50);
  clearInterval(timer);
  if (count === 0 || sum !== (count * (count - 1)) / 2) {
    throw new Error("Unexpected result");
  }
  return {
    "peak RSS (MB)": Math.round(process.resourceUsage().maxRSS / 1024),
    "CPU (ms)": Math.round((user + system) / 1000),
    "elapsed (ms)": Math.round(wall),
    "first item (ms)": Math.round(firstItemAt - start),
    "longest block (ms)": Math.round(longestBlock),
  };
};

/** @param {string} file @param {number} size in bytes */
const generate = async (file, size) => {
  const handle = await open(file, "w");
  let written = 0;
  for (let id = 0; written < size;) {
    let text = "";
    for (let i = 0; i < 1000; i++, id++) {
      const item = { id, name: `user ${id}`, email: `user${id}@example.com`, tags: ["a", "b\n"], score: id / 7 };
      text += (id === 0 ? "[" : ",\n") + JSON.stringify(item);
    }
    written += (await handle.write(text)).bytesWritten;
  }
  await handle.write("]");
  await handle.close();
};

const [command, ...args] = process.argv.slice(2);
if (command === "--measure") {
  const [name = "", file = ""] = args;
  console.log(JSON.stringify(await measure(name, file)));
} else {
  const sizes = process.argv.slice(2).map(Number);
  if (!sizes.every((size) => Number.isFinite(size) && size > 0)) {
    console.error("usage: pnpm bench [size in MB]...");
    process.exit(1);
  }
  const directory = mkdtempSync(join(tmpdir(), "stream-jsonc-parser-"));
  try {
    for (const size of sizes.length > 0 ? sizes : [10, 100]) {
      const file = join(directory, "input.json");
      await generate(file, size * 1e6);
      /** @type {Record<string, unknown>} */
      const results = {};
      for (const name of Object.keys(SCENARIOS)) {
        try {
          const output = execFileSync(process.execPath, [fileURLToPath(import.meta.url), "--measure", name, file], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          });
          /** @type {unknown} */
          const result = JSON.parse(output);
          results[name] = result;
        } catch (error) {
          const { stderr } = /** @type {{ stderr: string }} */ (error);
          results[name] = { failed: /^.*(?:Error:|FATAL ERROR:).*$/m.exec(stderr)?.[0].trim() ?? "unknown error" };
        }
      }
      console.log(`\n${size} MB, Node.js ${process.version}`);
      console.table(results);
    }
  } finally {
    rmSync(directory, { recursive: true });
  }
}
