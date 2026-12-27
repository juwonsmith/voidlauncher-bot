import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";

fs.mkdirSync(config.LOG_DIR, { recursive: true });

const appLogPath = path.join(config.LOG_DIR, "app.jsonl");
const errorLogPath = path.join(config.LOG_DIR, "error.jsonl");

const MAX_LOG_BYTES = 10_000_000;
const logSizes = new Map<string, number>();

/** Keeps each log to two files of about 10 MB: the current one and the one before it. */
function rotateIfFull(filePath: string, adding: number): void {
  let size = logSizes.get(filePath) ?? (fs.existsSync(filePath) ? fs.statSync(filePath).size : 0);
  if (size + adding > MAX_LOG_BYTES) {
    try {
      fs.renameSync(filePath, `${filePath}.1`);
    } catch (error) {
      console.error("Failed to rotate log file", error);
    }
    size = 0;
  }
  logSizes.set(filePath, size + adding);
}

function writeJsonl(filePath: string, event: string, data: Record<string, unknown>): void {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    event,
    ...data
  });
  rotateIfFull(filePath, line.length + 1);
  fs.appendFile(filePath, `${line}\n`, (error) => {
    if (error) console.error("Failed to write log file", error);
  });
}

export function logInfo(event: string, data: Record<string, unknown> = {}): void {
  console.log(`[${event}]`, data);
  writeJsonl(appLogPath, event, data);
}

export function logError(event: string, error: unknown, data: Record<string, unknown> = {}): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[${event}]`, message, data);
  writeJsonl(errorLogPath, event, {
    ...data,
    error: message,
    stack: error instanceof Error ? error.stack : undefined
  });
}
