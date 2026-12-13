/**
 * Fixed-capacity buffer of mono samples. Writing past capacity overwrites the oldest samples,
 * so a recording that runs long keeps its most recent `capacity` samples instead of growing.
 */
export class RingBuffer {
  private readonly data: Float32Array;
  /** Index the next sample is written to. */
  private head = 0;
  private filled = 0;

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError("RingBuffer capacity must be a positive integer");
    }
    this.data = new Float32Array(capacity);
  }

  /** Number of samples currently held (at most `capacity`). */
  get length(): number {
    return this.filled;
  }

  write(samples: Float32Array): void {
    // Only the last `capacity` samples of an oversized write can survive.
    const src =
      samples.length > this.capacity ? samples.subarray(samples.length - this.capacity) : samples;
    const first = Math.min(src.length, this.capacity - this.head);
    this.data.set(src.subarray(0, first), this.head);
    this.data.set(src.subarray(first), 0);
    this.head = (this.head + src.length) % this.capacity;
    this.filled = Math.min(this.capacity, this.filled + src.length);
  }

  /** Copy of the held samples, oldest first. */
  read(): Float32Array {
    const out = new Float32Array(this.filled);
    const start = (this.head - this.filled + this.capacity) % this.capacity;
    const first = Math.min(this.filled, this.capacity - start);
    out.set(this.data.subarray(start, start + first), 0);
    out.set(this.data.subarray(0, this.filled - first), first);
    return out;
  }

  clear(): void {
    this.head = 0;
    this.filled = 0;
  }
}
