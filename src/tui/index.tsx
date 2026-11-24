import React from 'react';
import { createInterface } from 'readline';
import { pathToFileURL } from 'url';
import Chat from './chat.js';

// Ink 5 is ESM-only; a real dynamic import avoids Node's require(ESM)
// limitation for graphs that use top-level await (yoga-layout). Resolve the
// specifier from this module so imports work from any cwd.
const nativeImport = (specifier: string): Promise<any> => {
  const resolved = pathToFileURL(require.resolve(specifier)).href;
  return new Function('specifier', 'return import(specifier)')(resolved);
};

/** Plain-text fallback for environments where Ink cannot render. */
function startTextChat(): void {
  const apiUrl = (process.env.HAVEN_SERVER_URL || 'http://127.0.0.1:1234').replace(/\/+$/, '');
  const model = process.env.HAVEN_MODEL || 'default';
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const history: Array<{ role: 'user' | 'assistant'; content: string }> = [];

  console.log(`🤖 Haven Chat (text mode) | Model: ${model} | Ctrl+C to exit`);

  const ask = (): void => {
    if ((rl as any).closed) return;
    rl.question('> ', async (line: string) => {
      const prompt = line.trim();
      if (!prompt) {
        ask();
        return;
      }
      history.push({ role: 'user', content: prompt });
      try {
        const response = await fetch(`${apiUrl}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messages: history, model, stream: false }),
        });
        if (!response.ok) {
          const body: any = await response.json().catch(() => ({}));
          throw new Error(
            typeof body?.error === 'string' ? body.error : `HTTP ${response.status} ${response.statusText}`
          );
        }
        const data: any = await response.json();
        const answer = data?.choices?.[0]?.message?.content || data?.choices?.[0]?.text || '(empty response)';
        history.push({ role: 'assistant', content: answer });
        console.log(`Haven: ${answer}`);
      } catch (error: any) {
        const message = typeof error?.message === 'string' ? error.message : String(error);
        console.log(`❌ Error: ${message.includes('fetch failed')
          ? `Cannot reach ${apiUrl}. Start the server with 'haven serve'.`
          : message}`);
      }
      ask();
    });
  };

  rl.on('SIGINT', () => {
    rl.close();
    process.exit(0);
  });
  ask();
}

nativeImport('ink')
  .then((ink: typeof import('ink')) => {
    const { render } = ink;
    render(<Chat />);
  })
  .catch((error: any) => {
    const message = error?.message || String(error);
    console.error(`⚠️  Ink UI unavailable (${message}); falling back to text mode.`);
    startTextChat();
  });
