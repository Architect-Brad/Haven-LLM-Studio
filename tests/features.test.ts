import { describe, it, expect } from 'vitest';
import { writeFileSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readGGUFMetadata, isGGUF } from '../src/server/utils/gguf.js';
import { renderChatTemplate } from '../src/server/utils/chat-template.js';
import { parseToolCalls, buildToolInstructions } from '../src/server/utils/tool-calls.js';
import { validateRepoId, validateFilename } from '../src/server/utils/huggingface.js';
import { ToolService } from '../src/server/services/tool.service.js';

/** Build a tiny synthetic GGUF v3 file with a few metadata keys. */
function makeGGUF(path: string, values: Array<[string, string]>) {
  const parts: Buffer[] = [];
  parts.push(Buffer.from('GGUF'));
  const version = Buffer.alloc(4);
  version.writeUInt32LE(3);
  parts.push(version);
  const tensors = Buffer.alloc(8);
  parts.push(tensors);

  const kvCount = Buffer.alloc(8);
  kvCount.writeBigUInt64LE(BigInt(values.length));
  parts.push(kvCount);

  for (const [key, value] of values) {
    const keyBytes = Buffer.from(key, 'utf-8');
    const keyLen = Buffer.alloc(8);
    keyLen.writeBigUInt64LE(BigInt(keyBytes.length));
    parts.push(keyLen, keyBytes);

    const type = Buffer.alloc(4);
    type.writeUInt32LE(8); // STRING
    parts.push(type);

    const valueBytes = Buffer.from(value, 'utf-8');
    const valueLen = Buffer.alloc(8);
    valueLen.writeBigUInt64LE(BigInt(valueBytes.length));
    parts.push(valueLen, valueBytes);
  }

  writeFileSync(path, Buffer.concat(parts));
}

describe('GGUF metadata reader', () => {
  const dir = mkdtempSync(join(tmpdir(), 'haven-gguf-'));
  const path = join(dir, 'test.gguf');

  it('parses chat template, architecture and tokens from metadata', () => {
    makeGGUF(path, [
      ['general.architecture', 'llama'],
      ['general.name', 'Test Model'],
      ['tokenizer.chat_template', '{{ bos_token }}{{ messages[0].content }}'],
      ['tokenizer.bos_token', '<s>'],
    ]);
    expect(isGGUF(path)).toBe(true);
    const metadata = readGGUFMetadata(path);
    expect(metadata.architecture).toBe('llama');
    expect(metadata.name).toBe('Test Model');
    expect(metadata.chatTemplate).toBe('{{ bos_token }}{{ messages[0].content }}');
    expect(metadata.bosToken).toBe('<s>');
  });

  it('rejects non-GGUF files', () => {
    const other = join(dir, 'other.bin');
    writeFileSync(other, 'not a model');
    expect(isGGUF(other)).toBe(false);
    expect(() => readGGUFMetadata(other)).toThrow();
  });

  it('cleans up', () => rmSync(dir, { recursive: true, force: true }));
});

describe('Chat template renderer', () => {
  it('renders Llama-3 templates including system slicing', () => {
    const template = `{{- bos_token }}
{%- if messages[0]['role'] == 'system' %}
{{- '<|system|>' + messages[0]['content'] }}
{%- set rest = messages[1:] %}
{%- else %}
{%- set rest = messages %}
{%- endif %}
{%- for message in rest %}
{{- '<|user|>' + message['content'] }}
{%- endfor %}
{%- if add_generation_prompt %}{{ '<|assistant|>' }}{% endif %}`;

    const prompt = renderChatTemplate(template, {
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Hi' },
      ],
      bosToken: '<|begin_of_text|>',
      addGenerationPrompt: true,
    });
    expect(prompt).toContain('<|begin_of_text|>');
    expect(prompt).toContain('<|system|>Be brief.');
    expect(prompt).toContain('<|user|>Hi');
    expect(prompt).toContain('<|assistant|>');
  });

  it('renders ChatML with loop variables', () => {
    const prompt = renderChatTemplate(
      `{% for message in messages %}<|{{ message.role }}|>{{ message.content }}{% if not loop.last %}\n{% endif %}{% endfor %}`,
      { messages: [{ role: 'user', content: 'A' }, { role: 'assistant', content: 'B' }] },
    );
    expect(prompt).toBe('<|user|>A\n<|assistant|>B');
  });
});

describe('Tool call parsing', () => {
  it('extracts JSON tool calls from fenced model output', () => {
    const text = '```json\n{"tool_calls":[{"name":"mcp_files_read","arguments":{"path":"a.txt"}}]}\n```';
    const calls = parseToolCalls(text, ['mcp_files_read']);
    expect(calls).toHaveLength(1);
    expect(calls[0].name).toBe('mcp_files_read');
    expect(calls[0].arguments).toEqual({ path: 'a.txt' });
  });

  it('filters unknown tools and ignores plain text', () => {
    expect(parseToolCalls('hello', ['known'])).toHaveLength(0);
    expect(parseToolCalls('{"tool_calls":[{"name":"unknown"}]}', ['known'])).toHaveLength(0);
  });

  it('builds tool instructions containing schema', () => {
    const instructions = buildToolInstructions([{
      name: 'mcp_calc',
      description: 'Calculate',
      inputSchema: { type: 'object', properties: { x: { type: 'number' } } },
    }]);
    expect(instructions).toContain('mcp_calc');
    expect(instructions).toContain('"tool_calls"');
  });
});

describe('ToolService', () => {
  it('registers built-in tools and executes them', async () => {
    const service = new ToolService();
    service.registerBuiltin('echo', 'Echo input', {
      type: 'object',
      properties: { text: { type: 'string' } },
    }, async (args) => `echo:${args.text}`);

    const tools = await service.refreshTools();
    expect(tools.some((tool) => tool.name === 'echo')).toBe(true);
    expect(await service.callTool('echo', { text: 'hello' })).toBe('echo:hello');
    await expect(service.callTool('missing', {})).rejects.toThrow('Unknown tool');
  });
});

describe('Download validation', () => {
  it('accepts valid repo ids and filenames', () => {
    expect(() => validateRepoId('org/model-Q4.gguf')).not.toThrow();
    expect(() => validateFilename('model.Q4_K_M.gguf')).not.toThrow();
  });

  it('rejects traversal and malformed identifiers', () => {
    expect(() => validateRepoId('../etc')).toThrow();
    expect(() => validateFilename('../model.gguf')).toThrow();
    expect(() => validateFilename('a/b.gguf')).toThrow();
  });
});
