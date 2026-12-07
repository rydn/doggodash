// Binary formats of the behaviour tables (phase 6, docs/phase6-design.md s2.5): behaviour sample
// vectors are IEEE 754 half floats (f16 little-endian, 2 bytes per value) and poses are
// POSE_KEYPOINTS x (x, y, score) f32 little-endian (POSE_BYTES). Pure, no DB access.
import { POSE_BYTES, POSE_KEYPOINTS } from "@doggodash/db";

/** One keypoint: [x, y, score]. */
export type Keypoint = [number, number, number];

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

/** Nearest-even f16 bits of a float (overflow -> infinity, NaN kept). */
export function toHalf(value: number): number {
  f32[0] = value;
  const x = u32[0] as number;
  const sign = (x >>> 16) & 0x8000;
  const exp = (x >>> 23) & 0xff;
  let mant = x & 0x7fffff;
  if (exp === 0xff) return sign | 0x7c00 | (mant !== 0 ? 0x200 : 0);
  const e = exp - 127 + 15;
  if (e >= 0x1f) return sign | 0x7c00;
  if (e <= 0) {
    if (e < -10) return sign;
    mant |= 0x800000;
    const shift = 14 - e;
    let half = mant >>> shift;
    const rem = mant & ((1 << shift) - 1);
    const mid = 1 << (shift - 1);
    if (rem > mid || (rem === mid && (half & 1) === 1)) half += 1;
    return sign | half;
  }
  let half = (e << 10) | (mant >>> 13);
  const rem = mant & 0x1fff;
  if (rem > 0x1000 || (rem === 0x1000 && (half & 1) === 1)) half += 1;
  return sign | half;
}

/** The float value of f16 bits. */
export function fromHalf(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exp = (bits >>> 10) & 0x1f;
  const mant = bits & 0x3ff;
  if (exp === 0) return sign * mant * 2 ** -24;
  if (exp === 0x1f) return mant === 0 ? sign * Number.POSITIVE_INFINITY : Number.NaN;
  return sign * (1 + mant / 1024) * 2 ** (exp - 15);
}

/** f16 little-endian BLOB of the values. */
export function halfBlob(values: ArrayLike<number>): Buffer {
  const out = Buffer.alloc(values.length * 2);
  for (let i = 0; i < values.length; i++) out.writeUInt16LE(toHalf(values[i] ?? 0), i * 2);
  return out;
}

/** The values of an f16 little-endian BLOB. */
export function floatsOfHalfBlob(blob: Uint8Array): Float32Array {
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const out = new Float32Array(Math.floor(blob.byteLength / 2));
  for (let i = 0; i < out.length; i++) out[i] = fromHalf(view.getUint16(i * 2, true));
  return out;
}

/** Base64 of the values as little-endian f32 (the protocol's `vector` format). */
export function f32Base64(values: ArrayLike<number>): string {
  const out = Buffer.alloc(values.length * 4);
  for (let i = 0; i < values.length; i++) out.writeFloatLE(values[i] ?? 0, i * 4);
  return out.toString("base64");
}

/** POSE_BYTES BLOB of POSE_KEYPOINTS keypoints (x, y, score), or null for another length. */
export function poseBlob(keypoints: readonly (readonly number[])[]): Buffer | null {
  if (keypoints.length !== POSE_KEYPOINTS) return null;
  const out = Buffer.alloc(POSE_BYTES);
  for (let k = 0; k < POSE_KEYPOINTS; k++) {
    const kp = keypoints[k] as readonly number[];
    for (let j = 0; j < 3; j++) {
      const v = kp[j] ?? 0;
      out.writeFloatLE(Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0, (k * 3 + j) * 4);
    }
  }
  return out;
}

/** Keypoints of a pose BLOB, or null when it is not POSE_BYTES long. */
export function keypointsOfBlob(blob: Uint8Array | null): Keypoint[] | null {
  if (blob === null || blob.byteLength !== POSE_BYTES) return null;
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const out: Keypoint[] = [];
  for (let k = 0; k < POSE_KEYPOINTS; k++) {
    const at = k * 12;
    out.push([
      view.getFloat32(at, true),
      view.getFloat32(at + 4, true),
      view.getFloat32(at + 8, true),
    ]);
  }
  return out;
}
