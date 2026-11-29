/**
 * Tool registry + MCP (Model Context Protocol) stdio client.
 *
 * MCP servers are declared in ~/.haven/mcp.json (or HAVEN_MCP_CONFIG) in the
 * common Cursor-compatible shape:
 *   { "mcpServers": { "files": { "command": "...", "args": [], "env": {} } } }
 *
 * Tools are exposed to the chat endpoint as JSON-schema functions. The model's
 * tool-call output is executed here and the results are fed back for a final
 * answer, so callers get an OpenAI-compatible response without running their
 * own agent loop.
 */

import { spawn, ChildProcess } from 'child_process';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { createLogger } from '../utils/logger.js';

export interface ToolDefinition {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  source: 'mcp' | 'builtin';
  server?: string;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  result?: unknown;
  error?: string;
}

type RPCPending = {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

class MCPConnection {
  private child: ChildProcess;
  private pending = new Map<number, RPCPending>();
  private nextId = 1;
  private buffer = '';
  private connected = false;

  constructor(
    readonly serverName: string,
    command: string,
    args: string[] = [],
    env: Record<string, string> = {},
    cwd?: string,
  ) {
    this.child = spawn(command, args, {
      env: { ...process.env, ...env },
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.child.stdout?.on('data', (chunk: Buffer) => this.onData(chunk.toString()));
    this.child.stderr?.on('data', (chunk: Buffer) => {
      this.logger.debug({ server: serverName }, chunk.toString().trim());
    });
    this.child.on('exit', (code) => {
      this.connected = false;
      const error = new Error(`MCP server '${serverName}' exited (code ${code})`);
      for (const [, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(error);
      }
      this.pending.clear();
    });
    this.child.on('error', (error) => {
      this.connected = false;
      for (const [, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(error);
      }
      this.pending.clear();
    });
  }

  private logger = createLogger('MCP');

  private onData(text: string): void {
    this.buffer += text;
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() || '';

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const message = JSON.parse(line);
        if (message.id !== undefined && this.pending.has(message.id)) {
          const pending = this.pending.get(message.id)!;
          this.pending.delete(message.id);
          clearTimeout(pending.timer);
          if (message.error) pending.reject(new Error(message.error.message || 'MCP error'));
          else pending.resolve(message.result);
        }
      } catch {
        // Ignore malformed notifications.
      }
    }
  }

  request(method: string, params: unknown = {}, timeoutMs = 30000): Promise<any> {
    if (!this.child.stdin || this.child.exitCode !== null) {
      return Promise.reject(new Error(`MCP server '${this.serverName}' is not running`));
    }

    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request '${method}' timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin!.write(payload, (error) => {
        if (error) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(error);
        }
      });
    });
  }

  async connect(): Promise<void> {
    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'haven-llm-studio', version: '0.1.0' },
    });
    this.child.stdin?.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    }) + '\n');
    this.connected = true;
  }

  async listTools(): Promise<ToolDefinition[]> {
    const result = await this.request('tools/list', {});
    const tools = Array.isArray(result?.tools) ? result.tools : [];
    return tools.map((tool: any) => ({
      name: `${this.serverName}_${tool.name}`,
      description: tool.description,
      inputSchema: tool.inputSchema,
      source: 'mcp',
      server: this.serverName,
    }));
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const originalName = name.startsWith(`${this.serverName}_`)
      ? name.slice(this.serverName.length + 1)
      : name;
    const result = await this.request('tools/call', { name: originalName, arguments: args });
    if (result?.isError) {
      const text = (result.content || []).map((c: any) => c.text || '').join('\n');
      throw new Error(text || 'MCP tool reported an error');
    }
    if (Array.isArray(result?.content)) {
      const text = result.content
        .filter((c: any) => c.type === 'text')
        .map((c: any) => c.text)
        .join('\n');
      return text || result;
    }
    return result;
  }

  close(): void {
    if (this.child.exitCode === null) this.child.kill();
  }
}

export class ToolService {
  private connections: MCPConnection[] = [];
  private builtins = new Map<string, ToolDefinition & { handler: (args: Record<string, unknown>) => Promise<unknown> }>();
  private logger = createLogger('Tools');
  private loaded = false;

  registerBuiltin(
    name: string,
    description: string,
    inputSchema: Record<string, unknown>,
    handler: (args: Record<string, unknown>) => Promise<unknown>,
  ): void {
    this.builtins.set(name, { name, description, inputSchema, source: 'builtin', handler });
  }

  async initialize(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;

    const configPath = process.env.HAVEN_MCP_CONFIG
      || join(process.env.HOME || '.', '.haven', 'mcp.json');

    if (!existsSync(configPath)) {
      this.logger.info({ configPath }, 'No MCP config found');
      return;
    }

    let config: Record<string, any>;
    try {
      config = JSON.parse(readFileSync(configPath, 'utf-8'));
    } catch (error: any) {
      this.logger.error({ configPath, error: error.message }, 'Invalid MCP config');
      return;
    }

    const servers = config.mcpServers || config;
    for (const [name, definition] of Object.entries<any>(servers)) {
      if (!definition || !definition.command) continue;
      try {
        const connection = new MCPConnection(
          name,
          definition.command,
          definition.args || [],
          definition.env || {},
          definition.cwd,
        );
        await connection.connect();
        this.connections.push(connection);
        const tools = await connection.listTools();
        this.logger.info({ server: name, tools: tools.length }, 'MCP server connected');
      } catch (error: any) {
        this.logger.warn({ server: name, error: error.message }, 'MCP server failed to connect');
      }
    }
  }

  private cachedTools: ToolDefinition[] = [];

  listTools(): ToolDefinition[] {
    return this.cachedTools;
  }

  getTools(): ToolDefinition[] {
    return this.cachedTools;
  }

  async refreshTools(): Promise<ToolDefinition[]> {
    await this.initialize();
    const tools: ToolDefinition[] = [];
    for (const tool of this.builtins.values()) {
      const { handler: _handler, ...definition } = tool;
      tools.push(definition);
    }
    for (const connection of this.connections) {
      try {
        tools.push(...await connection.listTools());
      } catch (error: any) {
        this.logger.warn({ server: connection.serverName, error: error.message }, 'Could not list tools');
      }
    }
    this.cachedTools = tools;
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const builtin = this.builtins.get(name);
    if (builtin) return builtin.handler(args);

    for (const connection of this.connections) {
      if (name.startsWith(`${connection.serverName}_`)) {
        return connection.callTool(name, args);
      }
    }
    throw new Error(`Unknown tool: ${name}`);
  }

  shutdown(): void {
    for (const connection of this.connections) connection.close();
    this.connections = [];
  }
}
