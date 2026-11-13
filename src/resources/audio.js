/**
 * 最小、可核验的 PCM WAV 解析。
 *
 * 这里刻意不做格式嗅探或依赖解码器：只接受 RIFF/WAVE、PCM 整数采样、
 * 有界采样率/声道/位深，并且数据块必须在文件内。任何未知格式返回 null，
 * 由调用方给出本地占位，而不是猜测时长或把音频谎称为图片。
 */
const MIN_SAMPLE_RATE = 8_000;
const MAX_SAMPLE_RATE = 96_000;
const MAX_CHANNELS = 2;
const MAX_CHUNKS = 32;

function isPcmFormat(audioFormat) {
  return audioFormat === 1;
}

function safeDurationMs(dataBytes, byteRate) {
  if (!Number.isSafeInteger(dataBytes) || dataBytes <= 0) return null;
  if (!Number.isSafeInteger(byteRate) || byteRate <= 0) return null;
  const duration = (dataBytes / byteRate) * 1000;
  if (!Number.isFinite(duration) || duration <= 0) return null;
  return Math.round(duration);
}

export function inspectWav(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 44) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  const wave = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (riff !== "RIFF" || wave !== "WAVE") return null;
  const riffSize = view.getUint32(4, true);
  if (riffSize < 36) return null;
  const riffEnd = 8 + riffSize;
  if (riffEnd > bytes.length) return null;

  let offset = 12;
  let format = null;
  let dataBytes = null;
  let dataStart = null;
  let chunks = 0;
  while (offset + 8 <= riffEnd) {
    chunks += 1;
    if (chunks > MAX_CHUNKS) return null;
    const id = String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3],
    );
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (body + size > riffEnd) return null;
    if (id === "fmt " && format === null) {
      if (size < 16) return null;
      const audioFormat = view.getUint16(body, true);
      const channels = view.getUint16(body + 2, true);
      const sampleRate = view.getUint32(body + 4, true);
      const byteRate = view.getUint32(body + 8, true);
      const blockAlign = view.getUint16(body + 12, true);
      const bitsPerSample = view.getUint16(body + 14, true);
      if (!isPcmFormat(audioFormat)) return null;
      if (channels < 1 || channels > MAX_CHANNELS) return null;
      if (
        sampleRate < MIN_SAMPLE_RATE ||
        sampleRate > MAX_SAMPLE_RATE
      ) {
        return null;
      }
      if (![8, 16, 24, 32].includes(bitsPerSample)) return null;
      const expectedAlign = channels * (bitsPerSample / 8);
      if (blockAlign !== expectedAlign) return null;
      if (byteRate !== sampleRate * blockAlign) return null;
      format = {
        sampleRate,
        channels,
        bitsPerSample,
        byteRate,
        blockAlign,
      };
    } else if (id === "data" && dataBytes === null) {
      dataBytes = size;
      dataStart = body;
    }
    offset = body + size + (size % 2);
  }
  if (!format || dataBytes === null) return null;
  const durationMs = safeDurationMs(dataBytes, format.byteRate);
  if (durationMs === null) return null;
  return {
    mime: "audio/wav",
    extension: "wav",
    durationMs,
    sampleRate: format.sampleRate,
    channels: format.channels,
    bitsPerSample: format.bitsPerSample,
    dataBytes,
    dataOffset: dataStart,
  };
}

export const WAV_LIMITS = Object.freeze({
  minSampleRate: MIN_SAMPLE_RATE,
  maxSampleRate: MAX_SAMPLE_RATE,
  maxChannels: MAX_CHANNELS,
});
