/**
 * Near-duplicate detection for mindchunks. Ported from Zephyr memory-v2
 * (apps/api/src/core/memory/embed.ts).
 *
 * Character trigrams and word tokens hashed into a fixed-size vector, L2-normalized:
 * dependency-free, deterministic, no spend. Measured: identical 1.00, case/spacing changes
 * 0.97, a one-word edit 0.95, a real rewording 0.67. At 0.92 it catches near-verbatim
 * repeats, not rewordings; the threshold stays high because a small edit can also be a
 * contradicting fact.
 */

import { createHash } from "node:crypto";

export const HASHED_DIMENSIONS = 512;
export const DUPLICATE_THRESHOLD = 0.92;

function bucket(feature: string, dims: number): { index: number; sign: number } {
  const h = createHash("sha1").update(feature).digest();
  // signed hashing keeps collisions from only ever adding up
  return { index: h.readUInt32LE(0) % dims, sign: (h[4] ?? 0) & 1 ? 1 : -1 };
}

export function normalizeText(text: string): string {
  return text.toLowerCase().replaceAll(/\s+/g, " ").trim();
}

export function embed(text: string, dims = HASHED_DIMENSIONS): Float32Array {
  const v = new Float32Array(dims);
  const norm = normalizeText(text);
  const add = (feature: string, w: number) => {
    const { index, sign } = bucket(feature, dims);
    v[index] = (v[index] ?? 0) + sign * w;
  };
  const padded = ` ${norm} `;
  for (let i = 0; i + 3 <= padded.length; i++) add("c:" + padded.slice(i, i + 3), 1);
  // whole tokens weigh more: identifiers, commands and paths are what a chunk is about
  for (const word of norm.split(/[^a-z0-9_./-]+/).filter((w) => w.length > 1)) {
    add("w:" + word, 2);
  }
  let sum = 0;
  for (const x of v) sum += x * x;
  const len = Math.sqrt(sum) || 1;
  for (let i = 0; i < dims; i++) v[i] = (v[i] ?? 0) / len;
  return v;
}

/** cosine similarity of two L2-normalized vectors */
export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) throw new Error("vectors of different dimensions");
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += (a[i] ?? 0) * (b[i] ?? 0);
  return dot;
}

/** the most similar candidate at or above `threshold`, or null */
export function nearestDuplicate(
  text: string,
  candidates: readonly { id: string; text: string }[],
  threshold = DUPLICATE_THRESHOLD,
): { id: string; score: number } | null {
  const q = embed(text);
  let best: { id: string; score: number } | null = null;
  for (const c of candidates) {
    const score = cosine(q, embed(c.text));
    if (score >= threshold && (!best || score > best.score)) best = { id: c.id, score };
  }
  return best;
}

/** the text a mindchunk is compared and hashed by */
export function chunkText(summary: string, context: string): string {
  return `${summary}\n${context}`;
}

export function contentHash(summary: string, context: string): string {
  return createHash("sha256")
    .update(normalizeText(summary))
    .update("\u0000")
    .update(normalizeText(context))
    .digest("hex");
}
