import { describe, expect, test } from "bun:test";
import { RingBuffer } from "./ring-buffer";

const f = (...xs: number[]) => Float32Array.from(xs);

describe("RingBuffer", () => {
  test("reads back what was written, in order", () => {
    const ring = new RingBuffer(8);
    ring.write(f(1, 2, 3));
    ring.write(f(4, 5));
    expect(Array.from(ring.read())).toEqual([1, 2, 3, 4, 5]);
    expect(ring.length).toBe(5);
  });

  test("overwrites the oldest samples when full, across the wrap point", () => {
    const ring = new RingBuffer(4);
    ring.write(f(1, 2, 3));
    ring.write(f(4, 5, 6));
    expect(Array.from(ring.read())).toEqual([3, 4, 5, 6]);
    expect(ring.length).toBe(4);
  });

  test("keeps only the tail of a write larger than the capacity", () => {
    const ring = new RingBuffer(3);
    ring.write(f(1));
    ring.write(f(2, 3, 4, 5, 6));
    expect(Array.from(ring.read())).toEqual([4, 5, 6]);
  });

  test("clear empties it and it is reusable", () => {
    const ring = new RingBuffer(3);
    ring.write(f(1, 2, 3, 4));
    ring.clear();
    expect(ring.length).toBe(0);
    expect(ring.read().length).toBe(0);
    ring.write(f(9));
    expect(Array.from(ring.read())).toEqual([9]);
  });

  test("read returns a copy", () => {
    const ring = new RingBuffer(3);
    ring.write(f(1, 2));
    ring.read()[0] = 99;
    expect(Array.from(ring.read())).toEqual([1, 2]);
  });

  test("rejects a bad capacity", () => {
    expect(() => new RingBuffer(0)).toThrow(RangeError);
  });
});
