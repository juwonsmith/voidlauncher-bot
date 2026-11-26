// Downloads an idea's image. The URL is whatever its creator typed, so every download has a time limit and a size limit,
// and it can't reach anything private from inside the bot's network.
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { config } from "../config.js";
import { BLOCKED_IMAGE_URL, blockedImageUrlReason, publicOnlyLookup } from "../imageUrlPolicy.js";

const MAX_REDIRECTS = 3;

/** Trying again won't help: the link or the file itself is the problem. */
class ImageRefused extends Error {}

/** The time limit ran out, whether waiting for the server or reading the file. */
class DownloadTimedOut extends Error {}

export async function downloadImage(url: string, fallbackName: string, attempts = 3): Promise<File> {
  const isTelegram = url.startsWith("telegram:");
  const label = isTelegram ? "Telegram upload" : url;
  console.log(`[image] fetching ${label}`);

  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const resolved = isTelegram ? await resolveTelegramFileUrl(url) : url;
      const { bytes, contentType } = await fetchCapped(resolved, isTelegram, label);
      return new File([bytes], `${fallbackName}${extensionFor(contentType)}`, { type: contentType });
    } catch (error) {
      if (error instanceof ImageRefused) throw error;
      lastError = error;
      console.warn(`[image] download attempt ${attempt}/${attempts} failed: ${describe(error)}`);
    }
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, 750 * attempt));
  }
  throw new Error(`Could not download image from ${label}: ${describe(lastError)}`);
}

async function fetchCapped(
  firstUrl: string,
  trusted: boolean,
  label: string
): Promise<{ bytes: Uint8Array<ArrayBuffer>; contentType: string }> {
  const signal = AbortSignal.timeout(config.IMAGE_DOWNLOAD_TIMEOUT_MS);
  const guarded = !trusted && !config.ALLOW_PRIVATE_IMAGE_URLS;
  let current = new URL(firstUrl);

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (guarded) {
        const reason = blockedImageUrlReason(current.toString());
        if (reason) throw new ImageRefused(reason);
      }
      const response = await get(current, signal, guarded);
      const status = response.statusCode ?? 0;

      const location = status >= 300 && status < 400 ? response.headers.location : undefined;
      if (location) {
        response.destroy();
        current = new URL(location, current);
        continue;
      }

      if (status < 200 || status >= 300) {
        response.destroy();
        const problem = `Could not download image from ${label}: ${status} ${response.statusMessage ?? ""}`.trim();
        if (status === 408 || status === 425 || status === 429 || status >= 500) throw new Error(problem);
        throw new ImageRefused(problem);
      }

      return {
        bytes: await readCapped(response),
        contentType: response.headers["content-type"] ?? "application/octet-stream"
      };
    }
    throw new ImageRefused(`Could not download image from ${label}: too many redirects.`);
  } catch (error) {
    if (error instanceof ImageRefused) throw error;
    // The lookup refuses private addresses by failing the connection; the refusal arrives as a socket error.
    if (error instanceof Error && error.message === BLOCKED_IMAGE_URL) throw new ImageRefused(BLOCKED_IMAGE_URL);
    if (signal.aborted) throw new DownloadTimedOut();
    throw error;
  }
}

/**
 * One request, without following redirects. A guarded request resolves its host through publicOnlyLookup when it
 * connects, so the address that was checked is the one it connects to.
 */
function get(url: URL, signal: AbortSignal, guarded: boolean): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    const request = client.get(
      url,
      {
        signal,
        headers: { accept: "image/*", "user-agent": "VoidLauncherBot (+https://voidlauncher.xyz)" },
        ...(guarded ? { lookup: publicOnlyLookup } : {})
      },
      (response) => {
        // Read errors reach whoever reads the body; this only keeps a stray one from becoming an uncaught exception.
        response.on("error", () => undefined);
        resolve(response);
      }
    );
    request.on("error", reject);
  });
}

async function readCapped(response: IncomingMessage): Promise<Uint8Array<ArrayBuffer>> {
  const tooLarge = () => new ImageRefused(`Image is too large. Max allowed is ${config.MAX_IMAGE_BYTES.toLocaleString()} bytes.`);
  if (Number(response.headers["content-length"] ?? 0) > config.MAX_IMAGE_BYTES) {
    response.destroy();
    throw tooLarge();
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > config.MAX_IMAGE_BYTES) {
      response.destroy();
      throw tooLarge();
    }
    chunks.push(chunk);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

async function resolveTelegramFileUrl(value: string): Promise<string> {
  const fileId = value.slice("telegram:".length);
  const response = await fetch(
    `https://api.telegram.org/bot${encodeURIComponent(config.TELEGRAM_BOT_TOKEN)}/getFile?file_id=${encodeURIComponent(fileId)}`,
    { signal: AbortSignal.timeout(config.IMAGE_DOWNLOAD_TIMEOUT_MS) }
  );
  const body = (await response.json().catch(() => ({}))) as {
    ok?: boolean;
    result?: { file_path?: string };
    description?: string;
  };
  if (!response.ok || !body.ok || !body.result?.file_path) {
    throw new Error(body.description ?? `Could not resolve Telegram image: ${response.status} ${response.statusText}`);
  }
  return `https://api.telegram.org/file/bot${config.TELEGRAM_BOT_TOKEN}/${body.result.file_path}`;
}

function describe(error: unknown): string {
  if (error instanceof DownloadTimedOut || (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))) {
    return `it took longer than ${Math.round(config.IMAGE_DOWNLOAD_TIMEOUT_MS / 1000)} seconds.`;
  }
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? `: ${error.cause.message}` : "";
  return `${error.message}${cause}`;
}

function extensionFor(contentType: string): string {
  if (contentType.includes("png")) return ".png";
  if (contentType.includes("jpeg") || contentType.includes("jpg")) return ".jpg";
  if (contentType.includes("gif")) return ".gif";
  if (contentType.includes("webp")) return ".webp";
  return "";
}
