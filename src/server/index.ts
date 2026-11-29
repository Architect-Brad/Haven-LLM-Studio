/**
 * Haven LLM Studio - Server Entry Point
 * OpenAI-compatible API server for local LLM inference
 */

import express, { Express, Request, Response } from 'express';
import cors from 'cors';
import { createServer } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { InferenceService } from './services/inference.service.js';
import { ModelService } from './services/model.service.js';
import { SystemMonitor } from './services/system-monitor.service.js';
import { ClusterService } from './services/cluster.service.js';
import { createSecurityMiddleware } from './services/security.js';
import { VPANUserService } from './services/vpan-users.js';
import { VPANRequestQueue } from './services/vpan-queue.js';
import { isNativeAvailable, getLoadError, getNativeAddon } from './services/native-loader.js';
import { setupSwagger } from './utils/swagger.js';
import { loadConfig } from './utils/config.js';
import { renderChatTemplate } from './utils/chat-template.js';
import { ToolService } from './services/tool.service.js';
import { parseToolCalls, buildToolInstructions } from './utils/tool-calls.js';

// Load .env / config.json before reading any HAVEN_* settings.
loadConfig();

const PORT = process.env.HAVEN_PORT ? parseInt(process.env.HAVEN_PORT) : 1234;
const HOST = process.env.HAVEN_HOST || '127.0.0.1';

export class HavenServer {
  private app: Express;
  private inferenceService: InferenceService;
  private modelService: ModelService;
  private systemMonitor: SystemMonitor;
  private clusterService: ClusterService | null = null;
  private vpanUserService: VPANUserService;
  private vpanRequestQueue: VPANRequestQueue;
  private security: ReturnType<typeof createSecurityMiddleware>;
  private httpServer: any;
  private wss!: WebSocketServer;
  private toolService = new ToolService();

  constructor() {
    this.app = express();
    this.inferenceService = new InferenceService();
    this.modelService = new ModelService();
    this.systemMonitor = new SystemMonitor();
    this.vpanUserService = new VPANUserService();
    this.vpanRequestQueue = new VPANRequestQueue({
      maxQueueSize: parseInt(process.env.HAVEN_VPAN_QUEUE_SIZE || '100'),
      maxConcurrent: parseInt(process.env.HAVEN_VPAN_MAX_CONCURRENT || '3'),
    });

    // Initialize security middleware
    this.security = createSecurityMiddleware({
      apiKey: {
        enabled: !!process.env.HAVEN_API_KEY,
        keys: process.env.HAVEN_API_KEY ? [process.env.HAVEN_API_KEY] : [],
        header: 'X-Haven-API-Key',
      },
      rateLimit: {
        enabled: process.env.HAVEN_RATE_LIMIT !== 'false',
        maxRequests: parseInt(process.env.HAVEN_RATE_LIMIT_MAX || '100'),
        windowMs: parseInt(process.env.HAVEN_RATE_LIMIT_WINDOW || '60000'),
      },
      cors: {
        allowedOrigins: (process.env.HAVEN_CORS_ORIGINS || '')
          .split(',')
          .map((origin) => origin.trim())
          .filter(Boolean),
        allowLocalhost: true,
      },
    });

    this.setupMiddleware();
    this.setupRoutes();
    this.setupVPANRoutes();
    // Cluster service must exist before its routes are registered.
    this.setupCluster();
    this.setupClusterRoutes();
    this.setupWebSocket();
  }

  private setupMiddleware(): void {
    // Security headers first
    this.app.use(this.security.securityHeaders);

    // CORS for localhost
    this.app.use(this.security.cors);

    // Interactive API docs (public, before auth/rate limiting)
    setupSwagger(this.app);

    // Rate limiting
    this.app.use(this.security.rateLimiter);

    // API key auth: accept either the global HAVEN_API_KEY or a VPAN user key.
    this.app.use((req, res, next) => {
      const key = req.headers['x-haven-api-key'] as string | undefined;
      if (key) {
        const vpanUser = this.vpanUserService.getUserByApiKey(key);
        if (vpanUser) {
          (req as any).vpanUser = vpanUser;
          return next();
        }
      }
      return this.security.apiKeyAuth(req, res, next);
    });

    // Body parsing with limits
    this.app.use(express.json({ limit: this.security.maxBodySize }));
    this.app.use(express.raw({ limit: this.security.maxBodySize, type: 'application/octet-stream' }));

    // Body is parsed at this point, so prompt/message size checks can run.
    this.app.use(this.security.requestLimits);
  }

  private setupRoutes(): void {
    // Apply prompt injection prevention to inference routes
    this.app.use('/v1/completions', this.security.promptInjection);
    this.app.use('/v1/chat/completions', this.security.promptInjection);
    this.app.use('/api/cluster/infer', this.security.promptInjection);

    // Health check
    this.app.get('/health', (req: Request, res: Response) => {
      res.json({
        status: 'ok',
        uptime: process.uptime(),
        native: isNativeAvailable(),
        nativeError: getLoadError(),
      });
    });

    // Server info
    this.app.get('/api/info', (req: Request, res: Response) => {
      res.json({
        name: 'Haven LLM Studio',
        version: '0.2.0',
        native: isNativeAvailable(),
        modelLoaded: this.modelService.getLoadedModel() !== null,
      });
    });

    // System info
    this.app.get('/api/system', (req: Request, res: Response) => {
      const info = this.systemMonitor.getSystemInfo();
      res.json(info);
    });

    // Real-time stats
    this.app.get('/api/stats', (req: Request, res: Response) => {
      const stats = this.systemMonitor.getStats();
      // Enrich with inference stats
      const inferStats = this.inferenceService.getStats();
      stats.inference = {
        tokens_per_second: inferStats.tokensPerSecond || 0,
        active: inferStats.modelLoaded || false,
      };
      res.json(stats);
    });

    // Available function-calling tools (built-in + MCP servers)
    this.app.get('/api/tools', async (_req: Request, res: Response) => {
      try {
        res.json({ data: await this.toolService.refreshTools() });
      } catch (error: any) {
        res.status(500).json({ error: error.message });
      }
    });

    this.app.post('/api/tools/:name/call', async (req: Request, res: Response) => {
      try {
        const result = await this.toolService.callTool(req.params.name, req.body?.arguments || {});
        res.json({ result });
      } catch (error: any) {
        res.status(500).json({ error: error.message });
      }
    });

    // Models endpoints
    this.app.get('/api/models', async (req: Request, res: Response) => {
      try {
        const models = await this.modelService.listModels();
        res.json({ data: models });
      } catch (error: any) {
        res.status(500).json({ error: error.message });
      }
    });

    this.app.post('/api/models/load', async (req: Request, res: Response) => {
      try {
        const { model_path, config } = req.body;

        if (!model_path) {
          return res.status(400).json({ error: 'model_path is required' });
        }

        // ModelService owns native model loading (and metadata). Reusing that
        // load avoids calling addon.loadModel() twice for the same request.
        await this.modelService.loadModel(model_path, config);
        this.inferenceService.setModelLoaded(model_path);

        res.json({
          success: true,
          model: model_path,
          mode: this.inferenceService.isNativeAvailable() ? 'native' : 'mock',
        });
      } catch (error: any) {
        res.status(500).json({ error: error.message });
      }
    });

    this.app.post('/api/models/unload', async (req: Request, res: Response) => {
      try {
        // ModelService owns native model state; avoid a second addon.unloadModel().
        await this.modelService.unloadModel();
        this.inferenceService.setModelUnloaded();
        res.json({ success: true });
      } catch (error: any) {
        res.status(500).json({ error: error.message });
      }
    });

    // Download a GGUF file from HuggingFace into the models directory.
    // SSE when the client asks for text/event-stream; JSON otherwise.
    this.app.post('/api/models/download', async (req: Request, res: Response) => {
      try {
        const repoId = req.body.repo_id || req.body.repoId;
        const filename = req.body.filename;

        if (!repoId || !filename) {
          return res.status(400).json({ error: 'repo_id and filename are required' });
        }

        const task = this.modelService.startDownload(repoId, filename);

        if (!req.accepts('text/event-stream')) {
          const result = await this.modelService.waitForDownload(task.id);
          return res.json({
            success: result.status === 'completed',
            path: result.destination,
            filename: result.filename,
            id: result.id,
          });
        }

        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');

        const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
        send({ status: 'started', id: task.id, message: `Downloading ${filename}` });

        const onProgress = (update: any) => {
          if (update.id !== task.id) return;
          if (update.progress) {
            send({
              status: update.status,
              id: update.id,
              percent: update.progress.percent,
              message: `${update.progress.speedMbps} MB/s`,
            });
          }
        };
        const onDone = (update: any) => {
          if (update.id !== task.id) return;
          if (update.status === 'completed') {
            send({ status: 'completed', id: update.id, percent: 100, path: update.destination });
          } else {
            send({ status: 'failed', id: update.id, error: update.error || update.status });
          }
          cleanup();
          res.end();
        };
        const cleanup = () => {
          this.modelService.off('download:progress', onProgress);
          this.modelService.off('download:complete', onDone);
          this.modelService.off('download:error', onDone);
        };

        this.modelService.on('download:progress', onProgress);
        this.modelService.on('download:complete', onDone);
        this.modelService.on('download:error', onDone);
        req.on('close', cleanup);
      } catch (error: any) {
        if (!res.headersSent) res.status(500).json({ error: error.message });
        else res.end();
      }
    });

    this.app.get('/api/models/downloads', (_req: Request, res: Response) => {
      res.json({ data: this.modelService.listDownloads() });
    });

    this.app.get('/api/models/downloads/:id', (req: Request, res: Response) => {
      const task = this.modelService.getDownload(req.params.id);
      if (!task) return res.status(404).json({ error: 'Download not found' });
      res.json(task);
    });

    this.app.delete('/api/models/downloads/:id', (req: Request, res: Response) => {
      const cancelled = this.modelService.cancelDownload(req.params.id);
      if (!cancelled) return res.status(404).json({ error: 'Active download not found' });
      res.json({ success: true });
    });

    this.app.delete('/api/models/:name', async (req: Request, res: Response) => {
      try {
        await this.modelService.deleteModel(req.params.name);
        res.json({ success: true, name: req.params.name });
      } catch (error: any) {
        res.status(500).json({ error: error.message });
      }
    });

    // OpenAI-compatible endpoints
    this.app.get('/v1/models', async (req: Request, res: Response) => {
      try {
        const models = await this.modelService.listModels();
        res.json({
          object: 'list',
          data: models.map(m => ({
            id: m.name,
            object: 'model',
            created: Math.floor(Date.now() / 1000),
            owned_by: 'haven',
          }))
        });
      } catch (error: any) {
        res.status(500).json({ error: error.message });
      }
    });

    this.app.post('/v1/completions', async (req: Request, res: Response) => {
      try {
        const { prompt, model, stream, ...options } = req.body;

        if (!prompt) {
          return res.status(400).json({ error: 'prompt is required' });
        }

        if (stream) {
          await this.handleStreamingCompletion(req, res, prompt, options);
        } else {
          const result = await this.inferenceService.complete(prompt, options);
          res.json({
            id: `haven-${Date.now()}`,
            object: 'text_completion',
            created: Math.floor(Date.now() / 1000),
            model: model || 'default',
            choices: [{
              text: result.text,
              index: 0,
              finish_reason: 'stop',
            }],
            usage: result.usage,
          });
        }
      } catch (error: any) {
        res.status(500).json({ error: error.message });
      }
    });

    this.app.post('/v1/chat/completions', async (req: Request, res: Response) => {
      try {
        const { messages, model, stream, tools, tool_choice: _toolChoice, ...options } = req.body;

        if (!messages || !Array.isArray(messages)) {
          return res.status(400).json({ error: 'messages array is required' });
        }

        // Function calling: run a tool loop when the caller supplies tool
        // definitions. Tool execution happens server-side against the local
        // registry and any configured MCP servers.
        if (Array.isArray(tools) && tools.length > 0) {
          const outcome = await this.runToolLoop(messages, model, options, tools);
          const message: any = { role: 'assistant', content: outcome.text };
          if (outcome.toolCalls.length > 0) message.tool_calls = outcome.toolCalls;

          if (stream) {
            this.sendSSEText(req, res, outcome.text, model);
          } else {
            res.json({
              id: `haven-${Date.now()}`,
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1000),
              model: model || 'default',
              choices: [{
                index: 0,
                message,
                finish_reason: outcome.toolCalls.length > 0 ? 'tool_calls' : 'stop',
              }],
              usage: outcome.usage,
            });
          }
          return;
        }

        // Convert chat messages to prompt
        const prompt = this.formatChatPrompt(messages, model);

        if (stream) {
          await this.handleStreamingCompletion(req, res, prompt, options);
        } else {
          const result = await this.inferenceService.complete(prompt, options);
          res.json({
            id: `haven-${Date.now()}`,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: model || 'default',
            choices: [{
              index: 0,
              message: {
                role: 'assistant',
                content: result.text,
              },
              finish_reason: 'stop',
            }],
            usage: result.usage,
          });
        }
      } catch (error: any) {
        res.status(500).json({ error: error.message });
      }
    });

    // Embeddings endpoint
    this.app.post('/v1/embeddings', async (req: Request, res: Response) => {
      try {
        const { input, model, encoding_format } = req.body;

        if (!input) {
          return res.status(400).json({ error: 'input is required (string or array of strings)' });
        }

        const addon = getNativeAddon();
        const inputs = Array.isArray(input) ? input : [input];

        if (addon) {
          // Use native embeddings
          const embeddings = inputs.map((text: string) => {
            const result = addon.embed(text);
            return {
              object: 'embedding',
              index: inputs.indexOf(text),
              embedding: encoding_format === 'base64'
                ? Buffer.from(new Float32Array(result.embedding).buffer).toString('base64')
                : Array.from(result.embedding),
            };
          });

          res.json({
            object: 'list',
            data: embeddings,
            model: model || 'embedding-model',
            usage: {
              prompt_tokens: inputs.reduce((sum: number, t: string) => sum + t.split(/\s+/).length, 0),
              total_tokens: inputs.reduce((sum: number, t: string) => sum + t.split(/\s+/).length, 0),
            },
          });
        } else {
          // Mock fallback
          const embeddingDimension = 768;
          res.json({
            object: 'list',
            data: inputs.map((text: string, i: number) => ({
              object: 'embedding',
              index: i,
              embedding: new Array(embeddingDimension).fill(0),
          })),
          model: model || 'embedding-model',
          usage: {
            prompt_tokens: inputs.reduce((sum: number, t: string) => sum + t.split(/\s+/).length, 0),
            total_tokens: inputs.reduce((sum: number, t: string) => sum + t.split(/\s+/).length, 0),
          },
          });
        }
      } catch (error: any) {
        res.status(500).json({ error: error.message });
      }
    });
  }

  /** Send already-generated text as an SSE chat-chunk stream. */
  private sendSSEText(req: Request, res: Response, text: string, model?: string): void {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    const onClose = () => { /* connection gone; res.write will no-op */ };
    res.on('close', onClose);

    const chunks = text.match(/[\s\S]{1,24}/g) || [];
    for (const chunk of chunks) {
      res.write(`data: ${JSON.stringify({
        id: `haven-${Date.now()}`,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: model || 'default',
        choices: [{ index: 0, delta: { role: 'assistant', content: chunk }, finish_reason: null }],
      })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({
      id: `haven-${Date.now()}`,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: model || 'default',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
    res.removeListener('close', onClose);
  }

  /**
   * Handle streaming completion with proper error handling and cleanup
   */
  private async handleStreamingCompletion(
    req: Request,
    res: Response,
    prompt: string,
    options: any
  ): Promise<void> {
    let streamEnded = false;

    // Set SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    // Handle client disconnect. `req` emits 'close' when the request body has
    // been consumed (not when the socket closes), so watch the response.
    const onClientClose = () => {
      if (!streamEnded && !res.writableEnded) {
        console.log('[Stream] Client disconnected, cleaning up');
        streamEnded = true;
      }
    };
    res.on('close', onClientClose);

    const stops: string[] = Array.isArray(options.stop)
      ? options.stop.filter(Boolean)
      : options.stop ? [String(options.stop)] : [];
    let stopBuffer = '';
    let stopped = false;

    const writeChunk = (chunk: string) => {
      if (streamEnded || !chunk) return;

      const data = JSON.stringify({
        id: `haven-${Date.now()}`,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: options.model || 'default',
        choices: [{
          index: 0,
          delta: { content: chunk },
          finish_reason: null,
        }],
      });

      const writeSuccess = res.write(`data: ${data}\n\n`);

      if (!writeSuccess) {
        console.warn('[Stream] Backpressure detected, pausing');
      }
    };

    try {
      await this.inferenceService.completeStreaming(prompt, options, (chunk: string) => {
        if (streamEnded || stopped) return;

        stopBuffer += chunk;

        if (stops.length > 0) {
          // Emit everything before the earliest stop sequence and finish.
          let cut = -1;
          for (const stop of stops) {
            const index = stopBuffer.indexOf(stop);
            if (index >= 0 && (cut < 0 || index < cut)) cut = index;
          }
          if (cut >= 0) {
            writeChunk(stopBuffer.slice(0, cut));
            stopped = true;
            return;
          }

          // Hold back a partial stop sequence that may complete next chunk.
          let hold = 0;
          for (const stop of stops) {
            for (let i = 1; i < stop.length; i++) {
              if (stopBuffer.endsWith(stop.slice(0, i))) hold = Math.max(hold, i);
            }
          }
          if (hold > 0) {
            writeChunk(stopBuffer.slice(0, stopBuffer.length - hold));
            stopBuffer = stopBuffer.slice(stopBuffer.length - hold);
          } else {
            writeChunk(stopBuffer);
            stopBuffer = '';
          }
          return;
        }

        writeChunk(chunk);
      });

      if (!streamEnded) {
        // Send final chunk
        const finalData = JSON.stringify({
          id: `haven-${Date.now()}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: options.model || 'default',
          choices: [{
            index: 0,
            delta: {},
            finish_reason: 'stop',
          }],
        });

        res.write(`data: ${finalData}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        streamEnded = true;
      }
    } catch (error: any) {
      if (!streamEnded) {
        console.error('[Stream] Error during streaming:', error.message);

        // Send error event
        const errorData = JSON.stringify({
          error: {
            message: error.message,
            type: 'inference_error',
            code: 'stream_error',
          },
        });

        res.write(`data: ${errorData}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        streamEnded = true;
      }
    } finally {
      res.removeListener('close', onClientClose);
    }
  }

  /**
   * Run an OpenAI-style tool loop: instruct the model about available tools,
   * execute any tool calls through ToolService, then ask for a final answer.
   */
  private async runToolLoop(
    messages: any[],
    model: string | undefined,
    options: any,
    requestedTools: any[],
  ): Promise<{ text: string; usage: any; toolCalls: any[] }> {
    const definitions = requestedTools.map((tool: any) => {
      if (tool.function) {
        return {
          name: tool.function.name,
          description: tool.function.description,
          inputSchema: tool.function.parameters,
        };
      }
      return tool;
    }).filter((tool: any) => tool && typeof tool.name === 'string');

    const available = this.toolService.getTools().filter((tool) =>
      definitions.some((defined: any) => defined.name === tool.name));
    if (available.length === 0) {
      const result = await this.inferenceService.complete(
        this.formatChatPrompt(messages, model), options,
      );
      return { text: result.text, usage: result.usage, toolCalls: [] };
    }

    const instructions = buildToolInstructions(available);
    const working: any[] = messages.map((message) => ({ ...message }));
    if (working[0]?.role === 'system') {
      working[0].content = `${working[0].content}\n\n${instructions}`;
    } else {
      working.unshift({ role: 'system', content: instructions });
    }

    const allCalls: any[] = [];

    for (let round = 0; round < 3; round++) {
      const prompt = this.formatChatPrompt(working, model, requestedTools);
      const result = await this.inferenceService.complete(prompt, options);
      const calls = parseToolCalls(result.text, available.map((tool) => tool.name));

      if (calls.length === 0) {
        return { text: result.text, usage: result.usage, toolCalls: allCalls };
      }

      const results: any[] = [];
      for (const call of calls) {
        try {
          const toolResult = await this.toolService.callTool(call.name, call.arguments);
          results.push({ ...call, result: toolResult });
          allCalls.push({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.arguments) },
          });
        } catch (error: any) {
          results.push({ ...call, error: error.message });
          allCalls.push({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.arguments) },
            error: error.message,
          });
        }
      }

      working.push({ role: 'assistant', content: result.text });
      for (const item of results) {
        working.push({
          role: 'tool',
          name: item.name,
          content: JSON.stringify(item.error ? { error: item.error } : item.result),
        });
      }
    }

    const final = await this.inferenceService.complete(
      this.formatChatPrompt(working, model, requestedTools), options,
    );
    return { text: final.text, usage: final.usage, toolCalls: allCalls };
  }

  private formatChatPrompt(messages: any[], modelHint?: string, tools?: unknown[]): string {
    const modelPath = this.modelService.getLoadedModel();
    const metadata = modelPath
      ? this.modelService.getModelMetadataSync(modelPath)
      : this.modelService.getLoadedModelMetadata();

    // Prefer the chat template embedded in the model's GGUF metadata. It is
    // authoritative for special tokens and role formatting.
    if (metadata?.chatTemplate) {
      try {
        return renderChatTemplate(metadata.chatTemplate, {
          messages: messages.map((m: any) => ({
            role: m.role,
            content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
          })),
          bosToken: metadata.bosToken,
          eosToken: metadata.eosToken,
          addGenerationPrompt: true,
          tools,
        });
      } catch (error: any) {
        console.warn(`[Chat] Template failed (${error.message}); using heuristic format`);
      }
    }

    const hint = (modelHint || modelPath || '').toLowerCase();

    // Llama 3 / 3.1
    if (hint.includes('llama-3') || hint.includes('llama3')) {
      let prompt = '<|begin_of_text|>';
      for (const message of messages) {
        prompt += `<|start_header_id|>${message.role}<|end_header_id|>\n\n${message.content}<|eot_id|>`;
      }
      return prompt + '<|start_header_id|>assistant<|end_header_id|>\n\n';
    }

    // ChatML (Qwen, Phi, many fine-tunes)
    if (hint.includes('qwen') || hint.includes('phi') || hint.includes('chatml')) {
      let prompt = '';
      for (const message of messages) {
        prompt += `<|im_start|>${message.role}\n${message.content}<|im_end|>\n`;
      }
      return prompt + '<|im_start|>assistant\n';
    }

    // Mistral / Mixtral Instruct
    if (hint.includes('mistral') || hint.includes('mixtral')) {
      let prompt = '';
      for (const message of messages) {
        const content = message.role === 'system'
          ? message.content
          : `${message.role}: ${message.content}`;
        prompt += `[INST] ${content} [/INST]\n`;
      }
      return prompt;
    }

    // Gemma
    if (hint.includes('gemma')) {
      let prompt = '';
      for (const message of messages) {
        const role = message.role === 'assistant' ? 'model' : 'user';
        prompt += `<start_of_turn>${role}\n${message.content}<end_of_turn>\n`;
      }
      return prompt + '<start_of_turn>model\n';
    }

    // Fallback: Llama-2 style (kept for compatibility with older models).
    const hasSystemMessage = messages.length > 0 && messages[0].role === 'system';
    if (hasSystemMessage) {
      const systemPrompt = messages[0].content;
      const remainingMessages = messages.slice(1);
      return (
        `<|system|>\n${systemPrompt}</s>\n` +
        remainingMessages.map((m: any) => {
          const role = m.role === 'user' ? 'user' : 'assistant';
          return `<|${role}|>\n${m.content}</s>`;
        }).join('\n') +
        '\n<|assistant|>\n'
      );
    }

    return messages.map((m: any) => {
      const role = m.role === 'user' ? 'user' : 'assistant';
      return `<|${role}|>\n${m.content}</s>`;
    }).join('\n') + '\n<|assistant|>\n';
  }

  private setupWebSocket(): void {
    // WebSocket server will be attached after HTTP server creation
  }

  private setupCluster(): void {
    const clusterEnabled = process.env.HAVEN_CLUSTER === 'true';
    if (!clusterEnabled) return;

    const role = (process.env.HAVEN_CLUSTER_ROLE || 'master') as 'master' | 'worker';
    const clusterPort = parseInt(process.env.HAVEN_CLUSTER_PORT || '1235');

    this.clusterService = new ClusterService({
      nodeId: process.env.HAVEN_NODE_ID || `node-${Date.now()}`,
      nodeName: process.env.HAVEN_NODE_NAME || 'Haven Node',
      role,
      masterUrl: process.env.HAVEN_MASTER_URL,
      listenPort: clusterPort,
      listenHost: process.env.HAVEN_CLUSTER_HOST || '0.0.0.0',
      heartbeatIntervalMs: 5000,
      heartbeatTimeoutMs: 15000,
      maxWorkers: parseInt(process.env.HAVEN_MAX_WORKERS || '10'),
      authToken: process.env.HAVEN_CLUSTER_TOKEN,
      autoReconnect: true,
    }, this.systemMonitor, async (prompt, config, onChunk) => {
      if (onChunk) {
        let fullText = '';
        await this.inferenceService.completeStreaming(prompt, config as any, (chunk) => {
          fullText += chunk;
          onChunk(chunk);
        });
        return fullText;
      }
      const result = await this.inferenceService.complete(prompt, config as any);
      return result.text;
    });

    this.clusterService.on('node:joined', (node) => {
      console.log(`[Cluster] Node joined: ${node.name}`);
    });

    this.clusterService.on('node:offline', (node) => {
      console.warn(`[Cluster] Node offline: ${node.name}`);
    });

    this.clusterService.start().catch(err => {
      console.error('[Cluster] Failed to start:', err.message);
    });
  }

  private setupVPANRoutes(): void {
    // Get current user info
    this.app.get('/api/vpan/me', (req: Request, res: Response) => {
      const apiKey = req.headers['x-haven-api-key'] as string;
      if (!apiKey) return res.status(401).json({ error: 'API key required' });

      const user = this.vpanUserService.getUserByApiKey(apiKey);
      if (!user) return res.status(403).json({ error: 'Invalid API key' });

      res.json({
        id: user.id,
        name: user.name,
        role: user.role,
        limits: user.limits,
        stats: user.stats,
      });
    });

    // List users (admin only)
    this.app.get('/api/vpan/users', (req: Request, res: Response) => {
      const apiKey = req.headers['x-haven-api-key'] as string;
      const user = this.vpanUserService.getUserByApiKey(apiKey);
      if (!user || user.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });

      res.json(this.vpanUserService.listUsers());
    });

    // Create user (admin only)
    this.app.post('/api/vpan/users', (req: Request, res: Response) => {
      const apiKey = req.headers['x-haven-api-key'] as string;
      const admin = this.vpanUserService.getUserByApiKey(apiKey);
      if (!admin || admin.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });

      const { name, role, limits } = req.body;
      if (!name) return res.status(400).json({ error: 'Name is required' });

      const user = this.vpanUserService.createUser(name, role || 'member', limits);
      res.status(201).json(user);
    });

    // Delete user (admin only)
    this.app.delete('/api/vpan/users/:id', (req: Request, res: Response) => {
      const apiKey = req.headers['x-haven-api-key'] as string;
      const admin = this.vpanUserService.getUserByApiKey(apiKey);
      if (!admin || admin.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });

      const success = this.vpanUserService.deleteUser(req.params.id);
      if (!success) return res.status(404).json({ error: 'User not found' });

      res.json({ success: true });
    });

    // Regenerate API key (admin only)
    this.app.post('/api/vpan/users/:id/key', (req: Request, res: Response) => {
      const apiKey = req.headers['x-haven-api-key'] as string;
      const admin = this.vpanUserService.getUserByApiKey(apiKey);
      if (!admin || admin.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });

      const newKey = this.vpanUserService.regenerateApiKey(req.params.id);
      if (!newKey) return res.status(404).json({ error: 'User not found' });

      res.json({ apiKey: newKey });
    });

    // Pipeline nodes status
    this.app.get('/api/vpan/nodes', (_req: Request, res: Response) => {
      const info = this.systemMonitor.getSystemInfo();
      const localNode = {
        id: process.env.HAVEN_NODE_ID || 'local',
        name: process.env.HAVEN_NODE_NAME || `${info.platform} (${info.arch})`,
        status: 'online',
        role: this.clusterService?.getThisNode()?.role || 'master',
        layers: { start: 0, end: -1 }, // full model unless pipeline layers are assigned
        memoryBytes: info.memory.total,
        cpuCores: info.cpu.cores,
        loadedModel: this.modelService.getLoadedModel(),
      };

      if (!this.clusterService) {
        return res.json([localNode]);
      }

      const nodes = this.clusterService.getNodes().map((node) => ({
        id: node.id,
        name: node.name,
        status: node.status,
        role: node.role,
        layers: { start: 0, end: -1 },
        memoryBytes: node.capabilities?.totalRamBytes || 0,
        cpuCores: node.capabilities?.cpuCores || 0,
        loadedModel: node.loadedModel,
      }));
      res.json([localNode, ...nodes]);
    });

    // Queue status
    this.app.get('/api/vpan/queue', (req: Request, res: Response) => {
      res.json(this.vpanRequestQueue.getQueueStatus());
    });

    // Network stats
    this.app.get('/api/vpan/stats', (req: Request, res: Response) => {
      const networkInfo = this.vpanUserService.getNetworkInfo();
      const queueStats = this.vpanRequestQueue.getStats();

      res.json({
        ...networkInfo,
        queue: queueStats,
      });
    });

    // Submit inference request (via queue)
    this.app.post('/api/vpan/infer', (req: Request, res: Response) => {
      const apiKey = req.headers['x-haven-api-key'] as string;
      const user = this.vpanUserService.getUserByApiKey(apiKey);
      if (!user) return res.status(401).json({ error: 'Invalid API key' });

      // Check rate limit
      const rateLimit = this.vpanUserService.checkRateLimit(user.id);
      if (!rateLimit.allowed) {
        return res.status(429).json({
          error: 'Rate limit exceeded',
          remaining: rateLimit.remaining,
          resetTime: rateLimit.resetTime,
        });
      }

      const { prompt, config } = req.body;
      if (!prompt) return res.status(400).json({ error: 'Prompt is required' });

      // Filter content for child accounts
      const filteredPrompt = this.vpanUserService.filterContent(user.id, prompt);

      // Enqueue request
      try {
        const queued = this.vpanRequestQueue.enqueue({
          userId: user.id,
          prompt: filteredPrompt,
          config: config || {},
        });

        res.status(202).json({
          requestId: queued.id,
          status: 'queued',
          position: this.vpanRequestQueue.getQueueStatus().queued,
        });
      } catch (err: any) {
        res.status(500).json({ error: err.message });
      }
    });

    // Check request status
    this.app.get('/api/vpan/requests/:id', (req: Request, res: Response) => {
      const request = this.vpanRequestQueue.getRequest(req.params.id);
      if (!request) return res.status(404).json({ error: 'Request not found' });

      res.json(request);
    });

    // Cancel request
    this.app.delete('/api/vpan/requests/:id', (req: Request, res: Response) => {
      const success = this.vpanRequestQueue.cancelRequest(req.params.id);
      if (!success) return res.status(404).json({ error: 'Request not found' });

      res.json({ success: true });
    });

    // Connect queue to inference pipeline
    this.vpanRequestQueue.on('request:process', (request, callback) => {
      // This would call the actual inference pipeline
      // For now, we'll use the existing inference service
      this.inferenceService.complete(request.prompt, request.config)
        .then(result => callback(null, result.text))
        .catch(err => callback(err, ''));
    });

    this.vpanRequestQueue.on('request:completed', (request) => {
      if (request.result) {
        // Filter output for child accounts
        const user = this.vpanUserService.getUserById(request.userId);
        if (user) {
          request.result = this.vpanUserService.filterContent(user.id, request.result);
        }
        this.vpanUserService.recordUsage(request.userId, request.result.split(/\s+/).length);
      }
    });

    console.log('[VPAN] User management and request queue initialized');
  }

  private setupClusterRoutes(): void {
    if (!this.clusterService) return;

    // Cluster status
    this.app.get('/api/cluster/status', (req: Request, res: Response) => {
      res.json({
        enabled: true,
        role: this.clusterService!.getThisNode()?.role,
        size: this.clusterService!.getClusterSize(),
        nodes: this.clusterService!.getNodes(),
        thisNode: this.clusterService!.getThisNode(),
      });
    });

    // List nodes
    this.app.get('/api/cluster/nodes', (req: Request, res: Response) => {
      res.json({ data: this.clusterService!.getNodes() });
    });

    // Route inference to best node
    this.app.post('/api/cluster/infer', async (req: Request, res: Response) => {
      try {
        const { prompt, config, stream } = req.body;
        const result = await this.clusterService!.routeInference(prompt, config, stream || false);
        res.json({ result });
      } catch (error: any) {
        res.status(500).json({ error: error.message });
      }
    });
  }

  public async start(): Promise<void> {
    // Connect MCP servers before accepting requests so the tool list is ready.
    await this.toolService.refreshTools();

    this.httpServer = createServer(this.app);
    this.wss = new WebSocketServer({ server: this.httpServer, path: '/ws' });

    this.wss.on('connection', (ws: WebSocket) => {
      console.log('[WS] Client connected');

      // Send real-time stats
      const interval = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          const stats = this.systemMonitor.getStats();
          ws.send(JSON.stringify(stats));
        }
      }, 1000);

      ws.on('close', () => {
        console.log('[WS] Client disconnected');
        clearInterval(interval);
      });

      ws.on('error', (error) => {
        console.error('[WS] Error:', error.message);
        clearInterval(interval);
      });
    });

    return new Promise((resolve, reject) => {
      this.httpServer.listen(PORT, HOST, () => {
        const nativeStatus = isNativeAvailable() ? 'native' : 'mock';
        const nativeError = getLoadError();

        // Startup diagnostics
        const os = require('os');
        const cpus = os.cpus();
        const totalMem = os.totalmem();
        const totalMemGB = (totalMem / 1024 / 1024 / 1024).toFixed(1);

        console.log(`
╔══════════════════════════════════════════════════════════╗
║           Haven LLM Studio — Server Ready                ║
╠══════════════════════════════════════════════════════════╣
║                                                          ║
║  Local:      http://${HOST}:${PORT}                          ║
║  API:        http://${HOST}:${PORT}/v1                       ║
║  WebSocket:  ws://${HOST}:${PORT}/ws                         ║
║                                                          ║
║  Platform:   ${os.platform()} ${os.arch()}                         ║
║  CPU:        ${cpus.length} cores                                  ║
║  Memory:     ${totalMemGB} GB                                      ║
║  Inference:  ${nativeStatus}${nativeError ? ' (' + nativeError.substring(0, 30) + '...)' : ''}
║                                                          ║
║  Press Ctrl+C to stop                                    ║
╚══════════════════════════════════════════════════════════╝
        `);
        resolve();
      });

      this.httpServer.on('error', (error: any) => {
        if (error.code === 'EADDRINUSE') {
          console.error(`Port ${PORT} is already in use`);
          reject(error);
        }
      });
    });
  }
}

// Start server only when executed directly (tests import the class).
if (require.main === module) {
  const server = new HavenServer();
  server.start().catch(console.error);
}
