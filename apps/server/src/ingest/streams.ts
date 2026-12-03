import { gunzipSync, gzipSync } from "node:zlib";

/**
 * Workout streams: parallel arrays, one per channel, all the same length and
 * indexed by sample. `elapsed_s` is seconds since the workout start. A missing
 * reading is NaN.
 *
 * Stored per channel as gzip(1 header byte + little-endian floats). The header is
 * 4 for 32-bit floats and 8 for 64-bit (used where precision matters).
 */
export const STREAM_CHANNELS = [
  "elapsed_s", "heart_rate", "power", "speed", "cadence", "altitude", "distance", "lat", "lng", "temperature",
] as const;
export type StreamChannel = (typeof STREAM_CHANNELS)[number];
export type Streams = Partial<Record<StreamChannel, Float64Array>>;

const WIDE: ReadonlySet<StreamChannel> = new Set(["elapsed_s", "distance", "lat", "lng"]);

export function encodeChannel(channel: StreamChannel, values: Float64Array): Buffer {
  const wide = WIDE.has(channel);
  const typed = wide ? values : Float32Array.from(values);
  const body = Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength);
  return gzipSync(Buffer.concat([Buffer.from([wide ? 8 : 4]), body]));
}

export function decodeChannel(data: Buffer): Float64Array {
  const raw = gunzipSync(data);
  const width = raw[0];
  // Copy so the floats are aligned whatever the buffer's offset is.
  const body = Uint8Array.prototype.slice.call(raw, 1).buffer;
  if (width === 8) return new Float64Array(body);
  if (width === 4) return Float64Array.from(new Float32Array(body));
  throw new Error(`Unknown stream encoding ${width}`);
}

/** Drops channels with no real readings; checks that the rest share one length. */
export function tidyStreams(streams: Streams): Streams {
  const length = streams.elapsed_s?.length;
  if (!length) return {};
  const tidy: Streams = {};
  for (const channel of STREAM_CHANNELS) {
    const values = streams[channel];
    if (!values) continue;
    if (values.length !== length) throw new Error(`Stream ${channel} has ${values.length} samples, expected ${length}`);
    if (values.some((value) => !Number.isNaN(value))) tidy[channel] = values;
  }
  return tidy;
}

/**
 * Reduces streams to at most `maxPoints` samples by averaging equal-sized buckets
 * (position and time take the bucket's first sample). For charts and assistants.
 */
export function downsample(streams: Streams, maxPoints: number): Streams {
  const length = streams.elapsed_s?.length ?? 0;
  if (length <= maxPoints) return streams;
  const bucket = length / maxPoints;
  const out: Streams = {};
  for (const channel of STREAM_CHANNELS) {
    const values = streams[channel];
    if (!values) continue;
    const reduced = new Float64Array(maxPoints);
    const pickFirst = channel === "elapsed_s" || channel === "lat" || channel === "lng" || channel === "distance";
    for (let i = 0; i < maxPoints; i++) {
      const from = Math.floor(i * bucket);
      const to = Math.max(from + 1, Math.floor((i + 1) * bucket));
      if (pickFirst) {
        let value = NaN;
        for (let j = from; j < to && Number.isNaN(value); j++) value = values[j]!;
        reduced[i] = value;
        continue;
      }
      let sum = 0;
      let count = 0;
      for (let j = from; j < to; j++) {
        const value = values[j]!;
        if (!Number.isNaN(value)) {
          sum += value;
          count++;
        }
      }
      reduced[i] = count ? sum / count : NaN;
    }
    out[channel] = reduced;
  }
  return out;
}
