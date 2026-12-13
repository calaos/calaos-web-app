// Defensive runtime guards: wire → typed conversion. Hand-written, no zod.
//
// Contract: NEVER throw on malformed input. Every function accepts `unknown`
// and returns a fully-populated typed value, falling back to neutral defaults
// ('' / false / 0 / []) with a console.warn when a frame is structurally
// wrong. NO Vue imports in this directory.

import { GUI_TYPES } from './types';
import type {
    AudioPlayerItem,
    CameraItem,
    DeviceCapabilities,
    DeviceInfo,
    DeviceState,
    ColorMode,
    DeviceTargetTemp,
    ProgramCapability,
    ProgramNextChange,
    ProgramSetState,
    ProgramState,
    GuiType,
    HomeData,
    IoItem,
    IoStatusInfo,
    Room,
} from './types';

export function isRecord(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// Wire values are strings; numbers/booleans are coerced defensively (the old
// app's loose == comparisons would mostly have coped), everything else → fallback.
export function toWireString(v: unknown, fallback = ''): string {
    if (typeof v === 'string') return v;
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    return fallback;
}

// visible/rw wire strings → booleans, once at ingest (deliberate fix — the
// old templates re-compared `item.visible == 'true'` / `item.rw == "true"`
// everywhere, and inconsistently). Only the string 'true' was truthy in the
// old app; a real JSON boolean true is also accepted defensively.
export function wireBool(v: unknown): boolean {
    return v === 'true' || v === true;
}

// `rw` is NOT a general read-only flag, and almost nothing may gate on it —
// see docs/ARCHITECTURE.md "The `rw` flag". calaos_server only ever sends the
// key for var_bool / var_int / var_string, so reading it as false for a light
// is normal and means nothing about whether that light can be switched.

function toFiniteNumber(v: unknown): number {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
}

/**
 * A number the wire may simply not have sent. Distinct from `toFiniteNumber`:
 * a missing battery level must stay missing (no badge) rather than become 0
 * (a flat battery, blinking red at the user).
 */
function toOptionalNumber(v: unknown): number | null {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

/**
 * `status_info` → typed telemetry, or `null` when the IO has none.
 *
 * Field names and their meanings are calaos_mobile's
 * (`IOBase::ioStatusChanged`): each key is present only when the device
 * actually reports it, and `connected` arrives as the string `'true'`.
 * An EMPTY object still counts as "has status": that is what the reference
 * client does (it sets `hasStatusInfo` on any `status_info` at all), and it is
 * how an IO says "I am a device" without reporting a level yet.
 */
export function toIoStatusInfo(raw: unknown): IoStatusInfo | null {
    if (!isRecord(raw)) return null;
    return {
        batteryLevel: toOptionalNumber(raw.battery_level),
        wirelessSignal: toOptionalNumber(raw.wireless_signal),
        connected: raw.connected === undefined ? null : wireBool(raw.connected),
        uptime: toOptionalNumber(raw.uptime),
        ipAddress: toWireString(raw.ip_address),
        wifiSsid: toWireString(raw.wifi_ssid),
    };
}

// Stricter than toOptionalNumber: Number(true), Number(' ') and Number([]) are
// finite but are not numbers. Numeric strings are tolerated with a warning
// because §5.3 says real JSON numbers.
function toDeviceNumber(v: unknown): number | null {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v === 'string' && v.trim() !== '') {
        const n = Number(v);
        if (Number.isFinite(n)) {
            console.warn('calaos protocol: device number sent as a string:', v);
            return n;
        }
    }
    return null;
}

function toStringList(v: unknown): string[] | undefined {
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;
}

function toTargetTemp(v: unknown): DeviceTargetTemp | undefined {
    if (!isRecord(v)) return undefined;
    const min = toDeviceNumber(v.min);
    const max = toDeviceNumber(v.max);
    const step = toDeviceNumber(v.step);
    if (min === null || max === null || step === null) return undefined;
    if (step <= 0 || min > max) return undefined;
    const target: DeviceTargetTemp = { min, max, step, unit: toWireString(v.unit) };
    const minRange = toDeviceNumber(v.min_range);
    if (minRange !== null && minRange >= 0) target.minRange = minRange;
    return target;
}

/** The contract has at most 10 levels per direction; anything else is a broken device. */
function toLevelCount(v: unknown): number | null {
    const n = toDeviceNumber(v);
    return n !== null && Number.isInteger(n) && n >= 0 && n <= 10 ? n : null;
}

function toProgramCapability(v: unknown): ProgramCapability | undefined {
    if (!isRecord(v)) return undefined;
    const heatLevels = toLevelCount(v.heat_levels);
    const coolLevels = toLevelCount(v.cool_levels);
    const maxLevels = toLevelCount(v.max_levels);
    if (heatLevels === null || coolLevels === null || maxLevels === null) return undefined;
    if (heatLevels + coolLevels <= 0) return undefined;
    return { heatLevels, coolLevels, maxLevels };
}

function toLevelNumber(v: unknown): number | null {
    const n = toDeviceNumber(v);
    return n !== null && Number.isInteger(n) && n >= 1 ? n : null;
}

function toProgramSet(v: unknown): ProgramSetState | undefined {
    if (!isRecord(v)) return undefined;
    const levels = toLevelNumber(v.levels);
    if (levels === null) return undefined;
    return {
        levels,
        activeLevel: toLevelNumber(v.active_level),
        setpoint: toDeviceNumber(v.setpoint),
        default: toDeviceNumber(v.default),
    };
}

function toNextChange(v: unknown): ProgramNextChange | null {
    if (!isRecord(v)) return null;
    if (typeof v.at !== 'string' || Number.isNaN(Date.parse(v.at))) return null;
    if (v.set !== 'heat' && v.set !== 'cool') return null;
    return { at: v.at, set: v.set, level: toLevelNumber(v.level), setpoint: toDeviceNumber(v.setpoint) };
}

function toProgramState(v: unknown): ProgramState | undefined {
    if (!isRecord(v)) return undefined;
    const program: ProgramState = {
        enabled: wireBool(v.enabled),
        modeSet: v.mode_set === 'heat' || v.mode_set === 'cool' || v.mode_set === 'auto' ? v.mode_set : null,
        nextChange: toNextChange(v.next_change),
    };
    const heat = toProgramSet(v.heat);
    if (heat) program.heat = heat;
    const cool = toProgramSet(v.cool);
    if (cool) program.cool = cool;
    return program;
}

function toDeviceCapabilities(raw: unknown): DeviceCapabilities {
    const obj = isRecord(raw) ? raw : {};
    const caps: DeviceCapabilities = {};
    const modes = toStringList(obj.modes);
    if (modes) caps.modes = modes;
    const targetTemp = toTargetTemp(obj.target_temp);
    if (targetTemp) caps.targetTemp = targetTemp;
    const fanModes = toStringList(obj.fan_modes);
    if (fanModes) caps.fanModes = fanModes;
    const swingModes = toStringList(obj.swing_modes);
    if (swingModes) caps.swingModes = swingModes;
    if ('target_temp_range' in obj) caps.targetTempRange = wireBool(obj.target_temp_range);
    if ('reports_action' in obj) caps.reportsAction = wireBool(obj.reports_action);
    if ('remote_temp' in obj) caps.remoteTemp = wireBool(obj.remote_temp);
    const program = toProgramCapability(obj.program);
    if (program) caps.program = program;
    return caps;
}

function toDeviceState(raw: unknown): DeviceState {
    const obj = isRecord(raw) ? raw : {};
    const state: DeviceState = {};
    for (const [wire, key] of [
        ['mode', 'mode'],
        ['action', 'action'],
        ['fan_mode', 'fanMode'],
        ['swing_mode', 'swingMode'],
    ] as const) {
        if (typeof obj[wire] === 'string') state[key] = obj[wire];
    }
    if (typeof obj.fault === 'string' && obj.fault !== '') state.fault = obj.fault;
    // `connected: true` carries nothing the absence does not already say.
    if (obj.connected === false || obj.connected === 'false') state.connected = false;
    if (isRecord(obj.lockout)) {
        const remaining = toDeviceNumber(obj.lockout.remaining);
        if (remaining !== null && remaining >= 0) {
            state.lockout = { output: toWireString(obj.lockout.output), remaining };
        }
    }
    const program = toProgramState(obj.program);
    if (program) state.program = program;
    for (const [wire, key] of [
        ['current_temp', 'currentTemp'],
        ['target_temp', 'targetTemp'],
        ['target_temp_low', 'targetTempLow'],
        ['target_temp_high', 'targetTempHigh'],
        ['humidity', 'humidity'],
    ] as const) {
        const n = toDeviceNumber(obj[wire]);
        if (n !== null) state[key] = n;
    }
    return state;
}

/**
 * The `device` object of a device item, or `undefined` when it is absent or
 * has no usable `family`. Malformed sub-parts are dropped individually so one
 * bad field never costs the item (or the rest of the batch) its decoding.
 */
export function toDeviceInfo(raw: unknown): DeviceInfo | undefined {
    if (!isRecord(raw)) {
        if (raw !== undefined) console.warn('calaos protocol: malformed device object, dropped:', raw);
        return undefined;
    }
    const family = raw.family;
    if (typeof family !== 'string' || family === '') {
        console.warn('calaos protocol: device object without a usable family, dropped:', raw);
        return undefined;
    }
    const ios: Record<string, string> = {};
    if (isRecord(raw.ios)) {
        for (const [role, id] of Object.entries(raw.ios)) {
            if (typeof id === 'string') ios[role] = id;
        }
    }
    return {
        family,
        impl: toWireString(raw.impl),
        capabilities: toDeviceCapabilities(raw.capabilities),
        state: toDeviceState(raw.state),
        ios,
    };
}

function isGuiType(v: string): v is GuiType {
    return (GUI_TYPES as readonly string[]).includes(v);
}

function toKelvin(v: unknown): number | undefined {
    return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined;
}

/** Only the keys the wire carried and that are valid; absent means unknown. */
export function toColorTempFields(obj: Record<string, unknown>): {
    colorTemp?: number;
    colorTempMin?: number;
    colorTempMax?: number;
    colorMode?: ColorMode;
} {
    const out: { colorTemp?: number; colorTempMin?: number; colorTempMax?: number; colorMode?: ColorMode } = {};
    const t = toKelvin(obj.color_temp);
    const min = toKelvin(obj.color_temp_min);
    const max = toKelvin(obj.color_temp_max);
    if (t !== undefined) out.colorTemp = t;
    if (min !== undefined) out.colorTempMin = min;
    if (max !== undefined) out.colorTempMax = max;
    if (obj.color_mode === 'color' || obj.color_mode === 'temp') out.colorMode = obj.color_mode;
    return out;
}

export function toIoItem(raw: unknown): IoItem {
    if (!isRecord(raw)) {
        console.warn('calaos protocol: malformed IO item, using fallback:', raw);
    }
    const obj = isRecord(raw) ? raw : {};
    const base = {
        id: toWireString(obj.id),
        name: toWireString(obj.name),
        state: toWireString(obj.state),
        // Both missing → false, exactly as calaos_mobile's RoomModel reads
        // them. `rw` being false for a light is normal and means nothing: only
        // the three types in `rwGatesControls` ever consult it.
        visible: wireBool(obj.visible),
        rw: wireBool(obj.rw),
        unit: toWireString(obj.unit),
        // `io_style` is the real wire key — it is in calaos_server's parameter
        // whitelist (`JsonApi::buildJsonIO`) and `gui_style` is NOT, so the
        // server never sends the latter and every styled IO was silently
        // falling back to the default glyph. calaos_mobile reads `io_style`
        // too (`RoomModel.cpp`: `update_ioStyle(ioData["io_style"]…)`).
        // `gui_style` stays as a fallback: it is what the old AngularJS
        // templates read, and a fixture or proxy may still speak it.
        ioStyle: toWireString(obj.io_style, toWireString(obj.gui_style)),
        status: toIoStatusInfo(obj.status_info),
    };
    const device = toDeviceInfo(obj.device);
    const withDevice = { ...base, ...toColorTempFields(obj), ...(device ? { device } : {}) };
    const guiType = toWireString(obj.gui_type);
    if (isGuiType(guiType)) {
        return { ...withDevice, guiType };
    }
    return { ...withDevice, guiType: 'unknown', rawGuiType: guiType };
}

export function toRoom(raw: unknown): Room {
    if (!isRecord(raw)) {
        console.warn('calaos protocol: malformed room, using fallback:', raw);
    }
    const obj = isRecord(raw) ? raw : {};
    return {
        name: toWireString(obj.name),
        type: toWireString(obj.type),
        // Wire sends hits as a string; the old sort relied on implicit numeric
        // coercion ('3' - '1'). NaN → 0 so a bad value cannot poison the sort.
        hits: toFiniteNumber(obj.hits),
        items: Array.isArray(obj.items) ? obj.items.map(toIoItem) : [],
    };
}

export function toCameraItem(raw: unknown): CameraItem {
    const obj = isRecord(raw) ? raw : {};
    return {
        id: toWireString(obj.id),
        name: toWireString(obj.name),
    };
}

// get_home's audio entry. `playlist`/`database` are capability flags in the
// same 'true'/'false' wire spelling as visible/rw, so they convert once here;
// `avr` is absent for every player without a linked receiver, hence ''.
export function toAudioPlayerItem(raw: unknown): AudioPlayerItem {
    const obj = isRecord(raw) ? raw : {};
    return {
        id: toWireString(obj.id),
        name: toWireString(obj.name),
        type: toWireString(obj.type),
        canPlaylist: wireBool(obj.playlist),
        canDatabase: wireBool(obj.database),
        avr: toWireString(obj.avr),
    };
}

// get_home payload. Rooms keep wire order here — sorting desc by hits (and
// roomId assignment) is the home store's job.
export function toHomeData(raw: unknown): HomeData {
    if (!isRecord(raw)) {
        console.warn('calaos protocol: malformed get_home data, using fallback:', raw);
    }
    const obj = isRecord(raw) ? raw : {};
    return {
        rooms: Array.isArray(obj.home) ? obj.home.map(toRoom) : [],
        cameras: Array.isArray(obj.cameras) ? obj.cameras.map(toCameraItem) : [],
        audio: Array.isArray(obj.audio) ? obj.audio.map(toAudioPlayerItem) : [],
    };
}
