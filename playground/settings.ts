import {
  type ChirpSpec,
  ChirpSpec as ChirpSpecSchema,
  DEFAULT_CHIRP_SPEC,
  type DetectOptions,
  NEAR_ULTRASONIC_CHIRP_SPEC,
} from "@beep-beep/sdk";

// --- Chirp (shared through the room) ---------------------------------------------------------

export type ChirpPreset = "audible" | "ultrasonic" | "custom";

export const CHIRP_PRESETS: Record<Exclude<ChirpPreset, "custom">, ChirpSpec> = {
  audible: DEFAULT_CHIRP_SPEC,
  ultrasonic: NEAR_ULTRASONIC_CHIRP_SPEC,
};

/** The Chirp form as typed: strings, so a half-typed value is kept and can be reported. */
export interface ChirpDraft {
  preset: ChirpPreset;
  f0Hz: string;
  f1Hz: string;
  durationMs: string;
  fadeMs: string;
}

export function draftFromChirp(chirp: ChirpSpec, preset: ChirpPreset = "custom"): ChirpDraft {
  return {
    preset,
    f0Hz: String(chirp.f0Hz),
    f1Hz: String(chirp.f1Hz),
    durationMs: String(chirp.durationMs),
    fadeMs: String(chirp.fadeMs),
  };
}

/** The preset a Chirp equals, or `custom`. */
export function presetOf(chirp: ChirpSpec): ChirpPreset {
  for (const [name, spec] of Object.entries(CHIRP_PRESETS)) {
    if (JSON.stringify(spec) === JSON.stringify(chirp)) return name as ChirpPreset;
  }
  return "custom";
}

/** The Chirp a draft describes, validated with the protocol's schema. */
export function chirpFromDraft(
  draft: ChirpDraft,
): { ok: true; chirp: ChirpSpec } | { ok: false; error: string } {
  if (draft.preset !== "custom") return { ok: true, chirp: CHIRP_PRESETS[draft.preset] };
  const numbers = {
    f0Hz: Number(draft.f0Hz),
    f1Hz: Number(draft.f1Hz),
    durationMs: Number(draft.durationMs),
    fadeMs: Number(draft.fadeMs),
  };
  for (const [k, v] of Object.entries(numbers)) {
    if (!Number.isFinite(v) || (draft as unknown as Record<string, string>)[k]?.trim() === "") {
      return { ok: false, error: `${k} must be a number` };
    }
  }
  const parsed = ChirpSpecSchema.safeParse(numbers);
  if (parsed.success) return { ok: true, chirp: parsed.data };
  return { ok: false, error: parsed.error.issues.map((i) => i.message).join("; ") };
}

// --- Per-device settings ---------------------------------------------------------------------

export interface DeviceSettings {
  /** Rounds per Measure and Calibrate press. */
  repeats: number;
  /** `MeasureOptions.consistency`: triangle tolerance, and the largest plausible distance. */
  toleranceCm: number;
  maxRangeCm: number;
  /** `CalibrateOptions.maxSelfOffsetCm`. */
  maxSelfOffsetCm: number;
  /** Distance between this device's speaker and microphone. Needs a fresh client to apply. */
  selfOffsetCm: number;
  tracker: {
    windowSize: number;
    minGateCm: number;
    gateSpreads: number;
    followRounds: number;
    measurementNoiseCm: number;
    processNoiseCm: number;
    staleAfterMs: number;
  };
  /** Only the fields that were filled in; the SDK's defaults apply to the rest. */
  detection: Partial<DetectOptions>;
}

interface NumberField {
  key: string;
  label: string;
  /** Value used when the field is blank. `undefined`: the field is optional and passed on as unset. */
  def: number | undefined;
  min: number;
  max: number;
  int?: boolean;
  title?: string;
}

const FIELDS: NumberField[] = [
  { key: "repeats", label: "Rounds per measurement", def: 3, min: 1, max: 20, int: true },
  { key: "toleranceCm", label: "Consistency tolerance (cm)", def: 10, min: 0, max: 1000 },
  { key: "maxRangeCm", label: "Max range (cm)", def: 1000, min: 1, max: 100_000 },
  { key: "maxSelfOffsetCm", label: "Max Self-offset (cm)", def: 40, min: 0, max: 200 },
  {
    key: "selfOffsetCm",
    label: "Self-offset (cm)",
    def: 0,
    min: 0,
    max: 200,
    title: "Rejoins the room with a fresh client. Calibrate fills this in.",
  },
  { key: "tracker.windowSize", label: "Tracker window", def: 7, min: 3, max: 100, int: true },
  { key: "tracker.minGateCm", label: "Tracker min gate (cm)", def: 5, min: 0, max: 1000 },
  { key: "tracker.gateSpreads", label: "Tracker gate (spreads)", def: 3, min: 0.1, max: 100 },
  {
    key: "tracker.followRounds",
    label: "Tracker follow Rounds",
    def: 3,
    min: 2,
    max: 100,
    int: true,
  },
  {
    key: "tracker.measurementNoiseCm",
    label: "Tracker measurement noise (cm)",
    def: 2,
    min: 0.01,
    max: 1000,
  },
  {
    key: "tracker.processNoiseCm",
    label: "Tracker process noise (cm)",
    def: 0.25,
    min: 0.001,
    max: 1000,
  },
  {
    key: "tracker.staleAfterMs",
    label: "Tracker stale after (ms)",
    def: 15_000,
    min: 100,
    max: 3_600_000,
    int: true,
  },
  {
    key: "detection.minSeparation",
    label: "Detection min separation (samples)",
    def: undefined,
    min: 1,
    max: 10_000_000,
    int: true,
    title: "Blank: half a Slot",
  },
  {
    key: "detection.firstArrivalWindow",
    label: "Detection first-arrival window (samples)",
    def: undefined,
    min: 0,
    max: 100_000,
    int: true,
    title: "Blank: 20 ms",
  },
  {
    key: "detection.firstArrivalRatio",
    label: "Detection first-arrival ratio",
    def: undefined,
    min: 0,
    max: 1,
    title: "Blank: 0.4 (sharpness)",
  },
  {
    key: "detection.firstArrivalMinPnr",
    label: "Detection first-arrival min PNR",
    def: undefined,
    min: 0,
    max: 1000,
    title: "Blank: 4",
  },
  {
    key: "detection.sharpnessVicinity",
    label: "Detection sharpness vicinity (samples)",
    def: undefined,
    min: 1,
    max: 100_000,
    int: true,
    title: "Blank: half the template",
  },
];

/** Raw form values by field key (plus `detection.firstArrivalMethod`), as typed and stored. */
export type RawSettings = Record<string, string>;

const METHOD_KEY = "detection.firstArrivalMethod";

export interface ParsedSettings {
  settings: DeviceSettings;
  /** Problems by field key; a field with a problem keeps its default in `settings`. */
  errors: Record<string, string>;
}

/** Turn typed values into settings: blank means the default, a bad value is reported and ignored. */
export function parseSettings(raw: RawSettings): ParsedSettings {
  const errors: Record<string, string> = {};
  const values: Record<string, number | undefined> = {};
  for (const f of FIELDS) {
    const text = (raw[f.key] ?? "").trim();
    if (text === "") {
      values[f.key] = f.def;
      continue;
    }
    const n = Number(text);
    if (!Number.isFinite(n) || n < f.min || n > f.max || (f.int && !Number.isInteger(n))) {
      errors[f.key] = `${f.label}: ${f.int ? "an integer" : "a number"} from ${f.min} to ${f.max}`;
      values[f.key] = f.def;
    } else values[f.key] = n;
  }
  const num = (k: string): number => values[k] as number;
  const detection: Partial<DetectOptions> = {};
  for (const f of FIELDS) {
    const v = values[f.key];
    if (f.key.startsWith("detection.") && v !== undefined) {
      (detection as Record<string, number>)[f.key.slice("detection.".length)] = v;
    }
  }
  const method = (raw[METHOD_KEY] ?? "").trim();
  if (method === "sharpness" || method === "amplitude") detection.firstArrivalMethod = method;
  else if (method !== "") errors[METHOD_KEY] = "first-arrival method: sharpness or amplitude";
  return {
    errors,
    settings: {
      repeats: num("repeats"),
      toleranceCm: num("toleranceCm"),
      maxRangeCm: num("maxRangeCm"),
      maxSelfOffsetCm: num("maxSelfOffsetCm"),
      selfOffsetCm: num("selfOffsetCm"),
      tracker: {
        windowSize: num("tracker.windowSize"),
        minGateCm: num("tracker.minGateCm"),
        gateSpreads: num("tracker.gateSpreads"),
        followRounds: num("tracker.followRounds"),
        measurementNoiseCm: num("tracker.measurementNoiseCm"),
        processNoiseCm: num("tracker.processNoiseCm"),
        staleAfterMs: num("tracker.staleAfterMs"),
      },
      detection,
    },
  };
}

/** The stored form values with the Self-offset replaced (rounded to 0.1 cm). */
export function withSelfOffset(raw: RawSettings, cm: number): RawSettings {
  return { ...raw, selfOffsetCm: String(Math.round(cm * 10) / 10) };
}

/** Settings that differ, as `{ path: { from, to } }`, for the log. */
export function diffSettings(
  before: DeviceSettings,
  after: DeviceSettings,
): Record<string, { from: unknown; to: unknown }> {
  const out: Record<string, { from: unknown; to: unknown }> = {};
  const walk = (a: unknown, b: unknown, path: string): void => {
    const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;
    if (isObj(a) || isObj(b)) {
      const keys = new Set([...Object.keys(isObj(a) ? a : {}), ...Object.keys(isObj(b) ? b : {})]);
      for (const k of keys) {
        walk(isObj(a) ? a[k] : undefined, isObj(b) ? b[k] : undefined, path ? `${path}.${k}` : k);
      }
    } else if (a !== b) out[path] = { from: a ?? "default", to: b ?? "default" };
  };
  walk(before, after, "");
  return out;
}

// --- The panel -------------------------------------------------------------------------------

const SETTINGS_KEY = "bb.settings";
const CHIRP_KEY = "bb.chirpDraft";

export interface SettingsPanelHooks {
  log(label: string, payload: unknown): void;
  /** Device settings changed (valid values only). */
  onChange(next: DeviceSettings, previous: DeviceSettings): void;
  /** "Apply to room" pressed with a valid Chirp. */
  onApplyChirp(chirp: ChirpSpec): void;
}

export function createSettingsPanel(container: HTMLElement, hooks: SettingsPanelHooks) {
  const stored = <T>(key: string): Partial<T> => {
    try {
      return JSON.parse(localStorage.getItem(key) ?? "{}") as Partial<T>;
    } catch {
      return {};
    }
  };

  const inputs = new Map<string, HTMLInputElement | HTMLSelectElement>();
  const row = (label: string, input: HTMLElement, title?: string): HTMLElement => {
    const l = document.createElement("label");
    l.textContent = `${label} `;
    if (title) l.title = title;
    l.append(input);
    const p = document.createElement("div");
    p.append(l);
    return p;
  };
  const numberInput = (size = 8): HTMLInputElement => {
    const i = document.createElement("input");
    i.size = size;
    i.inputMode = "decimal";
    return i;
  };

  // Chirp (shared).
  const chirpBox = document.createElement("fieldset");
  const legend = document.createElement("legend");
  legend.textContent = "Chirp (shared: pushed to every device)";
  chirpBox.append(legend);
  const preset = document.createElement("select");
  preset.append(
    new Option("audible 2-6 kHz / 50 ms", "audible"),
    new Option("near-ultrasonic 17.5-20.5 kHz / 100 ms", "ultrasonic"),
    new Option("custom", "custom"),
  );
  const chirpFields = {
    f0Hz: numberInput(6),
    f1Hz: numberInput(6),
    durationMs: numberInput(5),
    fadeMs: numberInput(5),
  };
  const apply = document.createElement("button");
  apply.type = "button";
  apply.id = "apply-chirp";
  apply.textContent = "Apply to room";
  const chirpNote = document.createElement("div");
  chirpNote.id = "chirp-note";
  chirpBox.append(
    row("Preset", preset),
    row("f0 (Hz)", chirpFields.f0Hz),
    row("f1 (Hz)", chirpFields.f1Hz),
    row("duration (ms)", chirpFields.durationMs),
    row("fade (ms)", chirpFields.fadeMs),
    apply,
    chirpNote,
  );
  preset.id = "chirp-preset";
  for (const [k, input] of Object.entries(chirpFields)) input.id = `chirp-${k}`;

  const readDraft = (): ChirpDraft => ({
    preset: preset.value as ChirpPreset,
    f0Hz: chirpFields.f0Hz.value,
    f1Hz: chirpFields.f1Hz.value,
    durationMs: chirpFields.durationMs.value,
    fadeMs: chirpFields.fadeMs.value,
  });
  const writeDraft = (d: ChirpDraft): void => {
    preset.value = d.preset;
    chirpFields.f0Hz.value = d.f0Hz;
    chirpFields.f1Hz.value = d.f1Hz;
    chirpFields.durationMs.value = d.durationMs;
    chirpFields.fadeMs.value = d.fadeMs;
    for (const input of Object.values(chirpFields)) input.disabled = d.preset !== "custom";
  };
  const savedDraft = stored<ChirpDraft>(CHIRP_KEY);
  writeDraft({ ...draftFromChirp(DEFAULT_CHIRP_SPEC, "audible"), ...savedDraft });

  const onChirpEdit = (): void => {
    const draft = readDraft();
    // Picking a preset shows its numbers; custom keeps what is typed.
    if (draft.preset !== "custom")
      writeDraft(draftFromChirp(CHIRP_PRESETS[draft.preset], draft.preset));
    localStorage.setItem(CHIRP_KEY, JSON.stringify(readDraft()));
    const result = chirpFromDraft(readDraft());
    chirpNote.textContent = result.ok ? "" : `invalid: ${result.error}`;
  };
  preset.onchange = () => {
    const d = readDraft();
    if (d.preset === "custom") {
      // Start custom from whatever is shown.
      writeDraft({ ...d, preset: "custom" });
    }
    onChirpEdit();
  };
  for (const input of Object.values(chirpFields)) input.onchange = onChirpEdit;
  apply.onclick = () => {
    const result = chirpFromDraft(readDraft());
    if (!result.ok) {
      chirpNote.textContent = `invalid: ${result.error}`;
      hooks.log("chirp rejected", result.error);
      return;
    }
    hooks.onApplyChirp(result.chirp);
  };
  onChirpEdit();

  // Per-device settings.
  const deviceBox = document.createElement("fieldset");
  const dl = document.createElement("legend");
  dl.textContent = "This device";
  deviceBox.append(dl);
  const savedRaw = stored<RawSettings>(SETTINGS_KEY);
  for (const f of FIELDS) {
    const input = numberInput();
    input.id = `setting-${f.key}`;
    input.value = savedRaw[f.key] ?? (f.def === undefined ? "" : String(f.def));
    if (f.def === undefined) input.placeholder = "default";
    inputs.set(f.key, input);
    deviceBox.append(row(f.label, input, f.title));
  }
  const method = document.createElement("select");
  method.id = "setting-detection.firstArrivalMethod";
  method.append(
    new Option("default (sharpness)", ""),
    new Option("sharpness", "sharpness"),
    new Option("amplitude", "amplitude"),
  );
  method.value = savedRaw[METHOD_KEY] ?? "";
  inputs.set(METHOD_KEY, method);
  deviceBox.append(row("Detection first-arrival method", method));
  const resetOffset = document.createElement("button");
  resetOffset.type = "button";
  resetOffset.id = "reset-offset";
  resetOffset.textContent = "Reset offset";
  resetOffset.title = "Forget the calibrated or typed Self-offset (back to 0 cm)";
  resetOffset.onclick = () => {
    const input = inputs.get("selfOffsetCm");
    if (!input) return;
    input.value = "0";
    onDeviceEdit();
  };
  deviceBox.append(resetOffset);
  const problems = document.createElement("div");
  problems.id = "settings-problems";
  deviceBox.append(problems);

  const readRaw = (): RawSettings =>
    Object.fromEntries([...inputs].map(([k, input]) => [k, input.value]));
  let current = parseSettings(readRaw()).settings;

  const onDeviceEdit = (): void => {
    const raw = readRaw();
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(raw));
    const { settings, errors } = parseSettings(raw);
    problems.textContent = Object.values(errors).join("\n");
    for (const [k, input] of inputs) input.style.outline = errors[k] ? "2px solid red" : "";
    const changes = diffSettings(current, settings);
    if (Object.keys(errors).length > 0) hooks.log("settings rejected", errors);
    if (Object.keys(changes).length === 0) return;
    const previous = current;
    current = settings;
    hooks.log("settings", { changed: changes, effective: settings });
    hooks.onChange(settings, previous);
  };
  for (const input of inputs.values()) input.onchange = onDeviceEdit;

  const details = document.createElement("details");
  details.id = "settings";
  details.open = localStorage.getItem("bb.settingsOpen") === "1";
  details.ontoggle = () => localStorage.setItem("bb.settingsOpen", details.open ? "1" : "0");
  const summary = document.createElement("summary");
  summary.textContent = "Settings";
  details.append(summary, chirpBox, deviceBox);
  container.replaceChildren(details);

  return {
    /** Effective settings of this device. */
    get: (): DeviceSettings => current,
    /** The Chirp in the form, or null while it is invalid. */
    chirp: (): ChirpSpec | null => {
      const r = chirpFromDraft(readDraft());
      return r.ok ? r.chirp : null;
    },
    /** Show the room's current Chirp in the form (another device changed it). */
    showChirp(chirp: ChirpSpec): void {
      writeDraft(draftFromChirp(chirp, presetOf(chirp)));
      localStorage.setItem(CHIRP_KEY, JSON.stringify(readDraft()));
      chirpNote.textContent = "";
    },
    /** Show a Self-offset that calibration solved. It is already applied, so no `onChange`. */
    showSelfOffset(cm: number): void {
      const input = inputs.get("selfOffsetCm");
      if (!input) return;
      input.value = withSelfOffset({}, cm).selfOffsetCm as string;
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(readRaw()));
      current = parseSettings(readRaw()).settings;
    },
  };
}
