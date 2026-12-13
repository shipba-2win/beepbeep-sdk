import { describe, expect, test } from "bun:test";
import { DEFAULT_CHIRP_SPEC, NEAR_ULTRASONIC_CHIRP_SPEC } from "@beep-beep/sdk";
import {
  chirpFromDraft,
  diffSettings,
  draftFromChirp,
  parseSettings,
  presetOf,
  withSelfOffset,
} from "./settings";

describe("Chirp form", () => {
  test("presets are the SDK's two Chirps", () => {
    expect(chirpFromDraft(draftFromChirp(DEFAULT_CHIRP_SPEC, "audible"))).toEqual({
      ok: true,
      chirp: DEFAULT_CHIRP_SPEC,
    });
    expect(presetOf(NEAR_ULTRASONIC_CHIRP_SPEC)).toBe("ultrasonic");
    expect(presetOf({ ...DEFAULT_CHIRP_SPEC, f1Hz: 5000 })).toBe("custom");
  });

  test("a custom Chirp is validated with the protocol schema", () => {
    const draft = draftFromChirp({ f0Hz: 3000, f1Hz: 8000, durationMs: 80, fadeMs: 8 });
    expect(chirpFromDraft(draft)).toMatchObject({ ok: true, chirp: { f1Hz: 8000 } });
    expect(chirpFromDraft({ ...draft, f1Hz: "3000" })).toMatchObject({ ok: false });
    expect(chirpFromDraft({ ...draft, fadeMs: "50" })).toMatchObject({ ok: false });
    expect(chirpFromDraft({ ...draft, f0Hz: "99" })).toMatchObject({ ok: false });
    expect(chirpFromDraft({ ...draft, durationMs: "" })).toMatchObject({ ok: false });
    expect(chirpFromDraft({ ...draft, f0Hz: "abc" })).toMatchObject({ ok: false });
  });
});

describe("device settings", () => {
  test("blank fields give the defaults, and no detection overrides", () => {
    const { settings, errors } = parseSettings({});
    expect(errors).toEqual({});
    expect(settings).toMatchObject({
      repeats: 3,
      toleranceCm: 10,
      maxRangeCm: 1000,
      maxSelfOffsetCm: 40,
      selfOffsetCm: 0,
    });
    expect(settings.detection).toEqual({});
    expect(settings.tracker.windowSize).toBe(7);
  });

  test("filled detection fields are passed on, the rest stay unset", () => {
    const { settings } = parseSettings({
      "detection.firstArrivalRatio": "0.6",
      "detection.minSeparation": "4000",
      "detection.firstArrivalMethod": "amplitude",
    });
    expect(settings.detection).toEqual({
      firstArrivalRatio: 0.6,
      minSeparation: 4000,
      firstArrivalMethod: "amplitude",
    });
  });

  test("bad values are reported and fall back to the default", () => {
    const { settings, errors } = parseSettings({
      repeats: "0",
      toleranceCm: "abc",
      "detection.minSeparation": "1.5",
      "detection.firstArrivalMethod": "magic",
    });
    expect(Object.keys(errors).sort()).toEqual([
      "detection.firstArrivalMethod",
      "detection.minSeparation",
      "repeats",
      "toleranceCm",
    ]);
    expect(settings.repeats).toBe(3);
    expect(settings.detection).toEqual({});
  });

  test("diff names what changed, with defaults shown as such", () => {
    const a = parseSettings({}).settings;
    const b = parseSettings({ repeats: "5", "detection.minSeparation": "100" }).settings;
    expect(diffSettings(a, b)).toEqual({
      repeats: { from: 3, to: 5 },
      "detection.minSeparation": { from: "default", to: 100 },
    });
    expect(diffSettings(a, a)).toEqual({});
  });
});

describe("Self-offset storage", () => {
  test("a solved offset is stored rounded and read back as the device's setting", () => {
    const raw = withSelfOffset({ repeats: "5" }, 12.34);
    expect(raw).toEqual({ repeats: "5", selfOffsetCm: "12.3" });
    expect(parseSettings(raw).settings).toMatchObject({ selfOffsetCm: 12.3, repeats: 5 });
    expect(parseSettings(withSelfOffset(raw, 0)).settings.selfOffsetCm).toBe(0);
  });
});
