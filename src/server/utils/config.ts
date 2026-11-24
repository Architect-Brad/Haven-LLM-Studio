/**
 * Minimal configuration loader.
 * Reads .env and ~/.haven/config.json without adding a dotenv dependency.
 * Environment variables already set by the caller always win.
 */

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

function parseEnv(contents: string): Record<string, string> {
  const result: Record<string, string> = {};

  for (const line of contents.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;

    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      // Strip inline comments from unquoted values.
      value = value.replace(/\s+#.*$/, '');
    }

    result[match[1]] = value;
  }

  return result;
}

/**
 * Load .env and ~/.haven/config.json into process.env if not already defined.
 * Safe to call more than once.
 */
export function loadConfig(): void {
  const candidates = [join(process.cwd(), '.env')];

  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const values = parseEnv(readFileSync(file, 'utf-8'));
      for (const [key, value] of Object.entries(values)) {
        if (process.env[key] === undefined) process.env[key] = value;
      }
    } catch (error) {
      console.warn(`[Config] Could not read ${file}:`, error);
    }
  }

  const configPath = join(process.env.HOME || '.', '.haven', 'config.json');
  if (existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf-8'));
      for (const [key, raw] of Object.entries(parsed)) {
        if (process.env[key] !== undefined) continue;
        // Env values are strings; `null`/`undefined` are ignored.
        if (raw === null || raw === undefined) continue;
        process.env[key] = typeof raw === 'object' ? JSON.stringify(raw) : String(raw);
      }
    } catch (error) {
      console.warn(`[Config] Could not read ${configPath}:`, error);
    }
  }
}
