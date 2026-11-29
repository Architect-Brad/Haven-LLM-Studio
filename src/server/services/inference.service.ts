/**
 * Inference Service
 * Handles LLM inference operations with native layer integration
 */

import { EventEmitter } from 'events';
import { getNativeAddon, isNativeAvailable, NativeInferenceConfig } from './native-loader.js';
import { createLogger } from '../utils/logger.js';

export interface InferenceOptions {
  temperature?: number;
  top_k?: number;
  top_p?: number;
  repeat_penalty?: number;
  max_tokens?: number;
  stop?: string[];
  stream?: boolean;
  n_ctx?: number;
  n_gpu_layers?: number;
  n_threads?: number;
  n_batch?: number;
}

export interface InferenceResult {
  text: string;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
  stats: {
    load_time_ms: number;
    inference_time_ms: number;
    tokens_per_second: number;
  };
}

export class InferenceService extends EventEmitter {
  private modelLoaded: boolean = false;
  private currentModel: string | null = null;
  private isStreaming = false;
  private logger = createLogger('Inference');

  /**
   * Initialize inference engine with model
   */
  async initialize(modelPath: string, config: InferenceOptions = {}): Promise<void> {
    const addon = getNativeAddon();

    if (addon) {
      this.logger.info({ model: modelPath }, 'Loading model via native');
      const nativeConfig = this.toNativeConfig(config);
      const success = addon.loadModel(modelPath, nativeConfig);

      if (!success) {
        throw new Error(`Failed to load model: ${modelPath}`);
      }

      this.modelLoaded = true;
      this.currentModel = modelPath;
      this.emit('model:loaded', { model: modelPath, mode: 'native' });
    } else {
      this.logger.warn({ model: modelPath }, 'Native unavailable, using mock mode');
      this.modelLoaded = true;
      this.currentModel = modelPath;
      this.emit('model:loaded', { model: modelPath, mode: 'mock' });
    }
  }

  /**
   * Mark a model as loaded without re-loading it in the native layer.
   * Used when another service already performed addon.loadModel().
   */
  setModelLoaded(modelPath: string): void {
    this.modelLoaded = true;
    this.currentModel = modelPath;
  }

  /** Mark the model unloaded when ModelService performed addon.unloadModel(). */
  setModelUnloaded(): void {
    this.modelLoaded = false;
    this.currentModel = null;
  }

  /**
   * Run completion (blocking)
   */
  async complete(prompt: string, options: InferenceOptions = {}): Promise<InferenceResult> {
    if (!this.modelLoaded) {
      throw new Error('No model loaded. Call initialize() first.');
    }

    const addon = getNativeAddon();

    if (addon) {
      // Use the asynchronous streaming entry point rather than the synchronous
      // addon.infer(), which would block the Node event loop for the whole
      // generation. Tokens are collected here instead of being forwarded.
      if (this.isStreaming) {
        throw new Error('Inference already in progress');
      }
      this.isStreaming = true;

      try {
        const nativeConfig = this.toNativeConfig(options);
        const startTime = Date.now();
        let fullText = '';

        await addon.inferStreaming(prompt, nativeConfig, (token: string, isEnd: boolean) => {
          if (!isEnd) fullText += token;
        });

        const stats = addon.getStats();
        const lastError = addon.getLastError();
        if (lastError) {
          this.logger.warn({ nativeError: lastError }, 'Native warning');
        }

        const text = this.applyStopSequences(fullText, options.stop);
        const promptTokens = prompt.split(/\s+/).length;

        return {
          text,
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: stats.tokensGenerated,
            total_tokens: promptTokens + stats.tokensGenerated,
          },
          stats: {
            load_time_ms: stats.loadTimeMs,
            inference_time_ms: stats.inferenceTimeMs || Date.now() - startTime,
            tokens_per_second: stats.tokensPerSecond,
          },
        };
      } finally {
        this.isStreaming = false;
      }
    }

    // Mock fallback
    const startTime = Date.now();
    const text = this.applyStopSequences('[Mock response - native layer not available]', options.stop);

    return {
      text,
      usage: {
        prompt_tokens: prompt.split(/\s+/).length,
        completion_tokens: text.split(/\s+/).length,
        total_tokens: prompt.split(/\s+/).length + text.split(/\s+/).length,
      },
      stats: {
        load_time_ms: 0,
        inference_time_ms: Date.now() - startTime,
        tokens_per_second: 0,
      },
    };
  }

  /**
   * Run completion with streaming
   */
  async completeStreaming(
    prompt: string,
    options: InferenceOptions = {},
    onChunk: (chunk: string) => void
  ): Promise<void> {
    if (!this.modelLoaded) {
      throw new Error('No model loaded. Call initialize() first.');
    }

    if (this.isStreaming) {
      throw new Error('Streaming inference already in progress');
    }

    this.isStreaming = true;

    try {
      const addon = getNativeAddon();

      if (addon) {
        const nativeConfig = this.toNativeConfig(options);
        let fullText = '';

        await addon.inferStreaming(prompt, nativeConfig, (token: string, isEnd: boolean) => {
          if (!isEnd) {
            fullText += token;
            onChunk(token);
          }
        });

        this.emit('inference:complete', { text: fullText });
      } else {
        // Mock streaming fallback
        const chunks = ['This', ' is', ' a', ' mock', ' response', '.'];
        for (const chunk of chunks) {
          await new Promise(resolve => setTimeout(resolve, 100));
          onChunk(chunk);
        }
      }
    } catch (error) {
      this.isStreaming = false;
      throw error;
    }

    this.isStreaming = false;
  }

  /**
   * Unload current model
   */
  async unload(): Promise<void> {
    if (!this.modelLoaded) {
      return;
    }

    const addon = getNativeAddon();
    if (addon) {
      addon.unloadModel();
    }

    this.logger.info({ model: this.currentModel }, 'Model unloaded');
    this.modelLoaded = false;
    this.currentModel = null;
    this.emit('model:unloaded');
  }

  /**
   * Get current inference stats
   */
  getStats(): any {
    const addon = getNativeAddon();

    if (addon) {
      return {
        modelLoaded: this.modelLoaded,
        currentModel: this.currentModel,
        mode: 'native',
        ...addon.getStats(),
      };
    }

    return {
      modelLoaded: this.modelLoaded,
      currentModel: this.currentModel,
      mode: 'mock',
    };
  }

  /**
   * Check if native layer is available
   */
  isNativeAvailable(): boolean {
    return isNativeAvailable();
  }

  /** Truncate generated text at the first occurrence of any stop sequence. */
  private applyStopSequences(text: string, stop?: string[]): string {
    if (!stop || stop.length === 0) return text;

    let end = text.length;
    for (const sequence of stop) {
      if (!sequence) continue;
      const index = text.indexOf(sequence);
      if (index >= 0) end = Math.min(end, index);
    }
    return text.slice(0, end);
  }

  private toNativeConfig(options: InferenceOptions): NativeInferenceConfig {
    const config: NativeInferenceConfig = {};

    if (options.temperature !== undefined) config.temperature = options.temperature;
    if (options.top_k !== undefined) config.top_k = options.top_k;
    if (options.top_p !== undefined) config.top_p = options.top_p;
    if (options.repeat_penalty !== undefined) config.repeat_penalty = options.repeat_penalty;
    if (options.max_tokens !== undefined) config.max_tokens = options.max_tokens;
    if (options.n_ctx !== undefined) config.n_ctx = options.n_ctx;
    if (options.n_gpu_layers !== undefined) config.n_gpu_layers = options.n_gpu_layers;
    if (options.n_threads !== undefined) config.n_threads = options.n_threads;
    if (options.n_batch !== undefined) config.n_batch = options.n_batch;

    return config;
  }
}
