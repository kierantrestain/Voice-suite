import type { AutomaticSpeechRecognitionPipeline } from '@huggingface/transformers';
import type { KokoroTTS } from 'kokoro-js';
import ortLoader from '@ort-dist/ort-wasm-simd-threaded.jsep.mjs?url';
import ortWasm from '@ort-dist/ort-wasm-simd-threaded.jsep.wasm?url';
import { encodeWav } from '@shared/utils/audioTrim';
import { readMono } from './audio';

const KOKORO = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const WHISPER = 'Xenova/whisper-tiny.en';
const WHISPER_REVISION = '79fb389fc764e7c395bd330e9531d9d32ada7049';

type GpuNavigator = Navigator & { gpu?: { requestAdapter(): Promise<unknown> } };
let gpuAdapter: Promise<boolean> | undefined;

/**
 * WebGPU only when the browser actually grants an adapter. Many browsers expose
 * `navigator.gpu` without one (no GPU, blocklisted driver, headless), and a
 * failed WebGPU session can leave the runtime unable to start WebAssembly.
 */
async function browserDevice(): Promise<'webgpu' | 'wasm'> {
  gpuAdapter ??= (async () => {
    try {
      return Boolean(await (navigator as GpuNavigator).gpu?.requestAdapter());
    } catch {
      return false;
    }
  })();
  return (await gpuAdapter) ? 'webgpu' : 'wasm';
}

let speech: { model: KokoroTTS; device: 'webgpu' | 'wasm' } | undefined;
let transcription: AutomaticSpeechRecognitionPipeline | undefined;

/** Model files live in the browser's Cache Storage under these names. */
const MODEL_CACHES = ['transformers-cache', 'kokoro-voices'];

export type DownloadProgress = { loaded: number; total: number };
export type LocalRun = { onProgress?: (progress: DownloadProgress) => void; signal?: AbortSignal };

const cancelled = () => new DOMException('Cancelled', 'AbortError');
export const isCancelled = (error: unknown) =>
  error instanceof DOMException && error.name === 'AbortError';

/**
 * Sums byte progress across a model's files. Throwing from the callback stops
 * the download stream, and an unfinished file is never written to the cache.
 */
function progress({ onProgress, signal }: LocalRun) {
  const files = new Map<string, DownloadProgress>();
  return (event: { status: string; file?: string; loaded?: number; total?: number }) => {
    if (signal?.aborted) throw cancelled();
    if (event.status !== 'progress' || !event.file || !event.total) return;
    files.set(event.file, { loaded: event.loaded ?? 0, total: event.total });
    let loaded = 0;
    let total = 0;
    for (const file of files.values()) {
      loaded += file.loaded;
      total += file.total;
    }
    onProgress?.({ loaded, total });
  };
}

/** Use the runtime files deployed with this site, never a third-party CDN. */
async function runtime() {
  const transformers = await import('@huggingface/transformers');
  const wasm = transformers.env.backends.onnx.wasm;
  if (wasm)
    wasm.wasmPaths = {
      mjs: new URL(ortLoader, location.href).href,
      wasm: new URL(ortWasm, location.href).href,
    };
  return transformers;
}

async function loadSpeech(device: 'webgpu' | 'wasm', run: LocalRun) {
  if (speech?.device === device) return speech.model;
  await speech?.model.model.dispose();
  speech = undefined;
  await runtime();
  const { KokoroTTS } = await import('kokoro-js');
  const model = await KokoroTTS.from_pretrained(KOKORO, {
    dtype: 'q8',
    device,
    progress_callback: progress(run),
  });
  speech = { model, device };
  return model;
}

async function loadTranscription(run: LocalRun) {
  if (transcription) return transcription;
  const { pipeline, env } = await runtime();
  env.allowLocalModels = false;
  // The quantized Whisper decoder can emit corrupt tokens on WebGPU.
  const model = await pipeline<'automatic-speech-recognition'>(
    'automatic-speech-recognition',
    WHISPER,
    {
      dtype: 'q8',
      device: 'wasm',
      revision: WHISPER_REVISION,
      progress_callback: progress(run),
    },
  );
  transcription = model;
  return model;
}

async function runLocal<T>(work: (device: 'webgpu' | 'wasm') => Promise<T>): Promise<T> {
  const device = await browserDevice();
  if (device === 'wasm') return work(device);
  try {
    return await work(device);
  } catch (error) {
    if (isCancelled(error)) throw error;
    return work('wasm');
  }
}

/** Bytes of model files this browser has saved for Free Browser Mode. */
export async function browserModelBytes(): Promise<number> {
  if (typeof caches === 'undefined') return 0;
  let bytes = 0;
  for (const name of MODEL_CACHES) {
    if (!(await caches.has(name))) continue;
    const cache = await caches.open(name);
    for (const request of await cache.keys()) {
      const response = await cache.match(request);
      const length = Number(response?.headers.get('content-length'));
      bytes +=
        Number.isFinite(length) && length > 0 ? length : ((await response?.blob())?.size ?? 0);
    }
  }
  return bytes;
}

/** Unload the models and delete their saved files from this browser. */
export async function clearBrowserModels() {
  await speech?.model.model.dispose();
  speech = undefined;
  await transcription?.dispose();
  transcription = undefined;
  if (typeof caches !== 'undefined')
    await Promise.all(MODEL_CACHES.map((name) => caches.delete(name)));
}

function syntheticWav(samples: Float32Array, sampleRate: number) {
  const audio = encodeWav(samples, sampleRate);
  const label = new TextEncoder().encode('AI-generated speech by Voice Suite\0');
  const length = 20 + label.length + (label.length % 2);
  const chunk = new ArrayBuffer(length);
  const bytes = new Uint8Array(chunk);
  const view = new DataView(chunk);
  const encoder = new TextEncoder();
  bytes.set(encoder.encode('LIST'), 0);
  view.setUint32(4, length - 8, true);
  bytes.set(encoder.encode('INFOICMT'), 8);
  view.setUint32(16, label.length, true);
  bytes.set(label, 20);
  new DataView(audio).setUint32(4, audio.byteLength + length - 8, true);
  return new Blob([audio, chunk], { type: 'audio/wav' });
}

export async function generateInBrowser(
  text: string,
  voice: 'af_heart' | 'bm_george',
  run: LocalRun = {},
) {
  if (transcription) {
    await transcription.dispose();
    transcription = undefined;
  }
  return runLocal(async (device) => {
    const model = await loadSpeech(device, run);
    // Sentence streaming avoids silently truncating Kokoro's tokenizer at its context limit.
    const { TextSplitterStream } = await import('kokoro-js');
    const sentences = new TextSplitterStream();
    sentences.push(text);
    sentences.close();
    const chunks: Float32Array<ArrayBufferLike>[] = [];
    for await (const result of model.stream(sentences, { voice })) {
      if (run.signal?.aborted) throw cancelled();
      chunks.push(result.audio.audio);
    }
    const samples = new Float32Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      samples.set(chunk, offset);
      offset += chunk.length;
    }
    if (samples.length === 0) throw new Error('No audio produced');
    return syntheticWav(samples, 24_000);
  });
}

export async function transcribeInBrowser(recording: Blob, run: LocalRun = {}) {
  if (speech) {
    await speech.model.model.dispose();
    speech = undefined;
  }
  const samples = await readMono(recording, 16_000);
  const model = await loadTranscription(run);
  if (run.signal?.aborted) throw cancelled();
  const result = await model(samples, { chunk_length_s: 25, stride_length_s: 4 });
  return Array.isArray(result)
    ? result
        .map(({ text }) => text)
        .join(' ')
        .trim()
    : result.text.trim();
}
