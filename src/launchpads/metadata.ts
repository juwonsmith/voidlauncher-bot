import { downloadImage } from "./imageFetch.js";
import { config } from "../config.js";
import { validateImageFile } from "../imageValidation.js";
import type { Proposal } from "../types.js";

const UPLOAD_TIMEOUT_MS = 60_000;
/** No new attempt starts after this long. */
const RETRY_BUDGET_MS = 90_000;

interface PinataResponse {
  data?: {
    cid?: string;
  };
}

export async function uploadMetadataToPinata(proposal: Proposal, label: string): Promise<string> {
  if (!config.PINATA_JWT) {
    throw new Error("PINATA_JWT is required for IPFS metadata uploads.");
  }
  if (!proposal.image) {
    throw new Error("An image URL is required for launch metadata.");
  }

  console.log(`[launch:${proposal.id}] downloading/uploading ${label} image to Pinata`);
  const imageUri = await uploadFileToPinata(proposal.image, `${proposal.symbol}-${label}-image`);
  console.log(`[launch:${proposal.id}] ${label} image uploaded: ${imageUri}`);

  const metadata = {
    name: proposal.name,
    symbol: proposal.symbol,
    description: proposal.description,
    image: imageUri,
    website: proposal.website,
    telegram: proposal.telegram,
    twitter: proposal.twitter
  };

  const file = new File([JSON.stringify(metadata)], `${proposal.symbol}-${label}-metadata.json`, {
    type: "application/json"
  });
  return uploadBlobToPinata(file);
}

/** Uploads only the proposal's image (validated) and returns its IPFS gateway URL. */
export async function uploadImageToPinata(proposal: Proposal, label: string): Promise<string> {
  if (!config.PINATA_JWT) {
    throw new Error("PINATA_JWT is required for IPFS image uploads.");
  }
  if (!proposal.image) {
    throw new Error("An image URL is required for launch metadata.");
  }

  console.log(`[launch:${proposal.id}] downloading/uploading ${label} image to Pinata`);
  return uploadFileToPinata(proposal.image, `${proposal.symbol}-${label}-image`);
}

async function uploadFileToPinata(url: string, fallbackName: string): Promise<string> {
  const file = await downloadImage(url, fallbackName);
  const validatedImage = await validateImageFile(file);
  return uploadBlobToPinata(validatedImage.file);
}

async function uploadBlobToPinata(file: File): Promise<string> {
  const formData = new FormData();
  formData.append("network", "public");
  formData.append("file", file);

  const response = await retryFetch("Pinata upload request", () =>
    fetch("https://uploads.pinata.cloud/v3/files", {
      method: "POST",
      headers: { Authorization: `Bearer ${config.PINATA_JWT}` },
      body: formData,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS)
    })
  );

  const body = (await response.json().catch(() => ({}))) as PinataResponse;
  if (!response.ok || !body.data?.cid) {
    throw new Error(`Pinata upload failed: ${response.status} ${response.statusText}`);
  }

  return `https://ipfs.io/ipfs/${body.data.cid}`;
}

async function retryFetch(label: string, run: () => Promise<Response>, attempts = 5): Promise<Response> {
  const startedAt = Date.now();
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await run();
      if (response.ok || attempt === attempts || !isRetryableStatus(response.status)) return response;

      console.warn(`[retry] ${label} returned ${response.status}. Attempt ${attempt}/${attempts}`);
      lastError = new Error(`${response.status} ${response.statusText}`);
    } catch (error) {
      lastError = error;
      console.warn(`[retry] ${label} failed. Attempt ${attempt}/${attempts}: ${errorMessage(error)}`);
    }

    // Launches run one at a time, so a service that keeps hanging would hold up everyone's.
    if (Date.now() - startedAt > RETRY_BUDGET_MS) break;
    await delay(750 * attempt);
  }

  throw new Error(`${label} kept failing: ${errorMessage(lastError)}`);
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? `: ${error.cause.message}` : "";
  return `${error.message}${cause}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Puts a DexScreener listing image (a photo sent in Telegram, or a link) on IPFS as it is and returns its public URL.
 * Listing images follow DexScreener's shapes (a 3:1 banner), not the square launch image rules, so they skip those.
 */
export async function uploadListingImage(image: string, name: string): Promise<string> {
  if (!config.PINATA_JWT) throw new Error("PINATA_JWT is required to put images on IPFS.");
  return uploadBlobToPinata(await downloadImage(image, name));
}
