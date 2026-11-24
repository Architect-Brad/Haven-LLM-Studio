#!/usr/bin/env node

/**
 * Haven CLI
 * Ollama-like command line interface for Haven LLM Studio
 *
 * Usage:
 *   haven serve [options]
 *   haven run <prompt...> [options]
 *   haven pull <repo> <file>
 *   haven list
 *   haven ps
 *   haven rm <name>
 *   haven chat [options]
 *
 * All client commands talk to the HTTP API. The base URL can be overridden
 * with HAVEN_SERVER_URL (default: http://127.0.0.1:1234).
 */

import { Command } from 'commander';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';

const DEFAULT_SERVER_URL = 'http://127.0.0.1:1234';

// ── HTTP helpers ────────────────────────────────────────────────

function getServerUrl(): string {
  return (process.env.HAVEN_SERVER_URL || DEFAULT_SERVER_URL).replace(/\/+$/, '');
}

function apiUrl(endpoint: string): string {
  return `${getServerUrl()}/${endpoint.replace(/^\/+/, '')}`;
}

function unreachableError(): Error {
  return new Error(
    `Cannot reach Haven server at ${getServerUrl()}. Start it with 'haven serve' (or set HAVEN_SERVER_URL).`
  );
}

async function request(endpoint: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(apiUrl(endpoint), init);
  } catch (error: any) {
    if (error instanceof TypeError || error?.cause?.code === 'ECONNREFUSED') {
      throw unreachableError();
    }
    throw error;
  }
}

async function errorBody(response: Response): Promise<string> {
  try {
    const body: any = await response.json();
    if (typeof body?.error === 'string') return body.error;
    if (typeof body?.error?.message === 'string') return body.error.message;
    if (typeof body?.message === 'string') return body.message;
    return JSON.stringify(body);
  } catch {
    return `HTTP ${response.status} ${response.statusText}`;
  }
}

/** Wrap an async command so failures print one clear line instead of a stack. */
function withErrors(fn: (...args: any[]) => Promise<void> | void): (...args: any[]) => Promise<void> {
  return async (...args: any[]) => {
    try {
      await fn(...args);
    } catch (error: any) {
      console.error(`❌ ${error?.message || String(error)}`);
      process.exitCode = 1;
    }
  };
}

function formatSize(bytes: unknown): string {
  const value = typeof bytes === 'number' ? bytes : Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return 'unknown';
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${value} B`;
}

function printRow(columns: string[], widths: number[]): void {
  console.log(columns.map((column, i) => column.padEnd(widths[i])).join('  ').trimEnd());
}

/** Parse an OpenAI-style SSE stream, printing tokens as they arrive. */
async function consumeStream(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;

      let parsed: any;
      try {
        parsed = JSON.parse(payload);
      } catch {
        continue; // Ignore malformed/partial events.
      }
      if (parsed?.error) {
        const message = typeof parsed.error === 'string'
          ? parsed.error
          : parsed.error.message || 'stream error';
        throw new Error(message);
      }
      const token = parsed?.choices?.[0]?.delta?.content || parsed?.choices?.[0]?.text || '';
      if (token) {
        process.stdout.write(token);
        text += token;
      }
    }
  }
  return text;
}

// ── Server process discovery ────────────────────────────────────

function findPackageRoot(start: string): string | null {
  let dir = start;
  while (true) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function resolveServerEntry(): string | null {
  const root = findPackageRoot(__dirname);
  const candidates = [
    path.resolve(__dirname, '..', 'server', 'index.js'), // dist/cli -> dist/server
    ...(root ? [path.join(root, 'dist', 'server', 'index.js')] : []),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  // Last resort: resolve the dist entry through Node's module resolution.
  for (const specifier of ['../server/index.js', '../../dist/server/index.js']) {
    try {
      const resolved = require.resolve(specifier);
      if (resolved.endsWith('.js') && fs.existsSync(resolved)) return resolved;
    } catch {
      // Not resolvable from this layout.
    }
  }
  return null;
}

// ── Commands ────────────────────────────────────────────────────

const program = new Command();

program
  .name('haven')
  .description('Haven LLM Studio CLI')
  .version('0.1.0');

// haven serve
program
  .command('serve')
  .description('Start the Haven inference server')
  .option('-p, --port <port>', 'Port to listen on (HAVEN_PORT)')
  .option('-H, --host <host>', 'Host to bind to (HAVEN_HOST)')
  .option('--cluster', 'Enable cluster mode')
  .action((options: { port?: string; host?: string; cluster?: boolean }) => {
    const entry = resolveServerEntry();
    if (!entry) {
      console.error("❌ Server build not found. Run 'npm run build:server' first.");
      process.exitCode = 1;
      return;
    }

    const port = options.port || process.env.HAVEN_PORT || '1234';
    const host = options.host || process.env.HAVEN_HOST || '127.0.0.1';
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HAVEN_PORT: port,
      HAVEN_HOST: host,
    };
    if (options.cluster) env.HAVEN_CLUSTER = 'true';

    console.log(`🚀 Starting Haven server from ${entry} on http://${host}:${port}`);
    const child = spawn(process.execPath, [entry], { stdio: 'inherit', env });

    let stopping = false;
    const stop = (signal: NodeJS.Signals) => {
      if (stopping) return;
      stopping = true;
      if (!child.killed) child.kill(signal);
    };
    const onSigint = () => stop('SIGINT');
    const onSigterm = () => stop('SIGTERM');
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);

    child.on('error', (error) => {
      console.error(`❌ Failed to start the server: ${error.message}`);
      process.removeListener('SIGINT', onSigint);
      process.removeListener('SIGTERM', onSigterm);
      process.exitCode = 1;
    });
    child.on('exit', (code, signal) => {
      process.removeListener('SIGINT', onSigint);
      process.removeListener('SIGTERM', onSigterm);
      if (signal) console.log(`\n🛑 Server stopped (${signal})`);
      process.exitCode = signal ? 0 : code ?? 0;
    });
  });

// haven run
program
  .command('run <prompt...>')
  .description('Generate a completion from the running server')
  .option('-t, --temperature <temp>', 'Sampling temperature', '0.8')
  .option('-m, --max-tokens <tokens>', 'Max tokens to generate', '256')
  .option('--model <model>', 'Model to use')
  .option('--stream', 'Stream tokens as they are generated')
  .action(withErrors(async (promptArgs: string[], options: any) => {
    const prompt = promptArgs.join(' ').trim();
    if (!prompt) throw new Error('A prompt is required: haven run "your prompt"');

    const maxTokens = Number.parseInt(options.maxTokens, 10);
    if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
      throw new Error(`Invalid --max-tokens value: ${options.maxTokens}`);
    }
    const temperature = Number.parseFloat(options.temperature);
    if (!Number.isFinite(temperature)) {
      throw new Error(`Invalid --temperature value: ${options.temperature}`);
    }

    const body: Record<string, unknown> = {
      prompt,
      max_tokens: maxTokens,
      temperature,
      stream: !!options.stream,
    };
    if (options.model) body.model = options.model;

    const response = await request('/v1/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(await errorBody(response));

    if (options.stream) {
      await consumeStream(response);
      process.stdout.write('\n');
      return;
    }

    const result: any = await response.json();
    const text = result?.choices?.[0]?.text ?? result?.choices?.[0]?.message?.content ?? '';
    console.log(text || '(no completion returned)');
  }));

// haven pull
program
  .command('pull <repo> <file>')
  .description('Download a model file from HuggingFace via the server')
  .action(withErrors(async (repo: string, file: string) => {
    const response = await request('/api/models/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo_id: repo, filename: file }),
    });
    if (!response.ok) throw new Error(await errorBody(response));

    const contentType = response.headers.get('content-type') || '';
    let failed = false;

    const report = (event: any): void => {
      if (!event || typeof event !== 'object') return;
      const status = typeof event.status === 'string' ? event.status : '';
      const percent = typeof event.percent === 'number' ? event.percent : undefined;
      const detail = typeof event.message === 'string'
        ? event.message
        : (typeof event.error === 'string' ? event.error : '');
      if (status || percent !== undefined) {
        const progress = percent !== undefined ? ` (${percent.toFixed(1)}%)` : '';
        process.stdout.write(`\r  ${status || 'downloading'}${progress}${detail ? ` — ${detail}` : ''}   `);
      }
      if (event.error || event.success === false || /fail|error/i.test(status)) failed = true;
    };

    if (contentType.includes('text/event-stream')) {
      const reader = response.body?.getReader();
      if (!reader) throw new Error('Server returned an empty download stream');
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const payload = trimmed.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            report(JSON.parse(payload));
          } catch {
            // Ignore non-JSON events.
          }
        }
      }
    } else {
      const text = await response.text();
      if (text.trim()) {
        try {
          report(JSON.parse(text));
        } catch {
          console.log(text.trim());
        }
      }
    }

    process.stdout.write('\n');
    if (failed) {
      throw new Error(`Download of ${repo}:${file} failed`);
    }
    console.log(`✅ Download complete: ${repo}:${file}`);
  }));

// haven list
program
  .command('list')
  .alias('ls')
  .description('List downloaded models')
  .action(withErrors(async () => {
    const response = await request('/api/models');
    if (!response.ok) throw new Error(await errorBody(response));
    const result: any = await response.json();
    const models: any[] = Array.isArray(result?.data) ? result.data : [];

    if (models.length === 0) {
      console.log("No models found. Use 'haven pull <repo> <file>' to download one.");
      return;
    }

    const widths = [34, 10, 8, 8];
    printRow(['NAME', 'SIZE', 'TYPE', 'LOADED'], widths);
    console.log('─'.repeat(66));
    for (const model of models) {
      printRow([
        String(model.name ?? ''),
        formatSize(model.size),
        String(model.type ?? ''),
        model.loaded ? 'yes' : 'no',
      ], widths);
    }
  }));

// haven ps
program
  .command('ps')
  .description('List running models')
  .action(withErrors(async () => {
    const [modelsResponse, infoResponse] = await Promise.all([
      request('/api/models'),
      request('/api/info').catch(() => null),
    ]);
    if (!modelsResponse.ok) throw new Error(await errorBody(modelsResponse));

    const result: any = await modelsResponse.json();
    const models: any[] = Array.isArray(result?.data) ? result.data : [];
    const loaded = models.filter(model => model.loaded);

    let info: any = null;
    if (infoResponse?.ok) {
      try {
        info = await infoResponse.json();
      } catch {
        // /api/info is optional decoration.
      }
    }

    if (loaded.length === 0) {
      if (info?.modelLoaded) {
        console.log('A model is loaded, but /api/models has no details for it.');
      } else {
        console.log('No models running.');
      }
    } else {
      const widths = [34, 10, 8];
      printRow(['NAME', 'SIZE', 'TYPE'], widths);
      console.log('─'.repeat(58));
      for (const model of loaded) {
        printRow([
          String(model.name ?? ''),
          formatSize(model.size),
          String(model.type ?? ''),
        ], widths);
      }
    }
    console.log(`\nModel loaded (via /api/info): ${info?.modelLoaded ? 'yes' : 'no'}`);
  }));

// haven rm
program
  .command('rm <name>')
  .description('Remove a model from the server')
  .action(withErrors(async (name: string) => {
    const response = await request(`/api/models/${encodeURIComponent(name)}`, { method: 'DELETE' });
    if (response.status === 404) {
      const isJson = (response.headers.get('content-type') || '').includes('json');
      const detail = await errorBody(response);
      if (isJson && /not found/i.test(detail)) {
        throw new Error(`Model '${name}' not found on the server.`);
      }
      throw new Error(
        `This server does not support model removal (DELETE /api/models/:name returned 404).`
      );
    }
    if (!response.ok) throw new Error(await errorBody(response));
    console.log(`🗑️  Removed ${name}`);
  }));

// haven chat
program
  .command('chat')
  .description('Open the interactive chat UI')
  .option('-m, --model <model>', 'Model to use in the chat')
  .option('--url <url>', 'Server base URL')
  .action(withErrors(async (options: any) => {
    if (options.model) process.env.HAVEN_MODEL = options.model;
    if (options.url) process.env.HAVEN_SERVER_URL = options.url;

    // Compiled: dist/cli -> dist/tui/index.js. Source (tsx): src/cli -> src/tui/index.tsx.
    const candidates = [
      path.resolve(__dirname, '..', 'tui', 'index.js'),
      path.resolve(__dirname, '..', 'tui', 'index.tsx'),
    ];
    const entry = candidates.find(candidate => fs.existsSync(candidate));
    if (!entry) {
      throw new Error('Chat UI is not available. Build the project or run the CLI via tsx.');
    }
    try {
      await import(pathToFileURL(entry).href);
    } catch (error: any) {
      // tsx may expose .tsx through require even when dynamic import cannot load it.
      if (error?.code === 'ERR_UNKNOWN_FILE_EXTENSION' || error?.code === 'ERR_REQUIRE_ESM') {
        require(entry);
        return;
      }
      throw error;
    }
  }));

program.parseAsync(process.argv).catch((error: any) => {
  console.error(`❌ ${error?.message || String(error)}`);
  process.exitCode = 1;
});
