/**
 * HuggingFace model browser and downloader.
 *
 * Downloads are atomic (written to a .part file and renamed on success),
 * cancellable via AbortSignal, follow redirects safely, and honour HF_TOKEN.
 */

import { createWriteStream, renameSync, unlinkSync, existsSync } from 'fs';
import { pipeline } from 'stream/promises';
import { Transform } from 'stream';
import https from 'https';
import http from 'http';
import { URL } from 'url';

const HF_BASE_URL = 'https://huggingface.co';
const MAX_REDIRECTS = 5;

export interface DownloadProgress {
  percent: number;
  transferred: number;
  total: number;
  speedMbps: number;
  etaSeconds: number;
}

export function validateRepoId(repoId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(repoId)) {
    throw new Error('Invalid repo_id: expected "owner/model"');
  }
}

export function validateFilename(filename: string): void {
  if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
    throw new Error('Invalid filename');
  }
}

function authHeaders(): Record<string, string> {
  const token = process.env.HF_TOKEN || process.env.HAVEN_HF_TOKEN;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function request(
  url: string,
  options: { headers?: Record<string, string>; signal?: AbortSignal } = {},
  redirects = 0,
): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const client = parsed.protocol === 'https:' ? https : http;

    const abort = () => {
      requestInstance.destroy(new Error('Download aborted'));
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    const cleanup = () => options.signal?.removeEventListener('abort', abort);

    const requestInstance = client.get(url, { headers: { ...authHeaders(), ...options.headers } }, (res) => {
      const status = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        res.resume(); // drain so the socket can be reused
        if (redirects >= MAX_REDIRECTS) {
          cleanup();
          reject(new Error('Too many redirects'));
          return;
        }
        const next = new URL(res.headers.location, url).toString();
        cleanup();
        request(next, options, redirects + 1).then(resolve, reject);
        return;
      }

      if (status !== 200 && status !== 206) {
        res.resume();
        cleanup();
        reject(new Error(`Download failed: ${status} ${res.statusMessage || ''} for ${url}`));
        return;
      }

      cleanup();
      resolve(res);
    });

    requestInstance.on('error', (error) => {
      cleanup();
      reject(error);
    });
  });
}

async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await request(url, { signal });
  let body = '';
  for await (const chunk of res) body += chunk.toString();
  try {
    return JSON.parse(body) as T;
  } catch (error) {
    throw new Error(`Invalid JSON from HuggingFace: ${error instanceof Error ? error.message : error}`);
  }
}

/**
 * Download a model file from HuggingFace with progress and cancellation.
 */
export async function downloadFile(
  repoId: string,
  filename: string,
  destination: string,
  onProgress?: (progress: DownloadProgress) => void,
  signal?: AbortSignal,
): Promise<void> {
  validateRepoId(repoId);
  validateFilename(filename);

  const url = `${HF_BASE_URL}/${repoId}/resolve/main/${encodeURIComponent(filename)}`;
  const response = await request(url, { signal });
  const total = parseInt(response.headers['content-length'] || '0', 10);

  let transferred = 0;
  let lastReport = 0;
  let lastBytes = 0;

  const progressStream = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      transferred += chunk.length;
      const now = Date.now();
      if (onProgress && now - lastReport >= 250) {
        const elapsed = Math.max(1, now - lastReport);
        const speed = ((transferred - lastBytes) / elapsed) * 1000;
        onProgress({
          percent: total > 0 ? Math.round((transferred / total) * 10000) / 100 : 0,
          transferred,
          total,
          speedMbps: Math.round((speed / 1024 / 1024) * 100) / 100,
          etaSeconds: speed > 0 && total > 0 ? Math.round((total - transferred) / speed) : 0,
        });
        lastReport = now;
        lastBytes = transferred;
      }
      callback(null, chunk);
    },
  });

  const temp = `${destination}.part`;
  if (existsSync(temp)) unlinkSync(temp);

  try {
    await pipeline(response, progressStream, createWriteStream(temp));
    if (signal?.aborted) throw new Error('Download aborted');
    renameSync(temp, destination);
    onProgress?.({
      percent: 100, transferred, total, speedMbps: 0, etaSeconds: 0,
    });
  } catch (error) {
    if (existsSync(temp)) {
      try { unlinkSync(temp); } catch { /* best effort */ }
    }
    throw error;
  }
}

/** List files in a HuggingFace repo. */
export async function listRepoFiles(repoId: string, signal?: AbortSignal): Promise<any[]> {
  validateRepoId(repoId);
  const data = await fetchJson<{ siblings?: any[] }>(
    `${HF_BASE_URL}/api/models/${encodeURIComponent(repoId)}`, signal,
  );
  return data.siblings || [];
}

/** Search HuggingFace for GGUF models. */
export async function searchGGUFModels(
  query: string,
  limit = 20,
  signal?: AbortSignal,
): Promise<any[]> {
  const url = `${HF_BASE_URL}/api/models?search=${encodeURIComponent(query + ' gguf')}`
    + `&limit=${limit}&sort=downloads&direction=-1`;
  const data = await fetchJson<any[]>(url, signal);
  return Array.isArray(data) ? data : [];
}

/** Get model info from HuggingFace. */
export async function getModelInfo(repoId: string, signal?: AbortSignal): Promise<any> {
  validateRepoId(repoId);
  return fetchJson(`${HF_BASE_URL}/api/models/${encodeURIComponent(repoId)}`, signal);
}
