import { describe, expect, test } from "bun:test";
import {
  ChirpSpec,
  DEFAULT_CHIRP_SPEC,
  encodeMessage,
  fixtures,
  HealthResponse,
  NEAR_ULTRASONIC_CHIRP_SPEC,
  parseClientMessage,
  parseServerMessage,
  RoundAborted,
  RoundResult,
  SessionCode,
  SessionState,
} from "./index";

describe("fixtures", () => {
  test("every fixture validates against its schema", () => {
    expect(SessionState.parse(fixtures.sessionState)).toEqual(fixtures.sessionState);
    expect(SessionState.parse(fixtures.sessionStateDuringRound)).toBeTruthy();
    expect(RoundResult.parse(fixtures.roundResult)).toEqual(fixtures.roundResult);
    expect(RoundResult.parse(fixtures.roundResultPartial)).toEqual(fixtures.roundResultPartial);
    expect(RoundAborted.parse(fixtures.roundAborted)).toEqual(fixtures.roundAborted);
    expect(HealthResponse.parse(fixtures.health)).toEqual(fixtures.health);
  });

  test.each(Object.entries(fixtures.clientMessages))("client message %s parses", (_, m) => {
    expect(parseClientMessage(encodeMessage(m))).toMatchObject({ ok: true });
  });

  test.each(Object.entries(fixtures.serverMessages))("server message %s parses", (_, m) => {
    expect(parseServerMessage(encodeMessage(m))).toEqual({ ok: true, message: m });
  });

  test("round fixture distances follow from its reports (BeepBeep formula)", () => {
    const c = 34_300; // cm/s
    const { reports, distances } = fixtures.roundResult;
    const at = (peerId: string, emitterId: string) => {
      const r = reports.find((x) => x.peerId === peerId);
      const d = r?.detections.find((x) => x.emitterId === emitterId);
      if (!r || !d) throw new Error("missing detection");
      return d.sampleIndex / r.sampleRate;
    };
    for (const { a, b, cm } of distances) {
      const intervalA = at(a, b) - at(a, a);
      const intervalB = at(b, b) - at(b, a);
      expect((c / 2) * (intervalA - intervalB)).toBeCloseTo(cm, 0);
    }
  });

  test("round fixture layout reproduces its distances", () => {
    const { layout, distances } = fixtures.roundResult;
    const at = (id: string) => {
      const p = layout?.find((x) => x.peerId === id);
      if (!p) throw new Error("missing position");
      return p;
    };
    for (const { a, b, cm } of distances) {
      expect(Math.hypot(at(a).x - at(b).x, at(a).y - at(b).y)).toBeCloseTo(cm, 0);
    }
  });
});

describe("Round subsets and partial results", () => {
  test("round.request parses without peers (every Ready Peer) and with a subset", () => {
    expect(parseClientMessage({ type: "round.request" })).toEqual({
      ok: true,
      message: { type: "round.request" },
    });
    expect(parseClientMessage({ type: "round.request", peers: ["p_a", "p_b"] })).toEqual({
      ok: true,
      message: { type: "round.request", peers: ["p_a", "p_b"] },
    });
  });

  test("round.request rejects a peers list that isn't an array of ids", () => {
    expect(parseClientMessage({ type: "round.request", peers: "p_a" }).ok).toBe(false);
    expect(parseClientMessage({ type: "round.request", peers: [1, 2] }).ok).toBe(false);
  });

  test("a round.result from an older server (no `dropped`) still parses, unchanged", () => {
    const { dropped: _, ...old } = fixtures.roundResultPartial;
    const legacy = {
      type: "round.result",
      result: { ...old, distances: fixtures.roundResult.distances },
    };
    const parsed = parseServerMessage(legacy);
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.message.type === "round.result") {
      expect("dropped" in parsed.message.result).toBe(false);
    }
    expect(RoundResult.parse(fixtures.roundResult)).not.toHaveProperty("dropped");
  });

  test("dropped pairs carry one of three reasons", () => {
    const withReason = (reason: string) =>
      RoundResult.safeParse({
        ...fixtures.roundResultPartial,
        dropped: [{ a: "p_laptop", b: "p_iphone", reason }],
      }).success;
    expect(withReason("low-confidence")).toBe(true);
    expect(withReason("missing-detection")).toBe(true);
    expect(withReason("inconsistent")).toBe(true);
    expect(withReason("deaf")).toBe(false);
    expect(
      RoundResult.safeParse({
        ...fixtures.roundResultPartial,
        dropped: [{ a: "p_laptop", b: "p_iphone" }],
      }).success,
    ).toBe(false);
  });

  test("the partial fixture is partial: dropped pairs are absent from distances", () => {
    const { distances, dropped } = fixtures.roundResultPartial;
    for (const d of dropped ?? []) {
      expect(distances.some((x) => [x.a, x.b].sort().join() === [d.a, d.b].sort().join())).toBe(
        false,
      );
    }
  });
});

describe("client message parsing", () => {
  test("applies defaults", () => {
    const r = parseClientMessage({ type: "session.join", code: "K7PX2M", name: "A" });
    expect(r).toEqual({
      ok: true,
      message: { type: "session.join", code: "K7PX2M", name: "A", role: "peer" },
    });
  });

  test("rejects non-JSON with a readable error", () => {
    expect(parseClientMessage("{nope")).toEqual({ ok: false, error: "message is not valid JSON" });
  });

  test("rejects unknown types", () => {
    expect(parseClientMessage({ type: "round.result" }).ok).toBe(false);
  });

  test("rejects bad fields and names the path", () => {
    const r = parseClientMessage({ type: "session.join", code: "k7px2m", name: "A" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("code");
  });

  test("rejects server messages", () => {
    expect(parseClientMessage(fixtures.serverMessages.welcome).ok).toBe(false);
  });
});

describe("domain rules", () => {
  test("session codes exclude ambiguous characters", () => {
    expect(SessionCode.safeParse("K7PX2M").success).toBe(true);
    expect(SessionCode.safeParse("K7PX0M").success).toBe(false);
    expect(SessionCode.safeParse("K7PXIM").success).toBe(false);
    expect(SessionCode.safeParse("K7PX2").success).toBe(false);
  });

  test("built-in chirp specs are valid; invalid ones are rejected", () => {
    expect(ChirpSpec.safeParse(DEFAULT_CHIRP_SPEC).success).toBe(true);
    expect(ChirpSpec.safeParse(NEAR_ULTRASONIC_CHIRP_SPEC).success).toBe(true);
    expect(ChirpSpec.safeParse({ ...DEFAULT_CHIRP_SPEC, f1Hz: 2000 }).success).toBe(false);
    expect(ChirpSpec.safeParse({ ...DEFAULT_CHIRP_SPEC, fadeMs: 30 }).success).toBe(false);
  });
});
