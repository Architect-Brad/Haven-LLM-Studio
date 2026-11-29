/**
 * Minimal GGUF metadata reader.
 *
 * Reads the header + key/value block only (never the tensor data), so it is
 * safe to call on multi-gigabyte model files. Values are returned as the raw
 * JS types from the file; inference code can pick the keys it cares about.
 */

import { openSync, closeSync, readSync, statSync } from 'fs';

const MAGIC = Buffer.from('GGUF');

enum GgufValueType {
  UINT8 = 0,
  INT8 = 1,
  UINT16 = 2,
  INT16 = 3,
  UINT32 = 4,
  INT32 = 5,
  FLOAT32 = 6,
  BOOL = 7,
  STRING = 8,
  ARRAY = 9,
  UINT64 = 10,
  INT64 = 11,
  FLOAT64 = 12,
}

class Cursor {
  private position = 0;

  constructor(
    private readonly fd: number,
    private readonly length: number,
    private readonly buffer: Buffer,
  ) {}

  private take(bytes: number): Buffer {
    if (this.position + bytes > this.length) {
      throw new Error('Unexpected end of GGUF file');
    }
    if (this.position + bytes > this.buffer.length) {
      throw new Error('GGUF header exceeds reader buffer');
    }
    const slice = this.buffer.subarray(this.position, this.position + bytes);
    this.position += bytes;
    return slice;
  }

  uint8(): number { return this.take(1).readUInt8(0); }
  int8(): number { return this.take(1).readInt8(0); }
  uint16(): number { return this.take(2).readUInt16LE(0); }
  int16(): number { return this.take(2).readInt16LE(0); }
  uint32(): number { return this.take(4).readUInt32LE(0); }
  int32(): number { return this.take(4).readInt32LE(0); }
  float32(): number { return this.take(4).readFloatLE(0); }
  float64(): number { return this.take(8).readDoubleLE(0); }
  uint64(): bigint { return this.take(8).readBigUInt64LE(0); }
  int64(): bigint { return this.take(8).readBigInt64LE(0); }
  bool(): boolean { return this.uint8() !== 0; }
  string(): string {
    const length = Number(this.uint64());
    if (!Number.isSafeInteger(length) || length < 0) {
      throw new Error('Invalid GGUF string length');
    }
    return this.take(length).toString('utf-8');
  }

  array(readValue: (type: GgufValueType) => unknown): unknown[] {
    const type = this.uint32() as GgufValueType;
    const count = Number(this.uint64());
    const result: unknown[] = [];
    for (let i = 0; i < count; i++) result.push(readValue(type));
    return result;
  }

  skip(bytes: number): void { this.take(bytes); }
}

/** Human-readable quantization label from the GGUF file_type enum. */
function quantizationLabel(fileType: number | bigint | undefined): string | undefined {
  if (fileType === undefined) return undefined;
  const value = Number(fileType);
  const names: Record<number, string> = {
    0: 'F32', 1: 'F16', 2: 'Q4_0', 3: 'Q4_1', 4: 'Q5_0', 5: 'Q5_1',
    6: 'Q8_0', 7: 'Q8_1', 8: 'Q2_K', 9: 'Q3_K_S', 10: 'Q3_K_M', 11: 'Q3_K_L',
    12: 'Q4_K_S', 13: 'Q4_K_M', 14: 'Q5_K_S', 15: 'Q5_K_M', 16: 'Q6_K',
    17: 'Q8_K', 18: 'IQ2_XXS', 19: 'IQ2_XS', 20: 'IQ3_XXS', 21: 'IQ1_S',
    22: 'IQ4_NL', 23: 'IQ3_S', 24: 'IQ2_S', 25: 'IQ4_XS', 26: 'I8',
    27: 'IQ1_M', 28: 'BF16', 29: 'Q4_1_F16',
  };
  return names[value] || `type-${value}`;
}

export interface GGUFMetadata {
  architecture: string;
  name?: string;
  contextLength?: number;
  blockCount?: number;
  embeddingLength?: number;
  fileType?: string;
  chatTemplate?: string;
  bosToken?: string;
  eosToken?: string;
  metadata: Record<string, unknown>;
}

/**
 * Read the metadata of a GGUF file. Throws on malformed or non-GGUF files.
 */
export function readGGUFMetadata(filePath: string): GGUFMetadata {
  const stats = statSync(filePath);
  if (stats.size < 24) throw new Error('File is too small to be a GGUF model');

  // The metadata block can be large (chat templates, tokenizer vocab lists),
  // but is almost always under a few MB. Read that much; grow if needed.
  let buffer = Buffer.alloc(Math.min(stats.size, 8 * 1024 * 1024));
  const fd = openSync(filePath, 'r');

  try {
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    if (read < 24 || !buffer.subarray(0, 4).equals(MAGIC)) {
      throw new Error('Not a GGUF file (bad magic)');
    }

    const version = buffer.readUInt32LE(4);
    if (version < 2 || version > 3) {
      throw new Error(`Unsupported GGUF version: ${version}`);
    }

    const cursor = new Cursor(fd, read, buffer);
    cursor.skip(4 + 4 + 8); // magic, version, tensor_count
    const kvCount = Number(cursor.uint64());

    const readValue = (type: GgufValueType): unknown => {
      switch (type) {
        case GgufValueType.UINT8: return cursor.uint8();
        case GgufValueType.INT8: return cursor.int8();
        case GgufValueType.UINT16: return cursor.uint16();
        case GgufValueType.INT16: return cursor.int16();
        case GgufValueType.UINT32: return cursor.uint32();
        case GgufValueType.INT32: return cursor.int32();
        case GgufValueType.FLOAT32: return cursor.float32();
        case GgufValueType.BOOL: return cursor.bool();
        case GgufValueType.STRING: return cursor.string();
        case GgufValueType.ARRAY: return cursor.array(readValue);
        case GgufValueType.UINT64: return cursor.uint64();
        case GgufValueType.INT64: return cursor.int64();
        case GgufValueType.FLOAT64: return cursor.float64();
        default: throw new Error(`Unknown GGUF value type: ${type}`);
      }
    };

    const metadata: Record<string, unknown> = {};
    for (let i = 0; i < kvCount; i++) {
      const key = cursor.string();
      const type = cursor.uint32() as GgufValueType;
      metadata[key] = readValue(type);
    }

    const architecture = typeof metadata['general.architecture'] === 'string'
      ? metadata['general.architecture'] as string
      : 'unknown';
    const number = (key: string): number | undefined => {
      const value = metadata[key];
      return typeof value === 'number' ? value : undefined;
    };
    const string = (key: string): string | undefined => {
      const value = metadata[key];
      return typeof value === 'string' ? value : undefined;
    };

    return {
      architecture,
      name: string('general.name'),
      contextLength: number(`${architecture}.context_length`),
      blockCount: number(`${architecture}.block_count`),
      embeddingLength: number(`${architecture}.embedding_length`),
      fileType: quantizationLabel(metadata['general.file_type'] as number | undefined),
      chatTemplate: string('tokenizer.chat_template'),
      bosToken: string('tokenizer.bos_token'),
      eosToken: string('tokenizer.eos_token'),
      metadata,
    };
  } finally {
    closeSync(fd);
  }
}

/** Cheap structural check used by the model service when scanning directories. */
export function isGGUF(filePath: string): boolean {
  try {
    const fd = openSync(filePath, 'r');
    const magic = Buffer.alloc(4);
    try {
      return readSync(fd, magic, 0, 4, 0) === 4 && magic.equals(MAGIC);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}
