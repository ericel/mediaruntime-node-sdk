import { setTimeout as delay } from "node:timers/promises";
import { basename, extname, resolve } from "node:path";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  MediaRuntimeApiError,
  MediaRuntimeConnectionError,
  MediaRuntimeTimeoutError,
  ValidationError,
} from "./errors.js";
import type { Source, UploadFileResult, UploadTarget } from "./types.js";
import type { Transport } from "./transport.js";

interface UploadFileOptions {
  contentType?: string;
  signal?: AbortSignal;
  securityInspection?: boolean;
}

const CONTENT_TYPES: Record<string, string> = {
  ".aac": "audio/aac",
  ".avif": "image/avif",
  ".avi": "video/x-msvideo",
  ".flac": "audio/flac",
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".m4a": "audio/mp4",
  ".mkv": "video/x-matroska",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".png": "image/png",
  ".srt": "application/x-subrip",
  ".wav": "audio/wav",
  ".webm": "video/webm",
  ".webp": "image/webp",
  ".vtt": "text/vtt",
};

function inferContentType(path: string): string {
  return CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

function parseUploadTarget(value: unknown): UploadTarget {
  const data = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const rawHeaders =
    data.upload_headers && typeof data.upload_headers === "object"
      ? (data.upload_headers as Record<string, unknown>)
      : {};
  const uploadHeaders = Object.fromEntries(
    Object.entries(rawHeaders).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  if (data.scan_required !== undefined && typeof data.scan_required !== "boolean") {
    throw new MediaRuntimeApiError("Invalid upload scanning policy", { status: 502 });
  }
  if (data.scan_required && (!Number.isSafeInteger(data.max_bytes) || Number(data.max_bytes) <= 0)) {
    throw new MediaRuntimeApiError("Invalid scanned upload size limit", { status: 502 });
  }
  return {
    ...(data.scan_required ? { scanRequired: true, maxBytes: Number(data.max_bytes) } : {}),
    uploadUrl: String(data.upload_url ?? ""),
    fileUri: String(data.file_uri ?? ""),
    uploadHeaders,
  };
}

async function uploadResponseError(response: Response): Promise<MediaRuntimeApiError> {
  const body = await response.text();
  return new MediaRuntimeApiError(
    body || `Signed upload failed with status ${response.status}`,
    { status: response.status, details: body, headers: response.headers },
  );
}

const POLICY_TTL_MS = 300_000;
const SCANNED = /^gs:\/\/[^/]+\/scanned\//;
const QUARANTINED = /^gs:\/\/[^/]+\/incoming\//;
// Owned inputs written by older upload flows; they must be copied into quarantine.
const LEGACY_UPLOAD = /^gs:\/\/[^/]+\/(?:uploads|db-accounts\/[^/]+\/uploads)\//;

export class UploadsClient {
  readonly #transport: Transport;
  #policy?: { scanRequired: Promise<boolean>; expiresAt: number };

  constructor(transport: Transport) {
    this.#transport = transport;
  }

  /** Whether this account may submit only malware-scanned sources. Cached briefly. */
  async scanRequired(signal?: AbortSignal): Promise<boolean> {
    if (!this.#policy || this.#policy.expiresAt <= Date.now()) {
      const scanRequired = this.#transport
        .request<Record<string, unknown>>({ method: "GET", path: "/uploads/policy", retry: "safe", signal })
        .then(
          (policy) => {
            if (typeof policy?.scan_required !== "boolean") {
              throw new MediaRuntimeApiError("Invalid upload scanning policy", { status: 502 });
            }
            return policy.scan_required;
          },
          (error: unknown) => {
            // Gateways released before upload scanning have no policy endpoint.
            if (error instanceof MediaRuntimeApiError && error.status === 404) return false;
            throw error;
          },
        );
      this.#policy = { scanRequired, expiresAt: Date.now() + POLICY_TTL_MS };
    }
    const policy = this.#policy;
    try {
      return await policy.scanRequired;
    } catch (error) {
      if (this.#policy === policy) this.#policy = undefined;
      throw error;
    }
  }

  /** Copy an HTTP(S) or older owned input into private quarantine and wait until it is clean. */
  async importSource(source: string, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<string> {
    const value = await this.#transport.request<Record<string, unknown>>({
      method: "POST", path: "/uploads/import", body: { source }, retry: "never", signal: options.signal,
    });
    if (typeof value?.file_uri !== "string" || !QUARANTINED.test(value.file_uri)) {
      throw new MediaRuntimeApiError("Source import did not return a private upload", { status: 502 });
    }
    return this.waitForScan(value.file_uri, options);
  }

  /** Return a source the API will accept: scanned when the account requires it. */
  async admitSource(source: string, signal?: AbortSignal): Promise<string> {
    if (SCANNED.test(source) || !(await this.scanRequired(signal))) return source;
    if (QUARANTINED.test(source)) return this.waitForScan(source, { signal });
    if (/^https?:\/\//i.test(source) || LEGACY_UPLOAD.test(source)) return this.importSource(source, { signal });
    // Remaining gs:// objects (for example first-party Sandbox examples) are decided by the API.
    return source;
  }

  async createTarget(
    filename: string,
    contentType = "application/octet-stream",
    signal?: AbortSignal,
    securityInspection = false,
  ): Promise<UploadTarget> {
    if (!filename.trim()) {
      throw new ValidationError("filename must not be empty", { status: 400, field: "filename" });
    }
    const value = await this.#transport.request<unknown>({
      method: "POST",
      path: "/upload-url",
      body: { filename, content_type: contentType, ...(securityInspection ? { security_inspection: true } : {}) },
      retry: "never",
      signal,
    });
    return parseUploadTarget(value);
  }

  async uploadFile(path: string, options: UploadFileOptions = {}): Promise<UploadFileResult> {
    const absolutePath = resolve(path);
    const info = await stat(absolutePath);
    if (!info.isFile()) {
      throw new ValidationError(`Source is not a regular file: ${absolutePath}`, {
        status: 400,
        field: "source",
      });
    }
    const filename = basename(absolutePath);
    const contentType = options.contentType ?? inferContentType(absolutePath);
    // The API supplies the signed destination and any storage-provider-specific headers.
    const target = await this.createTarget(filename, contentType, options.signal, options.securityInspection);
    if (target.maxBytes !== undefined && info.size > target.maxBytes) {
      throw new ValidationError("File exceeds the upload size limit", { status: 413, code: "input_size_limit" });
    }
    await this.putFile(target, absolutePath, info.size, options.signal);
    const fileUri = target.scanRequired
      ? await this.waitForScan(target.fileUri, { signal: options.signal }) : target.fileUri;
    // Never return a pending quarantine URI as a usable source.
    return { ...target, fileUri, filename, contentType };
  }

  async waitForScan(source: string, options: { signal?: AbortSignal; timeoutMs?: number; pollIntervalMs?: number } = {}): Promise<string> {
    const timeoutMs = options.timeoutMs ?? 600_000;
    const pollIntervalMs = options.pollIntervalMs ?? 5_000;
    if (!source.startsWith("gs://") || !Number.isFinite(timeoutMs) || timeoutMs <= 0
        || !Number.isFinite(pollIntervalMs) || pollIntervalMs < 0) {
      throw new ValidationError("Invalid upload scan wait options", { status: 400 });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new MediaRuntimeTimeoutError(
      "Upload scanning timed out; the file remains private", timeoutMs)), timeoutMs);
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    try {
      while (true) {
        signal.throwIfAborted();
        let result: Record<string, unknown>;
        try {
          result = await this.#transport.request<Record<string, unknown>>({
            method: "GET", path: "/uploads/status", query: { source }, signal, retry: "safe",
          });
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof MediaRuntimeApiError) || (error.status !== 429 && error.status < 500)) throw error;
          await delay(pollIntervalMs, undefined, { signal });
          continue;
        }
        signal.throwIfAborted();
        if (result.status === "clean" && typeof result.file_uri === "string" && result.file_uri.startsWith("gs://")) return result.file_uri;
        if (result.status === "blocked") throw new ValidationError("Upload was not cleared for processing", {
          status: 422, code: "upload_blocked", details: { reason: result.reason },
        });
        if (result.status !== "pending") throw new MediaRuntimeApiError("Invalid upload scan response", { status: 502 });
        await delay(pollIntervalMs, undefined, { signal });
      }
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async resolveSource(source: Source, signal?: AbortSignal, securityInspection = false): Promise<string> {
    // Hosted sources pass through; local paths upload and become private canonical URIs.
    // Paid inspection scans its own isolated copy; every other job needs a cleared source.
    const admit = (value: string) => (securityInspection ? value : this.admitSource(value, signal));
    if (source instanceof URL) {
      if (source.protocol === "http:" || source.protocol === "https:" || source.protocol === "gs:") {
        return admit(source.toString());
      }
      if (source.protocol === "file:") {
        return (await this.uploadFile(fileURLToPath(source), { signal, securityInspection })).fileUri;
      }
      throw new ValidationError(`Unsupported source protocol: ${source.protocol}`, {
        status: 400,
        field: "source",
      });
    }

    const value = String(source).trim();
    if (!value) {
      throw new ValidationError("source must not be empty", { status: 400, field: "source" });
    }
    if (/^(https?:\/\/|gs:\/\/)/i.test(value)) return admit(value);
    if (/^file:\/\//i.test(value)) {
      return (await this.uploadFile(fileURLToPath(new URL(value)), { signal, securityInspection })).fileUri;
    }
    return (await this.uploadFile(value, { signal, securityInspection })).fileUri;
  }

  private async putFile(
    target: UploadTarget,
    absolutePath: string,
    size: number,
    signal?: AbortSignal,
  ): Promise<void> {
    // Signed uploads contain storage headers only and never carry the MediaRuntime API key.
    const headers = new Headers(target.uploadHeaders);
    if (!headers.has("Content-Length")) headers.set("Content-Length", String(size));
    const nodeStream = createReadStream(absolutePath);
    const body = Readable.toWeb(nodeStream);
    const init = {
      method: "PUT",
      headers,
      body,
      duplex: "half",
      signal,
      redirect: "follow",
    } as RequestInit & { duplex: "half" };
    let response: Response;
    try {
      response = await this.#transport.fetch(target.uploadUrl, init);
    } catch (error) {
      nodeStream.destroy();
      if (signal?.aborted) throw signal.reason ?? error;
      throw new MediaRuntimeConnectionError("Could not upload the local source", {
        cause: error,
      });
    }
    if (!response.ok) throw await uploadResponseError(response);
  }
}
