/**
 * Model Service
 * Handles model management operations with native integration
 */

import { readdir, stat, unlink } from 'fs/promises';
import { join } from 'path';
import { existsSync, statSync, mkdirSync } from 'fs';
import { EventEmitter } from 'events';
import { getNativeAddon, isNativeAvailable } from './native-loader.js';
import { createLogger } from '../utils/logger.js';
import { readGGUFMetadata, isGGUF } from '../utils/gguf.js';
import { downloadFile, validateRepoId, validateFilename, DownloadProgress } from '../utils/huggingface.js';
import { randomUUID } from 'crypto';

export interface DownloadTask {
  id: string;
  repoId: string;
  filename: string;
  destination: string;
  status: 'queued' | 'downloading' | 'completed' | 'failed' | 'cancelled';
  progress?: DownloadProgress;
  error?: string;
  startedAt: number;
  controller: AbortController;
}

export type DownloadStatus = Omit<DownloadTask, 'controller'>;

export interface ModelMetadata {
  architecture?: string;
  parameters?: number;
  quantization?: string;
  contextLength?: number;
  blockCount?: number;
  embeddingLength?: number;
  chatTemplate?: string;
  bosToken?: string;
  eosToken?: string;
  name?: string;
}

export interface ModelInfo {
  name: string;
  path: string;
  size: number;
  type: 'gguf' | 'gptq' | 'awq' | 'other';
  loaded: boolean;
  metadata?: ModelMetadata;
}

export class ModelService extends EventEmitter {
  private modelsDir: string;
  private loadedModel: string | null = null;
  private loadedModelMetadata: ModelMetadata | null = null;
  private metadataCache = new Map<string, { mtimeMs: number; metadata: ModelMetadata }>();
  private downloads = new Map<string, DownloadTask>();
  private logger = createLogger('Model');

  constructor(modelsDir?: string) {
    super();
    this.modelsDir = modelsDir || this.getDefaultModelsDir();
    this.ensureModelsDir();
  }

  private ensureModelsDir(): void {
    if (!existsSync(this.modelsDir)) {
      mkdirSync(this.modelsDir, { recursive: true });
      this.logger.info({ dir: this.modelsDir }, 'Created models directory');
    }
  }

  private getDefaultModelsDir(): string {
    const configured = process.env.HAVEN_MODELS_DIR;
    if (configured) {
      // Expand a leading ~ so the documented default works everywhere.
      if (configured === '~' || configured.startsWith('~/')) {
        const home = process.env.HOME || process.env.USERPROFILE || '.';
        return join(home, configured.slice(2));
      }
      return configured;
    }
    const home = process.env.HOME || process.env.USERPROFILE || '.';
    return join(home, '.haven', 'models');
  }

  /**
   * List all available models
   */
  async listModels(): Promise<ModelInfo[]> {
    const models: ModelInfo[] = [];

    try {
      const files = await readdir(this.modelsDir);

      for (const file of files) {
        const filePath = join(this.modelsDir, file);
        const fileStat = await stat(filePath);

        if (fileStat.isFile() && this.isModelFile(file)) {
          const modelInfo: ModelInfo = {
            name: file,
            path: filePath,
            size: fileStat.size,
            type: this.detectModelType(file),
            loaded: this.loadedModel === filePath,
          };

          // If this is the loaded model, try to get native metadata
          if (this.loadedModel === filePath && this.loadedModelMetadata) {
            modelInfo.metadata = this.loadedModelMetadata;
          } else {
            modelInfo.metadata = this.getModelMetadataSync(filePath);
          }

          models.push(modelInfo);
        }
      }
    } catch (error: any) {
      this.logger.error({ err: error }, 'Error listing models');
    }

    return models;
  }

  /**
   * Load a model into memory
   */
  async loadModel(modelPath: string, config?: any): Promise<void> {
    if (!existsSync(modelPath)) {
      throw new Error(`Model not found: ${modelPath}`);
    }

    if (this.loadedModel) {
      await this.unloadModel();
    }

    this.logger.info({ model: modelPath }, 'Loading model');

    const addon = getNativeAddon();

    if (addon) {
      const nativeConfig = {
        n_ctx: config?.n_ctx ?? 512,
        n_batch: config?.n_batch ?? 512,
        n_threads: config?.n_threads ?? -1,
        n_gpu_layers: config?.n_gpu_layers ?? 0,
        temperature: config?.temperature ?? 0.8,
        top_k: config?.top_k ?? 40,
        top_p: config?.top_p ?? 0.9,
        repeat_penalty: config?.repeat_penalty ?? 1.1,
        max_tokens: config?.max_tokens ?? 256,
      };

      const success = addon.loadModel(modelPath, nativeConfig);
      if (!success) {
        throw new Error(`Native layer failed to load model: ${modelPath}`);
      }

      // Get native metadata
      try {
        const nativeInfo = addon.getModelInfo();
        this.loadedModelMetadata = {
          architecture: nativeInfo.architecture,
          parameters: nativeInfo.nParams,
          quantization: nativeInfo.type,
        };
      } catch {
        this.loadedModelMetadata = null;
      }
    }

    this.loadedModel = modelPath;
    // Merge GGUF metadata (chat template, context length, quantization) with
    // anything the native layer reported.
    this.loadedModelMetadata = {
      ...this.getModelMetadataSync(modelPath),
      ...this.loadedModelMetadata,
    };
    this.emit('model:load', { path: modelPath, mode: addon ? 'native' : 'mock' });
  }

  /**
   * Unload current model
   */
  async unloadModel(): Promise<void> {
    if (!this.loadedModel) {
      return;
    }

    this.logger.info({ model: this.loadedModel }, 'Unloading model');

    const addon = getNativeAddon();
    if (addon) {
      addon.unloadModel();
    }

    this.loadedModel = null;
    this.loadedModelMetadata = null;
    this.emit('model:unload');
  }

  /**
   * Delete a model file
   */
  async deleteModel(modelName: string): Promise<void> {
    // Only simple filenames are allowed - never allow traversal out of the
    // models directory via a crafted :name path parameter.
    if (!modelName || modelName.includes('/') || modelName.includes('\\') || modelName.includes('..')) {
      throw new Error('Invalid model name');
    }

    const modelPath = join(this.modelsDir, modelName);

    if (!existsSync(modelPath)) {
      throw new Error(`Model not found: ${modelName}`);
    }

    if (this.loadedModel === modelPath) {
      await this.unloadModel();
    }

    await unlink(modelPath);
    this.logger.info({ model: modelName }, 'Deleted model');
    this.emit('model:delete', { name: modelName });
  }

  /**
   * Download model from HuggingFace (backwards-compatible blocking API).
   */
  async downloadFromHuggingFace(
    repoId: string,
    filename: string,
    onProgress?: (progress: DownloadProgress) => void,
  ): Promise<string> {
    const task = this.startDownload(repoId, filename);
    const result = await this.waitForDownload(task.id, onProgress);
    return result.destination;
  }

  /** Start a tracked download and return immediately. */
  startDownload(repoId: string, filename: string): DownloadTask {
    validateRepoId(repoId);
    validateFilename(filename);

    const task: DownloadTask = {
      id: randomUUID(),
      repoId,
      filename,
      destination: join(this.modelsDir, filename),
      status: 'queued',
      startedAt: Date.now(),
      controller: new AbortController(),
    };
    this.downloads.set(task.id, task);
    void this.runDownload(task);
    return task;
  }

  private async runDownload(task: DownloadTask): Promise<void> {
    task.status = 'downloading';
    this.emit('download:start', this.publicDownload(task));

    try {
      await downloadFile(
        task.repoId,
        task.filename,
        task.destination,
        (progress) => {
          task.progress = progress;
          this.emit('download:progress', this.publicDownload(task));
        },
        task.controller.signal,
      );
      task.status = 'completed';
      this.metadataCache.delete(task.destination);
      this.emit('model:download', { repoId: task.repoId, filename: task.filename, destination: task.destination });
      this.emit('download:complete', this.publicDownload(task));
      this.logger.info({ repoId: task.repoId, filename: task.filename }, 'Download complete');
    } catch (error: any) {
      task.status = task.controller.signal.aborted ? 'cancelled' : 'failed';
      task.error = error.message;
      this.emit('download:error', this.publicDownload(task));
      this.logger.error({ repoId: task.repoId, filename: task.filename, error: error.message }, 'Download failed');
    }
  }

  /** Resolve when a tracked download finishes; forwards progress if given. */
  async waitForDownload(
    id: string,
    onProgress?: (progress: DownloadProgress) => void,
  ): Promise<DownloadTask> {
    const task = this.downloads.get(id);
    if (!task) throw new Error(`Unknown download: ${id}`);

    return new Promise((resolve, reject) => {
      const onTick = (updated: DownloadTask) => {
        if (updated.id !== id) return;
        if (updated.progress && onProgress) onProgress(updated.progress);
        if (['completed', 'failed', 'cancelled'].includes(updated.status)) {
          this.off('download:progress', onProgressHandler);
          this.off('download:complete', onDone);
          this.off('download:error', onDone);
          if (updated.status === 'completed') resolve(updated);
          else reject(new Error(updated.error || `Download ${updated.status}`));
        }
      };
      const onProgressHandler = (updated: DownloadTask) => onTick(updated);
      const onDone = (updated: DownloadTask) => onTick(updated);

      this.on('download:progress', onProgressHandler);
      this.on('download:complete', onDone);
      this.on('download:error', onDone);
      onTick(task);
    });
  }

  getDownload(id: string): DownloadStatus | null {
    const task = this.downloads.get(id);
    return task ? this.publicDownload(task) : null;
  }

  listDownloads(): DownloadStatus[] {
    return [...this.downloads.values()].map((task) => this.publicDownload(task));
  }

  cancelDownload(id: string): boolean {
    const task = this.downloads.get(id);
    if (!task || ['completed', 'failed', 'cancelled'].includes(task.status)) return false;
    task.controller.abort();
    return true;
  }

  private publicDownload(task: DownloadTask): DownloadStatus {
    const { controller: _controller, ...rest } = task;
    return rest;
  }

  /**
   * Get currently loaded model
   */
  getLoadedModel(): string | null {
    return this.loadedModel;
  }

  private isModelFile(filename: string): boolean {
    const modelExtensions = ['.gguf', '.ggml', '.bin', '.safetensors'];
    return modelExtensions.some(ext => filename.toLowerCase().endsWith(ext));
  }

  private detectModelType(filename: string): ModelInfo['type'] {
    const lower = filename.toLowerCase();
    // Quantization hints in the name take precedence over the container
    // extension (e.g. model-awq.gguf is an AWQ model, not a plain GGUF).
    if (lower.includes('awq')) return 'awq';
    if (lower.endsWith('.gguf')) return 'gguf';
    if (lower.endsWith('.bin')) return 'gptq';
    return 'other';
  }

  /** Metadata for the currently loaded model, including its chat template. */
  getLoadedModelMetadata(): ModelMetadata | null {
    return this.loadedModelMetadata;
  }

  /** Synchronous, cached metadata lookup used by prompt formatting. */
  getModelMetadataSync(modelPath: string): ModelMetadata {
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(modelPath).mtimeMs;
    } catch {
      return this.metadataFromFilename(modelPath);
    }

    const cached = this.metadataCache.get(modelPath);
    if (cached && cached.mtimeMs === mtimeMs) return cached.metadata;

    let metadata = this.metadataFromFilename(modelPath);
    if (isGGUF(modelPath)) {
      try {
        const gguf = readGGUFMetadata(modelPath);
        metadata = {
          architecture: gguf.architecture,
          quantization: gguf.fileType,
          contextLength: gguf.contextLength,
          blockCount: gguf.blockCount,
          embeddingLength: gguf.embeddingLength,
          chatTemplate: gguf.chatTemplate,
          bosToken: gguf.bosToken,
          eosToken: gguf.eosToken,
          name: gguf.name,
        };
      } catch (error: any) {
        this.logger.warn({ model: modelPath, error: error.message }, 'Could not read GGUF metadata');
      }
    }

    this.metadataCache.set(modelPath, { mtimeMs, metadata });
    return metadata;
  }

  private metadataFromFilename(modelPath: string): ModelMetadata {
    const filename = modelPath.split(/[/\\]/).pop() || '';
    const lower = filename.toLowerCase();

    let architecture = 'unknown';
    if (lower.includes('llama')) architecture = 'llama';
    else if (lower.includes('mistral')) architecture = 'mistral';
    else if (lower.includes('qwen')) architecture = 'qwen';
    else if (lower.includes('phi')) architecture = 'phi';
    else if (lower.includes('gemma')) architecture = 'gemma';

    const quantMatch = filename.match(/(Q[0-9]+_[A-Z0-9]+)/i);
    return { architecture, quantization: quantMatch ? quantMatch[1] : 'unknown' };
  }
}
