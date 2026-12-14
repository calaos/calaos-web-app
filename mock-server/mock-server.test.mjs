// @vitest-environment node
//
// Regression suite for the mock calaos_server. Drives a real server instance
// on an ephemeral port through a raw `ws` client and `fetch`, so what is
// asserted here is exactly what the app (T05+) and Playwright (T08+) see.

import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

import { startServer } from './index.mjs';
import { nextState } from './state.mjs';

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/home.json', import.meta.url), 'utf8'));
const AUDIO_FIXTURE = JSON.parse(
    readFileSync(new URL('./fixtures/audio.json', import.meta.url), 'utf8'),
);
const CAMERA_PNG = readFileSync(new URL('./fixtures/camera.png', import.meta.url));
const COVER_JPG = readFileSync(new URL('./fixtures/cover.jpg', import.meta.url));

const GUI_TYPES = [
    'temp',
    'analog_in',
    'analog_out',
    'light',
    'light_dimmer',
    'light_rgb',
    'shutter',
    'shutter_smart',
    'var_bool',
    'var_int',
    'var_string',
    'string_out',
    'string_in',
    'scenario',
];

/** @type {Awaited<ReturnType<typeof startServer>>} */
let server;
/** Clients opened by the current test, torn down in afterEach. */
let openClients = [];

beforeAll(async () => {
    server = await startServer({ port: 0, host: '127.0.0.1', quiet: true });
});

afterAll(async () => {
    await server.close();
});

afterEach(async () => {
    for (const c of openClients) c.terminate();
    openClients = [];
    await control({ op: 'reset' });
});

// ------------------------------------------------------------- helpers ---

async function control(body) {
    const res = await fetch(server.controlUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Raw `ws` client with a frame log and a consuming `waitFor`. */
function createClient(url = server.wsUrl) {
    const ws = new WebSocket(url);
    /** Every frame received, never consumed — for "nothing arrived" assertions. */
    const frames = [];
    const waiters = [];
    let cursor = 0;

    ws.on('message', (data) => {
        const frame = JSON.parse(data.toString());
        frames.push(frame);
        const hit = waiters.findIndex((w) => w.pred(frame));
        if (hit !== -1) {
            const [w] = waiters.splice(hit, 1);
            cursor = frames.length;
            clearTimeout(w.timer);
            w.resolve(frame);
        }
    });

    const client = {
        ws,
        frames,
        opened: new Promise((resolve, reject) => {
            ws.once('open', resolve);
            ws.once('error', reject);
        }),
        closed: new Promise((resolve) => ws.once('close', (code) => resolve(code))),
        send(frame) {
            ws.send(JSON.stringify(frame));
            return client;
        },
        /** Resolve with the first unconsumed frame matching `pred`. */
        waitFor(pred, timeout = 2000) {
            for (let i = cursor; i < frames.length; i++) {
                if (pred(frames[i])) {
                    cursor = i + 1;
                    return Promise.resolve(frames[i]);
                }
            }
            return new Promise((resolve, reject) => {
                const w = { pred, resolve };
                w.timer = setTimeout(() => {
                    waiters.splice(waiters.indexOf(w), 1);
                    reject(new Error(`timed out; received ${JSON.stringify(frames)}`));
                }, timeout);
                waiters.push(w);
            });
        },
        terminate() {
            ws.terminate();
        },
    };

    openClients.push(client);
    return client;
}

const isLogin = (f) => f.msg === 'login';
/** get_home without the computed `state.program`, to compare with the fixture file. */
function withoutProgram(data) {
    const copy = structuredClone(data);
    for (const room of copy.home) for (const io of room.items) delete io.device?.state?.program;
    return copy;
}

const isGetHome = (f) => f.msg === 'get_home';
const ioChangedFor = (id) => (f) =>
    f.msg === 'event' && f.data?.type_str === 'io_changed' && f.data?.data?.id === id;

/** Connected + authenticated client. */
async function login(user = 'demo', pass = 'demo') {
    const c = createClient();
    await c.opened;
    c.send({ msg: 'login', data: { cn_user: user, cn_pass: pass } });
    const reply = await c.waitFor(isLogin);
    return { client: c, reply };
}

function cameraUrl(id, user = 'demo', pass = 'demo') {
    const q = new URLSearchParams({
        cn_user: user,
        cn_pass: pass,
        action: 'camera',
        type: 'get_picture',
        id,
    });
    return `${server.url}/api?${q}`;
}

// --------------------------------------------------------------- tests ---

describe('fixtures/home.json', () => {
    it('covers all 14 gui_types, plus the climate device family', () => {
        const seen = new Set(FIXTURE.home.flatMap((room) => room.items.map((io) => io.gui_type)));
        expect([...seen].sort()).toEqual([...GUI_TYPES, 'climate'].sort());
    });

    it('is strings all the way down (the calaos wire has no other type)', () => {
        const walk = (value, path) => {
            // The `device` object is real JSON (numbers, booleans) per spec §5.3.
            if (path.endsWith('.device')) return;
            // The colour-temperature fields are real JSON numbers too.
            if (/\.color_temp(_min|_max)?$/.test(path)) {
                expect(typeof value, path).toBe('number');
                return;
            }
            if (Array.isArray(value)) {
                value.forEach((v, i) => walk(v, `${path}[${i}]`));
            } else if (value && typeof value === 'object') {
                for (const [k, v] of Object.entries(value)) walk(v, `${path}.${k}`);
            } else {
                expect(typeof value, `${path} = ${JSON.stringify(value)}`).toBe('string');
            }
        };
        walk(FIXTURE, '$');
    });

    it('has exactly one hidden IO, and sends rw exactly where the server does', () => {
        const ios = FIXTURE.home.flatMap((room) => room.items);

        expect(ios.filter((io) => io.visible === 'false')).toHaveLength(7);
        // `visible` is always explicit: every real IO class writes it.
        for (const io of ios) {
            expect(['true', 'false']).toContain(io.visible);
        }

        // `rw` is NOT. calaos_server only defines it on the three Internal
        // types, and omits the key entirely for everything else
        // (docs/ARCHITECTURE.md "The `rw` flag"). This fixture used to carry
        // `rw: "true"` on every IO, which is why no test caught the app gating
        // every actuator behind a flag no server sends.
        const RW_TYPES = ['var_bool', 'var_int', 'var_string'];
        for (const io of ios) {
            if (RW_TYPES.includes(io.gui_type)) {
                expect(['true', 'false'], `${io.id} (${io.gui_type})`).toContain(io.rw);
            } else {
                expect(io.rw, `${io.id} (${io.gui_type}) must not send rw`).toBeUndefined();
            }
        }

        // Both sides of the gate are covered, so a regression either way fails.
        expect(ios.filter((io) => io.rw === 'false')).toHaveLength(1);
        expect(ios.filter((io) => io.rw === 'true').length).toBeGreaterThan(0);
    });

    it('ships rooms with unsorted hits, so the client sort is exercised', () => {
        const hits = FIXTURE.home.map((room) => Number(room.hits));
        const sortedDesc = [...hits].sort((a, b) => b - a);
        expect(hits).not.toEqual(sortedDesc);
        expect(FIXTURE.home.length).toBeGreaterThanOrEqual(3);
    });

    it('carries the documented realistic states and units', () => {
        const byId = new Map(FIXTURE.home.flatMap((r) => r.items).map((io) => [io.id, io]));
        expect(byId.get('output_2').state).toBe('set 50'); // dimmer
        expect(byId.get('output_3').state).toBe('#ff2200'); // rgb
        expect(byId.get('output_4').state).toBe('up 100'); // shutter_smart
        expect(byId.get('output_11').state).toBe(''); // empty var_string
        expect(byId.get('input_1').unit).toBe('°C'); // temp
        expect(byId.get('input_2').unit).toBe('lux'); // analog_in
        expect(byId.get('output_8').unit).toBe('tasses'); // var_int
    });

    it('has 2 cameras and 2 audio players in the documented shape', () => {
        expect(FIXTURE.cameras).toHaveLength(2);
        for (const cam of FIXTURE.cameras) expect(Object.keys(cam).sort()).toEqual(['id', 'name']);

        // get_home audio entries carry basic info only (JsonApi::buildJsonAudio):
        // {id,name,type,playlist,database,avr?} — live state comes via get_state.
        expect(FIXTURE.audio).toHaveLength(2);
        const [slim, roon] = FIXTURE.audio;
        expect(Object.keys(slim).sort()).toEqual(['database', 'id', 'name', 'playlist', 'type']);
        expect(slim).toMatchObject({ id: 'audio_1', type: 'slim', playlist: 'true', database: 'true' });
        expect(Object.keys(roon).sort()).toEqual(['avr', 'database', 'id', 'name', 'playlist', 'type']);
        expect(roon).toMatchObject({ id: 'audio_2', type: 'Roon', database: 'false' });
    });

    it('seeds audio runtime state for every fixture player, strings only', () => {
        expect(Object.keys(AUDIO_FIXTURE).sort()).toEqual(FIXTURE.audio.map((p) => p.id).sort());
        for (const seed of Object.values(AUDIO_FIXTURE)) {
            expect(Object.keys(seed).sort()).toEqual([
                'artwork_track_id',
                'playlist',
                'playlist_current_track',
                'status',
                'time_elapsed',
                'volume',
            ]);
            expect(seed.playlist.length).toBeGreaterThan(0);
        }
        // audio_1 is a local-library player (full LMS songinfo tags), audio_2 a
        // remote stream (reduced metadata, no artwork) for fallback testing.
        expect(Object.keys(AUDIO_FIXTURE.audio_1.playlist[0]).sort()).toEqual([
            'album', 'artist', 'bitrate', 'coverart', 'duration', 'genre', 'id', 'title', 'type',
        ]);
        expect(Object.keys(AUDIO_FIXTURE.audio_2.playlist[0]).sort()).toEqual([
            'album', 'artist', 'coverart', 'duration', 'title',
        ]);
        expect(AUDIO_FIXTURE.audio_2.artwork_track_id).toBe('');
    });

    it('ships a valid PNG snapshot', () => {
        expect(CAMERA_PNG.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
        expect(CAMERA_PNG.subarray(12, 16).toString('latin1')).toBe('IHDR');
        expect(CAMERA_PNG.subarray(-8, -4).toString('latin1')).toBe('IEND');
    });
});

describe('login', () => {
    it('accepts demo/demo', async () => {
        const { reply } = await login();
        expect(reply).toEqual({ msg: 'login', data: { success: 'true' } });
    });

    it('refuses a wrong password', async () => {
        const { reply } = await login('demo', 'wrong');
        expect(reply).toEqual({ msg: 'login', data: { success: 'false' } });
    });

    it('refuses an unknown user', async () => {
        const { reply } = await login('nobody', 'demo');
        expect(reply.data.success).toBe('false');
    });

    it('echoes msg_id when the client sends one', async () => {
        const c = createClient();
        await c.opened;
        c.send({ msg: 'login', msg_id: '7', data: { cn_user: 'demo', cn_pass: 'demo' } });
        expect(await c.waitFor(isLogin)).toEqual({
            msg: 'login',
            msg_id: '7',
            data: { success: 'true' },
        });
    });

    it('honours MOCK_USER / MOCK_PASS', async () => {
        process.env.MOCK_USER = 'alice';
        process.env.MOCK_PASS = 's3cret';
        let alt;
        try {
            alt = await startServer({ port: 0, host: '127.0.0.1', quiet: true });
            const c = createClient(alt.wsUrl);
            await c.opened;
            c.send({ msg: 'login', data: { cn_user: 'alice', cn_pass: 's3cret' } });
            expect((await c.waitFor(isLogin)).data.success).toBe('true');

            const d = createClient(alt.wsUrl);
            await d.opened;
            d.send({ msg: 'login', data: { cn_user: 'demo', cn_pass: 'demo' } });
            expect((await d.waitFor(isLogin)).data.success).toBe('false');
        } finally {
            delete process.env.MOCK_USER;
            delete process.env.MOCK_PASS;
            await alt?.close();
        }
    });
});

describe('get_home', () => {
    it('matches the wire spec', async () => {
        const { client } = await login();
        client.send({ msg: 'get_home' });
        const frame = await client.waitFor(isGetHome);

        expect(Object.keys(frame.data).sort()).toEqual(['audio', 'cameras', 'home']);

        for (const room of frame.data.home) {
            expect(Object.keys(room).sort()).toEqual(['hits', 'items', 'name', 'type']);
            for (const io of room.items) {
                expect(io).toMatchObject({
                    id: expect.any(String),
                    name: expect.any(String),
                    gui_type: expect.any(String),
                    state: expect.any(String),
                    visible: expect.any(String),
                    unit: expect.any(String),
                });
                // `rw` is optional on the wire — see the fixture test above.
                if (io.rw !== undefined) expect(typeof io.rw).toBe('string');
                // The optional fields are `io_style` (the sub-kind of an IO —
                // note calaos_server sends THIS, never `gui_style`), `rw` and
                // `status_info`. Nothing else may leak.
                const allowed = [
                    'id',
                    'name',
                    'gui_type',
                    'io_style',
                    'gui_style',
                    'state',
                    'visible',
                    'rw',
                    'unit',
                    'status_info',
                    'device',
                    'color_mode',
                    'color_temp',
                    'color_temp_min',
                    'color_temp_max',
                ];
                expect(Object.keys(io).filter((k) => !allowed.includes(k))).toEqual([]);
            }
        }

        expect(withoutProgram(frame.data)).toEqual(FIXTURE);
    });

    it('is ignored before login', async () => {
        const c = createClient();
        await c.opened;
        c.send({ msg: 'get_home' });
        await sleep(150);
        expect(c.frames).toEqual([]);
    });

    it('ignores malformed and unknown frames without dying', async () => {
        const { client } = await login();
        client.ws.send('not json at all');
        client.send({ msg: 'no_such_command' });
        client.send({ msg: 'get_home' });
        await expect(client.waitFor(isGetHome)).resolves.toBeTruthy();
    });
});

describe('set_state on a climate device', () => {
    const send = async (value, id = 'clim_salon') => {
        const { client } = await login();
        client.send({ msg: 'set_state', data: { id, value } });
        return (await client.waitFor(ioChangedFor(id))).data.data;
    };

    it('applies a JSON partial update and emits the updated device object', async () => {
        const data = await send('{"mode":"heat","target_temp":22.3}');
        expect(data.state).toBe('heat');
        expect(data.device.state).toMatchObject({ mode: 'heat', target_temp: 22.5, current_temp: 23.4 });
        expect(data.device.capabilities.modes).toEqual(['off', 'heat', 'cool', 'auto', 'dry', 'fan_only']);
    });

    it('accepts a plain mode', async () => {
        const data = await send('off');
        expect(data.state).toBe('off');
        expect(data.device.state).toMatchObject({ mode: 'off', action: 'off' });
    });

    it('is best effort: drops an invalid field, applies the valid ones, clamps to bounds', async () => {
        const data = await send('{"mode":"turbo","fan_mode":"high","target_temp":99}');
        expect(data.device.state).toMatchObject({ mode: 'cool', fan_mode: 'high', target_temp: 30 });
    });

    it('rejects a mode the thermostat does not support and ignores bad JSON', async () => {
        const { client } = await login();
        client.send({ msg: 'set_state', data: { id: 'thermo_sdb', value: 'cool' } });
        client.send({ msg: 'set_state', data: { id: 'thermo_sdb', value: '{nope' } });
        client.send({ msg: 'set_state', data: { id: 'thermo_sdb', value: 'off' } });
        const data = (
            await client.waitFor((f) => ioChangedFor('thermo_sdb')(f) && f.data.data.state === 'off')
        ).data.data;
        expect(data.state).toBe('off');
    });

    it('persists into the next get_home', async () => {
        await send('{"target_temp_low":18}');
        const { client } = await login();
        client.send({ msg: 'get_home' });
        const home = await client.waitFor(isGetHome);
        const io = home.data.home.flatMap((r) => r.items).find((i) => i.id === 'clim_salon');
        expect(io.device.state.target_temp_low).toBe(18);
    });
});

describe('set_state on a climate device — edge cases', () => {
    it('answers success:false when no field is valid, and republishes the unchanged device', async () => {
        const { client } = await login();
        client.send({ msg: 'set_state', msg_id: 'm1', data: { id: 'thermo_sdb', value: 'cool' } });
        // The republished device precedes the reply; waitFor consumes in order.
        const event = (await client.waitFor(ioChangedFor('thermo_sdb'))).data.data;
        const reply = await client.waitFor((f) => f.msg === 'set_state' && f.msg_id === 'm1');
        expect(reply.data.success).toBe('false');
        expect(event.state).toBe('heat');
        expect(event.device.state).toMatchObject({ mode: 'heat', target_temp: 21.5 });
        client.send({ msg: 'set_state', msg_id: 'm2', data: { id: 'thermo_sdb', value: 'off' } });
        const ok = await client.waitFor((f) => f.msg === 'set_state' && f.msg_id === 'm2');
        expect(ok.data.success).toBe('true');
    });

    it('ignores null/empty/false setpoints instead of clamping them to min', async () => {
        const { client } = await login();
        client.send({ msg: 'set_state', msg_id: 'm1', data: { id: 'clim_salon', value: '{"target_temp":null}' } });
        client.send({ msg: 'set_state', msg_id: 'm2', data: { id: 'clim_salon', value: '{"target_temp":""}' } });
        const a = await client.waitFor((f) => f.msg_id === 'm1');
        const b = await client.waitFor((f) => f.msg_id === 'm2');
        expect([a.data.success, b.data.success]).toEqual(['false', 'false']);
    });

    it('rounds to the step before clamping, without float noise', async () => {
        const { client } = await login();
        client.send({ msg: 'set_state', data: { id: 'clim_salon', value: '{"target_temp":29.9}' } });
        const data = (await client.waitFor(ioChangedFor('clim_salon'))).data.data;
        expect(data.device.state.target_temp).toBe(30);
    });

    it('recomputes the action in auto', async () => {
        const { client } = await login();
        client.send({ msg: 'set_state', data: { id: 'clim_salon', value: '{"mode":"auto","target_temp_low":25,"target_temp_high":28}' } });
        const data = (await client.waitFor(ioChangedFor('clim_salon'))).data.data;
        expect(data.device.state.action).toBe('heating');
    });

    it('push_io on a device updates its mode and emits the whole device', async () => {
        const { client } = await login();
        await control({ op: 'push_io', id: 'clim_salon', state: 'heat' });
        const data = (await client.waitFor(ioChangedFor('clim_salon'))).data.data;
        expect(data.state).toBe('heat');
        expect(data.device.state.mode).toBe('heat');
        expect(data.device.capabilities.modes).toBeDefined();
    });
});

describe('climate fixtures cover the capability combinations', () => {
    const devices = () =>
        FIXTURE.home.flatMap((r) => r.items).filter((i) => i.gui_type === 'climate').map((i) => i.device);
    const has = (pred) => devices().some(pred);

    it('has full, range-only, single-setpoint, heat-only and minimal devices', () => {
        expect(has((d) => d.capabilities.target_temp_range && d.ios.target_temp)).toBe(true);
        expect(has((d) => d.capabilities.target_temp_range && !d.ios.target_temp)).toBe(true);
        expect(has((d) => !d.capabilities.target_temp_range && d.capabilities.target_temp)).toBe(true);
        expect(has((d) => d.capabilities.modes.length === 2)).toBe(true);
        expect(has((d) => !d.capabilities.target_temp && d.state.mode === undefined)).toBe(true);
        expect(has((d) => d.capabilities.fan_modes && !d.capabilities.swing_modes)).toBe(true);
        expect(has((d) => d.capabilities.swing_modes && !d.capabilities.fan_modes)).toBe(true);
        expect(has((d) => !d.capabilities.reports_action)).toBe(true);
        expect(has((d) => d.state.current_temp === undefined)).toBe(true);
        expect(has((d) => d.capabilities.modes.includes('dry') && d.capabilities.modes.includes('fan_only'))).toBe(true);
    });
});

describe('climate fixtures cover every status of UI_CLIMATE.md', () => {
    const states = () =>
        FIXTURE.home.flatMap((r) => r.items).filter((i) => i.gui_type === 'climate').map((i) => i.device);
    const has = (pred) => states().some(pred);

    it('has heating, cooling, auto, a min_range stop, a lock-out, off, unknown, offline and a fault', () => {
        expect(has((d) => d.state.mode === 'heat' && d.state.action === 'heating')).toBe(true);
        expect(has((d) => d.state.mode === 'cool' && d.state.action === 'cooling')).toBe(true);
        expect(has((d) => d.state.mode === 'auto' && d.state.action === 'heating' && d.capabilities.target_temp_range)).toBe(true);
        expect(
            has((d) => {
                const { target_temp_low: lo, target_temp_high: hi, mode } = d.state;
                return mode === 'auto' && hi - lo === d.capabilities.target_temp.min_range;
            }),
        ).toBe(true);
        expect(has((d) => d.state.lockout?.remaining > 0)).toBe(true);
        expect(has((d) => d.state.mode === 'off')).toBe(true);
        expect(has((d) => d.state.mode === undefined)).toBe(true);
        expect(has((d) => d.state.connected === false)).toBe(true);
        expect(has((d) => typeof d.state.fault === 'string')).toBe(true);
        expect(has((d) => typeof d.state.humidity === 'number')).toBe(true);
    });

    it('keeps the CLIM-6 fields on the wire when a client changes something else', async () => {
        const { client } = await login();
        client.send({ msg: 'set_state', data: { id: 'clim_veranda', value: '{"target_temp":22}' } });
        const data = (await client.waitFor(ioChangedFor('clim_veranda'))).data.data;
        expect(data.device.state).toMatchObject({ connected: false, target_temp: 22 });
    });
});

describe('set_state on a climate device — ranges', () => {
    const expectReply = async (client, id, value, msgId) => {
        client.send({ msg: 'set_state', msg_id: msgId, data: { id, value } });
        return (await client.waitFor((f) => f.msg === 'set_state' && f.msg_id === msgId)).data.success;
    };

    it('refuses a pair tighter than min_range, whole, and keeps the old range', async () => {
        const { client } = await login();
        expect(await expectReply(client, 'clim_salon', '{"target_temp_low":23.5}', 'a')).toBe('false');
        client.send({ msg: 'get_home' });
        const home = await client.waitFor(isGetHome);
        const io = home.data.home.flatMap((r) => r.items).find((i) => i.id === 'clim_salon');
        expect(io.device.state).toMatchObject({ target_temp_low: 19, target_temp_high: 24 });
    });

    it('accepts a pair that respects min_range', async () => {
        const { client } = await login();
        client.send({ msg: 'set_state', data: { id: 'clim_salon', value: '{"target_temp_low":21,"target_temp_high":23}' } });
        const data = (await client.waitFor(ioChangedFor('clim_salon'))).data.data;
        expect(data.device.state).toMatchObject({ target_temp_low: 21, target_temp_high: 23 });
    });

    it('rejects target_temp on a range-only device', async () => {
        const { client } = await login();
        expect(await expectReply(client, 'clim_split', '{"target_temp":22}', 'b')).toBe('false');
    });

    it('starts the minimal device with an unknown mode and accepts its first mode', async () => {
        const { client } = await login();
        client.send({ msg: 'set_state', data: { id: 'clim_garage', value: 'heat' } });
        const data = (await client.waitFor(ioChangedFor('clim_garage'))).data.data;
        expect(data.state).toBe('heat');
        expect(data.device.state).toEqual({ mode: 'heat' });
    });
});

describe('set_state', () => {
    describe('set_ct', () => {
        const send = async (id, value) => {
            const { client } = await login();
            client.send({ msg: 'set_state', data: { id, value } });
            return (await client.waitFor(ioChangedFor(id))).data.data;
        };

        it('clamps to the announced bounds and carries the CT fields as numbers', async () => {
            expect(await send('output_32', 'set_ct 9000')).toEqual({
                id: 'output_32',
                state: 'set 40',
                color_mode: 'temp',
                color_temp: 5000,
            });
        });

        it('resolves the named presets, echoed through the mired round trip', async () => {
            expect((await send('output_30', 'set_ct warm')).color_temp).toBe(2703);
            expect((await send('output_30', 'set_ct cold')).color_temp).toBe(6494);
        });

        it('turns an off lamp on', async () => {
            const data = await send('output_33', 'set_ct 3000');
            expect(data.color_temp).toBe(3003);
            expect(data.state).not.toBe('0');
        });

        it('turns an off RGB lamp back on', async () => {
            const { client } = await login();
            client.send({ msg: 'set_state', data: { id: 'output_31', value: 'false' } });
            expect((await client.waitFor(ioChangedFor('output_31'))).data.data.state).toBe('#000000');
            client.send({ msg: 'set_state', data: { id: 'output_31', value: 'set_ct 3000' } });
            const data = (await client.waitFor(ioChangedFor('output_31'))).data.data;
            expect(data).toMatchObject({ color_mode: 'temp', state: '#ff2200' });
        });

        it('switches an RGB lamp to temp, then back to color on set #hex', async () => {
            expect((await send('output_31', 'set_ct 3000')).color_mode).toBe('temp');
            const back = await send('output_31', 'set #00ff00');
            expect(back).toMatchObject({ state: '#00ff00', color_mode: 'color' });
        });
    });

    it('broadcasts io_changed to a second client', async () => {
        const { client: a } = await login();
        const { client: b } = await login();

        a.send({ msg: 'set_state', data: { id: 'output_1', value: 'false' } });

        const onA = await a.waitFor(ioChangedFor('output_1'));
        const onB = await b.waitFor(ioChangedFor('output_1'));
        const expected = {
            msg: 'event',
            data: { type_str: 'io_changed', data: { id: 'output_1', state: 'false' } },
        };
        expect(onA).toEqual(expected);
        expect(onB).toEqual(expected);
    });

    it('persists the new state into the next get_home', async () => {
        const { client } = await login();
        client.send({ msg: 'set_state', data: { id: 'output_2', value: 'set 80' } });
        await client.waitFor(ioChangedFor('output_2'));

        client.send({ msg: 'get_home' });
        const home = await client.waitFor(isGetHome);
        const io = home.data.home.flatMap((r) => r.items).find((i) => i.id === 'output_2');
        expect(io.state).toBe('80');
    });

    it('does not broadcast for a scenario, but still logs the frame', async () => {
        const { client } = await login();
        const frame = { msg: 'set_state', data: { id: 'output_5', value: 'true' } };
        client.send(frame);
        await sleep(150);

        expect(client.frames.filter((f) => f.msg === 'event')).toEqual([]);
        const { body } = await control({ op: 'log' });
        expect(body.log.map((e) => e.frame)).toContainEqual(frame);
    });

    it('does not broadcast for read-only IOs or unknown ids', async () => {
        const { client } = await login();
        client.send({ msg: 'set_state', data: { id: 'input_1', value: '99' } }); // temp
        client.send({ msg: 'set_state', data: { id: 'nope_42', value: 'true' } });
        await sleep(150);
        expect(client.frames.filter((f) => f.msg === 'event')).toEqual([]);
    });

    it('is ignored before login', async () => {
        const c = createClient();
        await c.opened;
        c.send({ msg: 'set_state', data: { id: 'output_1', value: 'false' } });
        await sleep(150);
        expect(c.frames).toEqual([]);
    });
});

describe('set_state transitions', () => {
    const io = (gui_type, state) => ({ gui_type, state });

    const cases = [
        // [gui_type, current state, sent value, expected next state]
        ['light', 'true', 'false', 'false'],
        ['light', 'false', 'true', 'true'],
        ['var_bool', 'false', 'true', 'true'],

        ['light_dimmer', 'set 50', 'set 30', '30'],
        ['light_dimmer', '30', 'true', '100'],
        ['light_dimmer', '30', 'false', '0'],
        ['light_dimmer', '30', 'set 999', '100'], // clamped
        ['light_dimmer', '30', 'set -5', '0'], // clamped

        ['light_rgb', '#ff2200', 'set #00ff00', '#00ff00'],
        ['light_rgb', '#ff2200', 'false', '#000000'],
        ['light_rgb', '0', 'true', '#ffffff'], // no colour remembered yet
        ['light_rgb', '#ff2200', 'true', '#ff2200'], // already lit: unchanged

        ['shutter', 'false', 'up', 'true'],
        ['shutter', 'true', 'down', 'false'],
        ['shutter', 'true', 'stop', null], // freeze, no observable change

        ['shutter_smart', 'up 100', 'down', 'down 100'],
        ['shutter_smart', 'down 35', 'up', 'up 0'],
        ['shutter_smart', 'down 35', 'stop', 'stop 35'],
        ['shutter_smart', 'down 35', 'set 70', 'stop 70'],

        ['var_int', '7', 'inc', '8'],
        ['var_int', '7', 'dec', '6'],
        ['analog_out', '20', 'inc', '21'],
        ['analog_out', '20', 'dec', '19'],

        ['var_string', '', 'hello world', 'hello world'],
        ['string_out', 'Bonne nuit', 'Bonjour', 'Bonjour'],

        ['scenario', 'false', 'true', null], // fire and forget
        ['temp', '21.5', '30', null],
        ['analog_in', '412', '0', null],
        ['string_in', '07:15', 'x', null],
        ['what_is_this', 'x', 'true', null],
    ];

    it.each(cases)('%s: %j + %j -> %j', (guiType, state, value, expected) => {
        expect(nextState(io(guiType, state), value)).toBe(expected);
    });

    it('restores the last lit colour when an rgb IO is switched back on', async () => {
        const { client } = await login();
        // output_3 starts at #ff2200
        client.send({ msg: 'set_state', data: { id: 'output_3', value: 'false' } });
        expect((await client.waitFor(ioChangedFor('output_3'))).data.data.state).toBe('#000000');

        client.send({ msg: 'set_state', data: { id: 'output_3', value: 'true' } });
        expect((await client.waitFor(ioChangedFor('output_3'))).data.data.state).toBe('#ff2200');
    });
});

describe('/control', () => {
    it('answers GET with a status snapshot (the readiness probe)', async () => {
        const res = await fetch(server.controlUrl);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('application/json');
        const body = await res.json();
        expect(body).toMatchObject({ ok: true, service: 'calaos-mock-server', port: server.port });
    });

    it('push_io broadcasts io_changed to every client', async () => {
        const { client: a } = await login();
        const { client: b } = await login();

        const { status, body } = await control({ op: 'push_io', id: 'input_1', state: '30.5' });
        expect(status).toBe(200);
        expect(body).toMatchObject({ ok: true, known: true });

        for (const c of [a, b]) {
            const event = await c.waitFor(ioChangedFor('input_1'));
            expect(event.data.data.state).toBe('30.5');
        }

        // ...and it sticks, even though temp is read-only over the protocol.
        a.send({ msg: 'get_home' });
        const home = await a.waitFor(isGetHome);
        const io = home.data.home.flatMap((r) => r.items).find((i) => i.id === 'input_1');
        expect(io.state).toBe('30.5');
    });

    it('push_io on an unknown id still broadcasts, flagged as unknown', async () => {
        const { client } = await login();
        const { body } = await control({ op: 'push_io', id: 'ghost_1', state: 'true' });
        expect(body.known).toBe(false);
        await expect(client.waitFor(ioChangedFor('ghost_1'))).resolves.toBeTruthy();
    });

    it('push_io rejects a missing id', async () => {
        const { status } = await control({ op: 'push_io', state: 'true' });
        expect(status).toBe(400);
    });

    it('drop destroys every open socket', async () => {
        const { client: a } = await login();
        const { client: b } = await login();

        const { body } = await control({ op: 'drop' });
        expect(body).toMatchObject({ ok: true, dropped: 2 });

        // terminate() means an abnormal close (1006), which is what drives the
        // client's reconnect path.
        await expect(a.closed).resolves.toBe(1006);
        await expect(b.closed).resolves.toBe(1006);

        const status = await (await fetch(server.controlUrl)).json();
        expect(status.clients).toBe(0);
    });

    it('log records every received frame in order, with the raw text', async () => {
        const { client } = await login();
        const setState = { msg: 'set_state', data: { id: 'output_1', value: 'false' } };
        client.send({ msg: 'get_home' });
        client.send(setState);
        await client.waitFor(ioChangedFor('output_1'));

        const { body } = await control({ op: 'log' });
        expect(body.log.map((e) => e.frame.msg)).toEqual(['login', 'get_home', 'set_state']);
        expect(body.log.map((e) => e.seq)).toEqual([0, 1, 2]);

        const last = body.log.at(-1);
        expect(last.frame).toEqual(setState); // E2E asserts exact set_state frames
        expect(JSON.parse(last.raw)).toEqual(setState);

        // clientId is a per-socket counter for the lifetime of the process
        // (reset does not renumber live sockets), so only its stability matters.
        const ids = new Set(body.log.map((e) => e.clientId));
        expect(ids.size).toBe(1);
        expect(typeof [...ids][0]).toBe('number');
    });

    it('log keeps unparseable frames with frame:null', async () => {
        const c = createClient();
        await c.opened;
        c.ws.send('}{');
        await sleep(100);
        const { body } = await control({ op: 'log' });
        expect(body.log).toHaveLength(1);
        expect(body.log[0]).toMatchObject({ raw: '}{', frame: null });
    });

    it('latency delays outgoing frames', async () => {
        await control({ op: 'latency', ms: 250 });
        const c = createClient();
        await c.opened;
        const started = Date.now();
        c.send({ msg: 'login', data: { cn_user: 'demo', cn_pass: 'demo' } });
        await c.waitFor(isLogin);
        expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    });

    it('latency rejects a negative delay', async () => {
        const { status } = await control({ op: 'latency', ms: -1 });
        expect(status).toBe(400);
    });

    it('reset reloads the fixture state and clears the log, scenario and latency', async () => {
        const { client } = await login();
        client.send({ msg: 'set_state', data: { id: 'output_1', value: 'false' } });
        await client.waitFor(ioChangedFor('output_1'));
        await control({ op: 'scenario', name: 'reject_all_logins' });
        await control({ op: 'latency', ms: 120 });

        expect((await control({ op: 'reset' })).body).toMatchObject({ ok: true });

        const status = await (await fetch(server.controlUrl)).json();
        expect(status).toMatchObject({ scenario: null, latencyMs: 0, logSize: 0 });
        expect((await control({ op: 'log' })).body.log).toEqual([]);

        // Fresh client, because reset does not drop existing sockets.
        const { client: after, reply } = await login();
        expect(reply.data.success).toBe('true'); // scenario really is gone
        after.send({ msg: 'get_home' });
        const home = await after.waitFor(isGetHome);
        expect(withoutProgram(home.data)).toEqual(FIXTURE); // fixture state restored
    });

    it('rejects unknown ops and bad JSON', async () => {
        const unknown = await control({ op: 'teleport' });
        expect(unknown.status).toBe(400);
        expect(unknown.body.known).toContain('push_io');

        const bad = await fetch(server.controlUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{oops',
        });
        expect(bad.status).toBe(400);
    });
});

describe('/control scenarios', () => {
    it('login_fail_once refuses exactly one login', async () => {
        await control({ op: 'scenario', name: 'login_fail_once' });
        expect((await login()).reply.data.success).toBe('false');
        expect((await login()).reply.data.success).toBe('true');
        expect((await login()).reply.data.success).toBe('true');
    });

    it('reject_all_logins refuses every login', async () => {
        await control({ op: 'scenario', name: 'reject_all_logins' });
        expect((await login()).reply.data.success).toBe('false');
        expect((await login()).reply.data.success).toBe('false');
    });

    it('silent_login never answers', async () => {
        await control({ op: 'scenario', name: 'silent_login' });
        const c = createClient();
        await c.opened;
        c.send({ msg: 'login', data: { cn_user: 'demo', cn_pass: 'demo' } });
        await sleep(200);
        expect(c.frames).toEqual([]);
        // The frame was still received and logged.
        expect((await control({ op: 'log' })).body.log).toHaveLength(1);
    });

    it('scenario reset clears the active scenario', async () => {
        await control({ op: 'scenario', name: 'reject_all_logins' });
        expect((await login()).reply.data.success).toBe('false');
        await control({ op: 'scenario', name: 'reset' });
        expect((await login()).reply.data.success).toBe('true');
    });

    it('rejects an unknown scenario name', async () => {
        const { status, body } = await control({ op: 'scenario', name: 'explode' });
        expect(status).toBe(400);
        expect(body.known).toEqual([
            'login_fail_once',
            'silent_login',
            'reject_all_logins',
            'reset',
        ]);
    });
});

// Audio protocol per docs/audio-protocol.md (derived from calaos_base master).

const audioEventOf = (typeStr, playerId) => (f) =>
    f.msg === 'event' && f.data?.type_str === typeStr && f.data?.data?.player_id === playerId;

describe('audio: get_state', () => {
    it('expands audio player ids into the detailed player object', async () => {
        const { client } = await login();
        client.send({ msg: 'get_state', msg_id: '42', data: { items: ['audio_1', 'output_1', 'ghost'] } });
        const frame = await client.waitFor((f) => f.msg === 'get_state');

        expect(frame.msg_id).toBe('42'); // replies echo msg_id, like upstream
        expect(frame.data.output_1).toBe('true'); // plain IOs stay flat strings
        expect(frame.data.ghost).toBeUndefined(); // unknown ids silently skipped

        const player = frame.data.audio_1;
        expect(Object.keys(player).sort()).toEqual([
            'current_track',
            'playlist_current_track',
            'playlist_size',
            'status',
            'time_elapsed',
            'volume',
        ]);
        expect(player).toMatchObject({
            playlist_current_track: '1',
            volume: '35',
            playlist_size: '3',
            status: 'playing', // get_state vocabulary; events say 'play'
        });
        expect(player.current_track).toEqual(AUDIO_FIXTURE.audio_1.playlist[1]);
        // Seeded at 42.5s and playing since reset: the clock is running.
        expect(Number.parseFloat(player.time_elapsed)).toBeGreaterThanOrEqual(42.5);
    });

    it('answers a data-less get_state without a data key', async () => {
        const { client } = await login();
        client.send({ msg: 'get_state' });
        expect(await client.waitFor((f) => f.msg === 'get_state')).toEqual({ msg: 'get_state' });
    });
});

describe('audio: transport via set_state', () => {
    it('pause: command echo, full-envelope status event, on<state> frame', async () => {
        const { client } = await login();
        client.send({ msg: 'set_state', data: { id: 'audio_1', value: 'pause' } });

        // 1. AudioPlayer::set_value always echoes the raw command as io_changed.
        expect(await client.waitFor(ioChangedFor('audio_1'))).toEqual({
            msg: 'event',
            data: { type_str: 'io_changed', data: { id: 'audio_1', state: 'pause' } },
        });
        // 2. The audio event carries the real server's full envelope.
        expect(await client.waitFor(audioEventOf('audio_status_changed', 'audio_1'))).toEqual({
            msg: 'event',
            data: {
                event_raw: 'audio_status_changed player_id:audio_1 state:pause',
                type: '19',
                type_str: 'audio_status_changed',
                data: { player_id: 'audio_1', state: 'pause' },
            },
        });
        // 3. hasChanged() fires io_changed 'onpause'.
        expect((await client.waitFor(ioChangedFor('audio_1'))).data.data.state).toBe('onpause');

        client.send({ msg: 'get_state', data: { items: ['audio_1'] } });
        const { data } = await client.waitFor((f) => f.msg === 'get_state');
        expect(data.audio_1.status).toBe('pause');
    });

    it('a no-op command (play while playing) only echoes', async () => {
        const { client } = await login();
        client.send({ msg: 'set_state', data: { id: 'audio_1', value: 'play' } });
        await client.waitFor(ioChangedFor('audio_1'));
        await sleep(150);
        expect(client.frames.filter((f) => f.data?.type_str?.startsWith('audio_'))).toEqual([]);
    });

    it('stop resets the elapsed-time clock', async () => {
        const { client } = await login();
        client.send({ msg: 'set_state', data: { id: 'audio_1', value: 'stop' } });
        await client.waitFor(audioEventOf('audio_status_changed', 'audio_1'));

        client.send({ msg: 'get_state', data: { items: ['audio_1'] } });
        const { data } = await client.waitFor((f) => f.msg === 'get_state');
        expect(data.audio_1).toMatchObject({ status: 'stop', time_elapsed: '0' });
    });

    it('next/previous move through the playlist, wrapping, with song events', async () => {
        const { client } = await login();

        client.send({ msg: 'set_state', data: { id: 'audio_1', value: 'next' } });
        expect(await client.waitFor(audioEventOf('audio_song_changed', 'audio_1'))).toEqual({
            msg: 'event',
            data: {
                event_raw: 'audio_song_changed player_id:audio_1',
                type: '13',
                type_str: 'audio_song_changed',
                data: { player_id: 'audio_1' },
            },
        });

        client.send({ msg: 'set_state', data: { id: 'audio_1', value: 'next' } }); // 2 → wraps to 0
        await client.waitFor(audioEventOf('audio_song_changed', 'audio_1'));

        client.send({ msg: 'get_state', data: { items: ['audio_1'] } });
        const { data } = await client.waitFor((f) => f.msg === 'get_state');
        expect(data.audio_1.playlist_current_track).toBe('0');
        expect(data.audio_1.current_track.title).toBe('Sunrise Over Wago');
    });

    it('volume set/up/down clamp to 0-100 and emit volume events', async () => {
        const { client } = await login();

        client.send({ msg: 'set_state', data: { id: 'audio_1', value: 'volume set 55' } });
        expect(await client.waitFor(audioEventOf('audio_volume_changed', 'audio_1'))).toEqual({
            msg: 'event',
            data: {
                event_raw: 'audio_volume_changed player_id:audio_1 volume:55',
                type: '20',
                type_str: 'audio_volume_changed',
                data: { player_id: 'audio_1', volume: '55' },
            },
        });
        expect((await client.waitFor(ioChangedFor('audio_1'))).data.data.state).toBe('onvolumechange');

        client.send({ msg: 'set_state', data: { id: 'audio_1', value: 'volume up 5' } });
        const up = await client.waitFor(audioEventOf('audio_volume_changed', 'audio_1'));
        expect(up.data.data.volume).toBe('60');

        client.send({ msg: 'set_state', data: { id: 'audio_1', value: 'volume down 200' } });
        const down = await client.waitFor(audioEventOf('audio_volume_changed', 'audio_1'));
        expect(down.data.data.volume).toBe('0'); // clamped

        client.send({ msg: 'set_state', data: { id: 'audio_1', value: 'volume set 250' } });
        const capped = await client.waitFor(audioEventOf('audio_volume_changed', 'audio_1'));
        expect(capped.data.data.volume).toBe('100'); // clamped
    });

    it('unknown player commands are accepted and only echoed, like upstream', async () => {
        const { client } = await login();
        client.send({ msg: 'set_state', msg_id: '9', data: { id: 'audio_1', value: 'boogie' } });

        expect((await client.waitFor(ioChangedFor('audio_1'))).data.data.state).toBe('boogie');
        // set_value always returns true, so the reply is still a success.
        expect(await client.waitFor((f) => f.msg === 'set_state')).toEqual({
            msg: 'set_state',
            msg_id: '9',
            data: { success: 'true' },
        });
        expect(client.frames.filter((f) => f.data?.type_str?.startsWith('audio_'))).toEqual([]);
    });

    it('set_state replies only when a msg_id rides along', async () => {
        const { client } = await login();

        client.send({ msg: 'set_state', msg_id: 'a', data: { id: 'output_1', value: 'false' } });
        expect(await client.waitFor((f) => f.msg === 'set_state')).toEqual({
            msg: 'set_state',
            msg_id: 'a',
            data: { success: 'true' },
        });

        client.send({ msg: 'set_state', msg_id: 'b', data: { id: 'ghost', value: 'true' } });
        expect((await client.waitFor((f) => f.msg === 'set_state')).data.success).toBe('false');

        client.send({ msg: 'set_state', msg_id: 'c', data: { id: 'input_1', value: '30' } });
        expect((await client.waitFor((f) => f.msg === 'set_state')).data.success).toBe('false');

        client.send({ msg: 'set_state', data: { id: 'output_1', value: 'true' } });
        await client.waitFor(ioChangedFor('output_1'));
        await sleep(100);
        expect(client.frames.filter((f) => f.msg === 'set_state')).toHaveLength(3);
    });

    it('control reset restores the seeded audio state', async () => {
        const { client } = await login();
        client.send({ msg: 'set_state', data: { id: 'audio_1', value: 'stop' } });
        await client.waitFor(audioEventOf('audio_status_changed', 'audio_1'));

        await control({ op: 'reset' });

        client.send({ msg: 'get_state', data: { items: ['audio_1'] } });
        const { data } = await client.waitFor((f) => f.msg === 'get_state');
        expect(data.audio_1).toMatchObject({ status: 'playing', volume: '35' });
    });
});

describe('audio: queries', () => {
    it('get_playlist_size / get_time / get_playlist_item answer per spec', async () => {
        const { client } = await login();

        client.send({ msg: 'audio', msg_id: '1', data: { audio_action: 'get_playlist_size', id: 'audio_1' } });
        expect(await client.waitFor((f) => f.msg === 'audio')).toEqual({
            msg: 'audio',
            msg_id: '1',
            data: { playlist_size: '3' },
        });

        client.send({ msg: 'audio', data: { audio_action: 'get_time', id: 'audio_1' } });
        const time = await client.waitFor((f) => f.msg === 'audio');
        expect(Object.keys(time.data)).toEqual(['time_elapsed']);
        expect(Number.parseFloat(time.data.time_elapsed)).toBeGreaterThanOrEqual(42.5);

        client.send({ msg: 'audio', data: { audio_action: 'get_playlist_item', id: 'audio_1', item: '0' } });
        expect((await client.waitFor((f) => f.msg === 'audio')).data).toEqual(
            AUDIO_FIXTURE.audio_1.playlist[0],
        );

        // Out of range answers an empty track object, like upstream.
        client.send({ msg: 'audio', data: { audio_action: 'get_playlist_item', id: 'audio_1', item: '9' } });
        expect((await client.waitFor((f) => f.msg === 'audio')).data).toEqual({});
    });

    it('get_cover_url yields an LMS-style URL, empty when no artwork', async () => {
        const { client } = await login();

        client.send({ msg: 'audio', data: { audio_action: 'get_cover_url', id: 'audio_1' } });
        expect((await client.waitFor((f) => f.msg === 'audio')).data).toEqual({
            cover: `http://127.0.0.1:${server.port}/music/17/cover.jpg`,
        });

        client.send({ msg: 'audio', data: { audio_action: 'get_cover_url', id: 'audio_2' } });
        expect((await client.waitFor((f) => f.msg === 'audio')).data).toEqual({ cover: '' });
    });

    it("answers upstream's error strings (typos faithful)", async () => {
        const { client } = await login();

        client.send({ msg: 'audio', data: { audio_action: 'warp_ten', id: 'audio_1' } });
        expect((await client.waitFor((f) => f.msg === 'audio')).data).toEqual({
            error: 'unkown audio_action',
        });

        client.send({ msg: 'audio', data: { audio_action: 'get_time' } });
        expect((await client.waitFor((f) => f.msg === 'audio')).data).toEqual({
            error: 'empty player id',
        });

        client.send({ msg: 'audio', data: { audio_action: 'get_time', id: 'ghost' } });
        expect((await client.waitFor((f) => f.msg === 'audio')).data).toEqual({
            error: 'unkown player_id',
        });

        client.send({ msg: 'audio', data: { audio_action: 'get_playlist_item', id: 'audio_1', item: 'x' } });
        expect((await client.waitFor((f) => f.msg === 'audio')).data).toEqual({
            error: 'wrong item',
        });
    });

    it('get_playlist returns the full playlist, {success:"false"} for unknown ids', async () => {
        const { client } = await login();

        client.send({ msg: 'get_playlist', msg_id: '5', data: { id: 'audio_1' } });
        expect(await client.waitFor((f) => f.msg === 'get_playlist')).toEqual({
            msg: 'get_playlist',
            msg_id: '5',
            data: {
                current_track: '1',
                count: '3',
                items: AUDIO_FIXTURE.audio_1.playlist,
            },
        });

        client.send({ msg: 'get_playlist', data: { id: 'ghost' } });
        expect((await client.waitFor((f) => f.msg === 'get_playlist')).data).toEqual({
            success: 'false',
        });
    });

    it('audio queries are ignored before login', async () => {
        const c = createClient();
        await c.opened;
        c.send({ msg: 'audio', data: { audio_action: 'get_time', id: 'audio_1' } });
        c.send({ msg: 'get_playlist', data: { id: 'audio_1' } });
        c.send({ msg: 'get_state', data: { items: ['audio_1'] } });
        await sleep(150);
        expect(c.frames).toEqual([]);
    });
});

describe('/control push_audio', () => {
    it('pushes status/volume/track and broadcasts the matching events', async () => {
        const { client: a } = await login();
        const { client: b } = await login();

        const { status, body } = await control({
            op: 'push_audio',
            id: 'audio_1',
            status: 'pause',
            volume: 80,
            track: { title: 'Injected', artist: 'Test Rig', album: 'E2E', duration: '10' },
        });
        expect(status).toBe(200);
        expect(body).toMatchObject({ ok: true, known: true });

        for (const c of [a, b]) {
            expect((await c.waitFor(audioEventOf('audio_status_changed', 'audio_1'))).data.data.state).toBe('pause');
            expect((await c.waitFor(audioEventOf('audio_volume_changed', 'audio_1'))).data.data.volume).toBe('80');
            await c.waitFor(audioEventOf('audio_song_changed', 'audio_1'));
        }

        a.send({ msg: 'get_state', data: { items: ['audio_1'] } });
        const { data } = await a.waitFor((f) => f.msg === 'get_state');
        expect(data.audio_1).toMatchObject({ status: 'pause', volume: '80' });
        expect(data.audio_1.current_track.title).toBe('Injected');
    });

    it('still broadcasts for unknown players, flagged as unknown', async () => {
        const { client } = await login();
        const { body } = await control({ op: 'push_audio', id: 'ghost_9', status: 'play' });
        expect(body.known).toBe(false);
        await client.waitFor(audioEventOf('audio_status_changed', 'ghost_9'));
    });

    it('rejects a missing id and an empty patch', async () => {
        expect((await control({ op: 'push_audio', status: 'play' })).status).toBe(400);
        expect((await control({ op: 'push_audio', id: 'audio_1' })).status).toBe(400);
    });

    it('is advertised in the control ops list', async () => {
        const statusBody = await (await fetch(server.controlUrl)).json();
        expect(statusBody.ops).toContain('push_audio');
    });
});

describe('cover art over HTTP', () => {
    it('serves the LMS-style cover URL without auth, like a real LMS', async () => {
        const res = await fetch(`${server.url}/music/17/cover.jpg`);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('image/jpeg');
        const bytes = Buffer.from(await res.arrayBuffer());
        expect(bytes.subarray(0, 2).toString('hex')).toBe('ffd8'); // JPEG SOI
        expect(bytes.equals(COVER_JPG)).toBe(true);
    });

    it('404s an unknown artwork id', async () => {
        expect((await fetch(`${server.url}/music/999/cover.jpg`)).status).toBe(404);
    });

    it('POST /api get_cover returns the base64 cover envelope', async () => {
        const res = await fetch(`${server.url}/api`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ cn_user: 'demo', cn_pass: 'demo', action: 'get_cover', id: 'audio_1' }),
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toMatchObject({
            success: 'true',
            contenttype: 'image/jpeg',
            encoding: 'base64',
        });
        expect(Buffer.from(body.data, 'base64').equals(COVER_JPG)).toBe(true);
    });

    it('POST /api get_cover fails per upstream shapes', async () => {
        const post = async (payload) =>
            fetch(`${server.url}/api`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(payload),
            });

        // Bad credentials: plain HTTP 400, not JSON.
        const bad = await post({ cn_user: 'demo', cn_pass: 'nope', action: 'get_cover', id: 'audio_1' });
        expect(bad.status).toBe(400);

        // Unknown player id.
        const ghost = await post({ cn_user: 'demo', cn_pass: 'demo', action: 'get_cover', id: 'ghost' });
        expect(await ghost.json()).toEqual({ success: 'false', error_str: 'id not set' });

        // Player without artwork (remote stream).
        const stream = await post({ cn_user: 'demo', cn_pass: 'demo', action: 'get_cover', id: 'audio_2' });
        expect(await stream.json()).toEqual({ success: 'false', error_str: 'unable get url' });

        // Anything else on POST /api is out of the mock's scope.
        const other = await post({ cn_user: 'demo', cn_pass: 'demo', action: 'get_home' });
        expect(other.status).toBe(400);
    });
});

describe('camera snapshot endpoint', () => {
    it('returns image/png with valid credentials', async () => {
        const res = await fetch(cameraUrl('camera_1'));
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('image/png');
        const bytes = Buffer.from(await res.arrayBuffer());
        expect(bytes.equals(CAMERA_PNG)).toBe(true);
    });

    it('serves every camera in the fixture', async () => {
        for (const cam of FIXTURE.cameras) {
            expect((await fetch(cameraUrl(cam.id))).status).toBe(200);
        }
    });

    it('403s on a wrong password', async () => {
        expect((await fetch(cameraUrl('camera_1', 'demo', 'nope'))).status).toBe(403);
    });

    it('403s when credentials are missing', async () => {
        const res = await fetch(`${server.url}/api?action=camera&type=get_picture&id=camera_1`);
        expect(res.status).toBe(403);
    });

    it('404s on an unknown camera id', async () => {
        expect((await fetch(cameraUrl('camera_99'))).status).toBe(404);
    });

    it('400s on an unsupported camera action', async () => {
        const res = await fetch(`${cameraUrl('camera_1')}`.replace('get_picture', 'get_video'));
        expect(res.status).toBe(400);
    });
});

describe('camera capture token', () => {
    const isToken = (f) => f.msg === 'camera_token';

    async function askToken(client, msgId = 'cam:1') {
        client.send({ msg: 'camera_token', msg_id: msgId });
        return client.waitFor(isToken);
    }

    function tokenUrl(token, id = 'camera_1') {
        return `${server.url}/api?action=camera&type=get_picture&camera_token=${encodeURIComponent(token)}&id=${id}`;
    }

    it('hands a logged-in session a 64-hex token, echoing msg_id', async () => {
        const { client } = await login();
        const reply = await askToken(client, 'cam:7');

        expect(reply.msg_id).toBe('cam:7');
        expect(reply.data.token).toMatch(/^[0-9a-f]{64}$/);
        expect(reply.data.expires_in).toBe('120');
    });

    it('stays silent for a session that is not logged in, like upstream', async () => {
        const client = createClient();
        await client.opened;

        client.send({ msg: 'camera_token', msg_id: 'cam:1' });
        await sleep(150);
        expect(client.frames.filter(isToken)).toEqual([]);
    });

    it('opens a snapshot with the token alone, as often as asked', async () => {
        const { client } = await login();
        const { token } = (await askToken(client)).data;

        for (let i = 0; i < 3; i += 1) {
            const res = await fetch(tokenUrl(token));
            expect(res.status).toBe(200);
            expect(res.headers.get('cache-control')).toBe('no-store');
        }
    });

    it('400s on a token it never issued, even next to valid credentials', async () => {
        expect((await fetch(tokenUrl('f'.repeat(64)))).status).toBe(400);
        // Present means token-only: cn_pass is not a fallback.
        const res = await fetch(`${cameraUrl('camera_1')}&camera_token=`);
        expect(res.status).toBe(400);
    });

    it('revokes the tokens of a session when its socket closes', async () => {
        const { client } = await login();
        const { token } = (await askToken(client)).data;

        client.ws.close();
        await client.closed;
        await sleep(20);

        expect((await fetch(tokenUrl(token))).status).toBe(400);
    });

    it('revokes every token on a change_cred', async () => {
        const { client } = await login();
        const other = (await login()).client;
        const { token } = (await askToken(other)).data;

        client.send({
            msg: 'settings',
            data: { action: 'change_cred', old_user: 'demo', old_pw: 'demo', new_user: 'demo', new_pw: 'other' },
        });
        expect((await client.waitFor((f) => f.msg === 'settings')).data.success).toBe('true');

        expect((await fetch(tokenUrl(token))).status).toBe(400);
    });

    it('evicts the oldest of a session past four tokens', async () => {
        const { client } = await login();
        const tokens = [];
        for (let i = 0; i < 5; i += 1) tokens.push((await askToken(client, `cam:${i}`)).data.token);

        expect((await fetch(tokenUrl(tokens[0]))).status).toBe(400);
        for (const token of tokens.slice(1)) expect((await fetch(tokenUrl(token))).status).toBe(200);
    });

    it('lets a test shorten the lifetime, and expires on time', async () => {
        expect((await control({ op: 'camera_token', ttl: 1 })).body).toMatchObject({ ttl: 1, issued: 0 });
        const { client } = await login();
        const reply = await askToken(client);
        expect(reply.data.expires_in).toBe('1');
        expect((await control({ op: 'camera_token' })).body).toMatchObject({ ttl: 1, issued: 1 });

        await sleep(1100);

        expect((await fetch(tokenUrl(reply.data.token))).status).toBe(400);
        expect((await control({ op: 'camera_token', ttl: 0 })).status).toBe(400);
    });
});

describe('http routing', () => {
    it('404s unknown paths', async () => {
        expect((await fetch(`${server.url}/nope`)).status).toBe(404);
    });

    it('400s a plain GET on /api', async () => {
        expect((await fetch(`${server.url}/api`)).status).toBe(400);
    });

    it('refuses a WebSocket upgrade outside /api', async () => {
        const c = createClient(`ws://127.0.0.1:${server.port}/socket`);
        await expect(c.opened).rejects.toThrow();
    });
});

// ------------------------------------------------------------- admin ---

describe('admin: unlock, set, actions (admin.mjs)', () => {
    const isReply = (msg, msgId) => (f) => f.msg === msg && f.msg_id === msgId;
    const isAdminEvent = (type) => (f) => f.msg === 'admin_event' && f.data?.type === type;

    /** Authenticated client with a helper that sends one admin frame and awaits its answer. */
    async function adminClient() {
        const { client } = await login();
        let seq = 0;
        return {
            client,
            async ask(msg, data) {
                const msgId = `t${++seq}`;
                client.send({ msg, msg_id: msgId, data });
                return (await client.waitFor(isReply(msg, msgId))).data;
            },
        };
    }

    /** `code_request`, then what the phone received: `{code_id, code}`. */
    async function requestCode(ask, session, codeAction, codeParams = {}) {
        const reply = await ask('admin', {
            action: 'code_request',
            admin_session: session,
            params: { code_action: codeAction, code_params: codeParams },
        });
        expect(reply.success).toBe('true');
        const pushed = (await control({ op: 'admin_status' })).body.pushed.at(-1);
        expect(pushed.code_id).toBe(reply.result.code_id);
        return { code_id: pushed.code_id, code: pushed.code };
    }

    async function unlock(ask, password = 'correct horse battery') {
        await control({ op: 'admin', password });
        const reply = await ask('admin_unlock', { admin_pass: password });
        expect(reply.success).toBe('true');
        return reply.admin_session;
    }

    it('ignores admin messages before login, like every other message', async () => {
        const c = createClient();
        await c.opened;
        c.send({ msg: 'admin', msg_id: '1', data: { action: 'update_status' } });
        await sleep(100);
        expect(c.frames).toEqual([]);
    });

    it('answers admin_not_set with api_allowed_hosts while no admin exists', async () => {
        await control({ op: 'admin', apiAllowedHosts: 'home.example.org' });
        const { ask } = await adminClient();

        const status = await ask('admin', { action: 'update_status' });
        expect(status).toEqual({
            success: 'false',
            error: 'admin_not_set',
            msg: expect.any(String),
            api_allowed_hosts: 'home.example.org',
        });
        const unlockReply = await ask('admin_unlock', { admin_pass: 'x' });
        expect(unlockReply.error).toBe('admin_not_set');
    });

    it('refuses the bootstrap on the factory household account', async () => {
        await control({ op: 'credentials', user: 'user', pass: 'pass' });
        const { client } = await login('user', 'pass');
        client.send({ msg: 'admin_set', msg_id: '1', data: { new_pass: 'a long admin password' } });
        const reply = (await client.waitFor(isReply('admin_set', '1'))).data;
        expect(reply.error).toBe('household_password_required');
    });

    it('change_cred rotates the household account and drops the session', async () => {
        await control({ op: 'credentials', user: 'user', pass: 'pass' });
        const { client } = await login('user', 'pass');
        client.send({
            msg: 'settings',
            data: { action: 'change_cred', old_user: 'user', old_pw: 'pass', new_user: 'raoul', new_pw: 's3cret' },
        });
        const reply = await client.waitFor((f) => f.msg === 'settings');
        expect(reply.data).toEqual({ action: 'change_cred', success: 'true' });

        // Logged out: get_home is ignored until a new login with the new pair.
        client.send({ msg: 'get_home' });
        await sleep(100);
        expect(client.frames.some(isGetHome)).toBe(false);
        client.send({ msg: 'login', data: { cn_user: 'raoul', cn_pass: 's3cret' } });
        expect((await client.waitFor(isLogin)).data.success).toBe('true');
        expect((await control({ op: 'reset' })).status).toBe(200);
        // And reset restores the startup account.
        expect((await login()).reply.data.success).toBe('true');
    });

    describe('approvers and push codes', () => {
        const PIXEL = '0c1d2e3f4a5b6c7d';
        const IPHONE = 'a1b2c3d4e5f60718';

        async function lastPushed() {
            return (await control({ op: 'admin_status' })).body.pushed.at(-1);
        }

        async function relay(ask, session, action, params) {
            return await ask('admin', { action, admin_session: session, params });
        }

        it('lists the phones without their tokens, two iPhones apart by dates', async () => {
            const { ask } = await adminClient();
            const session = await unlock(ask);
            const reply = await relay(ask, session, 'approver_candidates');
            expect(reply.result.map((c) => c.device_name)).toEqual(['Pixel 8', 'iPhone', 'iPhone']);
            for (const candidate of reply.result) {
                expect(Object.keys(candidate).sort()).toEqual(
                    ['approver', 'device_name', 'last_seen', 'platform', 'registered_at', 'secure', 'token_id'],
                );
                expect(candidate.approver).toBe(false);
            }
            expect((await relay(ask, session, 'approver_list')).result).toEqual([]);
        });

        it('first enrolment: a code to the new phone, confirmed, then an alert in the event log', async () => {
            await control({ op: 'admin', codeIntervalMs: 0 });
            const { client, ask } = await adminClient();
            const session = await unlock(ask);

            expect((await relay(ask, session, 'approver_enroll', { token_id: 'ffffffffffffffff' })).error).toBe(
                'invalid_request',
            );
            const enrol = await relay(ask, session, 'approver_enroll', { token_id: PIXEL });
            expect(enrol.success).toBe('true');
            expect(enrol.result).toEqual({ approver_id: expect.stringMatching(/^[0-9a-f]{16}$/), code_id: expect.any(String), expires_in: 60 });
            const pushed = await lastPushed();
            expect(pushed).toMatchObject({ token_id: PIXEL, code_id: enrol.result.code_id });

            const confirmed = await relay(ask, session, 'approver_confirm', { code_id: pushed.code_id, code: pushed.code });
            expect(confirmed.result).toMatchObject({ id: enrol.result.approver_id, device_name: 'Pixel 8', token_id: PIXEL });
            // Raised while the reply is built: already received by now.
            expect(client.frames.find(isAdminEvent('approver_set'))?.data).toEqual({
                type: 'approver_set',
                ts: expect.any(String),
            });

            const list = await relay(ask, session, 'approver_list');
            expect(list.result).toEqual([expect.objectContaining({ token_id: PIXEL, platform: 'android' })]);

            client.send({ msg: 'eventlog', msg_id: 'e1', data: { page: '0', per_page: '50' } });
            const log = (await client.waitFor(isReply('eventlog', 'e1'))).data;
            expect(log.events).toEqual([
                expect.objectContaining({
                    event_type: '22',
                    created_at: expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/),
                    event_raw: { message: 'New approver phone on your Calaos box: "Pixel 8"', pic_uid: '' },
                }),
            ]);
        });

        it('second enrolment needs a code from the first phone', async () => {
            await control({ op: 'admin', approvers: [PIXEL], codeIntervalMs: 0 });
            const { ask } = await adminClient();
            const session = await unlock(ask);

            expect((await relay(ask, session, 'approver_enroll', { token_id: IPHONE })).error).toBe('code_required');
            const request = await relay(ask, session, 'code_request', { code_action: 'approver_enroll', code_params: {} });
            const approval = await lastPushed();
            expect(approval).toMatchObject({ token_id: PIXEL, action: 'approver_enroll', code_id: request.result.code_id });

            const enrol = await relay(ask, session, 'approver_enroll', { token_id: IPHONE, code_id: approval.code_id, code: approval.code });
            expect(enrol.success).toBe('true');
            const own = await lastPushed();
            expect(own.token_id).toBe(IPHONE);
            await relay(ask, session, 'approver_confirm', { code_id: own.code_id, code: own.code });
            expect((await control({ op: 'admin_status' })).body.approvers.map((a) => a.token_id)).toEqual([PIXEL, IPHONE]);

            // Two at most.
            expect((await relay(ask, session, 'code_request', { code_action: 'approver_enroll' })).error).toBe('approver_limit');
        });

        it('the last approver cannot be removed; with two, a code removes one', async () => {
            await control({ op: 'admin', approvers: [PIXEL], codeIntervalMs: 0 });
            const { ask } = await adminClient();
            const session = await unlock(ask);
            const [only] = (await relay(ask, session, 'approver_list')).result;
            expect(
                (await relay(ask, session, 'code_request', { code_action: 'approver_remove', code_params: { approver_id: only.id } })).error,
            ).toBe('approver_last');

            await control({ op: 'admin', approvers: [PIXEL, IPHONE] });
            const [first, second] = (await relay(ask, session, 'approver_list')).result;
            const code = await requestCode(ask, session, 'approver_remove', { approver_id: second.id });
            // A code bound to another phone's removal is a wrong code.
            expect((await relay(ask, session, 'approver_remove', { approver_id: first.id, ...code })).error).toBe('bad_code');
            const fresh = await requestCode(ask, session, 'approver_remove', { approver_id: second.id });
            expect((await relay(ask, session, 'approver_remove', { approver_id: second.id, ...fresh })).result).toEqual({
                approver_id: second.id,
            });
        });

        it('wrong codes count down, an expired one says so, the fifth ends the session', async () => {
            await control({ op: 'admin', approvers: [PIXEL], codeIntervalMs: 0 });
            const { ask } = await adminClient();
            const session = await unlock(ask);
            const change = { new_pass: 'another long password', admin_session: session };
            const code = await requestCode(ask, session, 'admin_password', { password: change.new_pass });
            const wrong = code.code === '000000' ? '111111' : '000000';

            const first = await ask('admin_set', { ...change, code_id: code.code_id, code: wrong });
            expect(first).toMatchObject({ error: 'bad_code', attempts_left: '4' });

            await control({ op: 'admin', expireCodes: true });
            expect((await ask('admin_set', { ...change, ...code })).error).toBe('code_expired');

            const again = await requestCode(ask, session, 'admin_password', { password: change.new_pass });
            for (const left of ['3', '2', '1', '0']) {
                expect((await ask('admin_set', { ...change, code_id: again.code_id, code: wrong })).attempts_left).toBe(left);
            }
            expect((await ask('admin_set', { ...change, ...again })).error).toBe('bad_session');
        });

        it('pushes nothing to a phone whose token is gone, and follows approver_id', async () => {
            await control({
                op: 'admin',
                codeIntervalMs: 0,
                approvers: [{ token_id: 'dddddddddddddddd', device_name: 'Old phone' }, PIXEL],
            });
            const { ask } = await adminClient();
            const session = await unlock(ask);
            const [dead, alive] = (await relay(ask, session, 'approver_list')).result;
            expect(dead).toMatchObject({ device_name: 'Old phone', last_seen: '' });

            // The default is the oldest approver: the code is made, but nobody receives it.
            const password = { code_action: 'admin_password', code_params: { password: 'another long password' } };
            expect((await relay(ask, session, 'code_request', password)).success).toBe('true');
            expect((await control({ op: 'admin_status' })).body.pushed).toEqual([]);
            await relay(ask, session, 'code_request', { ...password, approver_id: alive.id });
            expect(await lastPushed()).toMatchObject({ token_id: PIXEL, approver_id: alive.id });
        });

        it('buries alerts under IO history on demand, newest first, by pages', async () => {
            await control({ op: 'admin', alerts: [{ type: 'approver_set', device_name: 'Squatter' }] });
            await control({ op: 'admin', noiseEvents: 120 });
            const { client } = await adminClient();
            client.send({ msg: 'eventlog', msg_id: 'p0', data: { page: '0', per_page: '100' } });
            const first = (await client.waitFor(isReply('eventlog', 'p0'))).data;
            expect(first).toMatchObject({ total_page: 2, total_count: 121 });
            expect(first.events.every((e) => e.event_type === '3')).toBe(true);
            expect(first.events[0].id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
            client.send({ msg: 'eventlog', msg_id: 'p1', data: { page: '1', per_page: '100' } });
            const second = (await client.waitFor(isReply('eventlog', 'p1'))).data;
            expect(second.events.at(-1).event_raw.message).toBe('New approver phone on your Calaos box: "Squatter"');
            expect((await control({ op: 'admin_status' })).body.eventlogReads).toBe(2);
        });

        it('serves one event by uuid and its picture over POST /api', async () => {
            await control({ op: 'admin', eventSamples: true });
            const { ask } = await adminClient();
            const one = await ask('eventlog', { uuid: 'sample-push-ok' });
            expect(one).toMatchObject({ id: 'sample-push-ok', event_type: '22', pic_uid: 'pic-ok' });
            expect(await ask('eventlog', { uuid: 'nope' })).toEqual({ error: 'event not found' });

            const post = (picUid) =>
                fetch(`${server.url}/api`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ cn_user: 'demo', cn_pass: 'demo', action: 'event_picture', pic_uid: picUid }),
                });
            const ok = await post('pic-ok');
            expect(ok.headers.get('content-type')).toBe('image/jpeg');
            expect(Buffer.from(await ok.arrayBuffer()).equals(COVER_JPG)).toBe(true);
            expect((await post('pic-gone')).status).toBe(404);
            expect((await control({ op: 'admin_status' })).body.eventPictureReads).toBe(2);

            // Wrong credentials are refused before the picture is looked up.
            const wrong = await fetch(`${server.url}/api`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ cn_user: 'demo', cn_pass: 'nope', action: 'event_picture', pic_uid: 'pic-ok' }),
            });
            expect(wrong.status).toBe(400);
            expect((await control({ op: 'admin_status' })).body.eventPictureReads).toBe(2);
        });

        it('keeps 10 s between two codes of a session', async () => {
            await control({ op: 'admin', approvers: [PIXEL] });
            const { ask } = await adminClient();
            const session = await unlock(ask);
            await requestCode(ask, session, 'approver_enroll');
            const second = await relay(ask, session, 'code_request', { code_action: 'approver_enroll' });
            expect(second).toMatchObject({ error: 'rate_limited', retry_after: expect.stringMatching(/^(9|10)$/) });
        });
    });

    it('bootstrap: password rules, admin_set event, then unlock and change', async () => {
        const { client, ask } = await adminClient();

        expect((await ask('admin_set', { new_pass: 'short' })).error).toBe('password_too_short');
        expect((await ask('admin_set', { new_pass: 'short' })).min_length).toBe('10');
        expect(await ask('admin_set', { new_pass: 'a long admin password' })).toEqual({
            success: 'true',
            mode: 'bootstrap',
        });
        const evt = await client.waitFor(isAdminEvent('admin_set'));
        expect(evt.data).toEqual({ type: 'admin_set', ts: expect.any(String) });

        expect((await ask('admin_set', { new_pass: 'another long password' })).error).toBe('admin_already_set');
        expect((await ask('admin_unlock', { admin_pass: 'nope nope nope' })).error).toBe('bad_password');

        const unlocked = await ask('admin_unlock', { admin_pass: 'a long admin password' });
        expect(unlocked.success).toBe('true');
        expect(unlocked.admin_session).toMatch(/^[0-9a-f]{64}$/);
        expect(unlocked.expires_in).toBe('900');

        // A change needs a code from an approver phone; without one, SSH only.
        const change = { new_pass: 'another long password', admin_session: unlocked.admin_session };
        expect((await ask('admin_set', change)).error).toBe('approver_required');
        await control({ op: 'admin', approvers: ['0c1d2e3f4a5b6c7d'] });
        expect((await ask('admin_set', change)).error).toBe('code_required');
        const code = await requestCode(ask, unlocked.admin_session, 'admin_password', {
            password: 'another long password',
        });

        // A change invalidates every session, the caller's included.
        expect(await ask('admin_set', { ...change, ...code })).toEqual({ success: 'true', mode: 'change' });
        expect((await ask('admin', { action: 'system_info', admin_session: unlocked.admin_session })).error).toBe(
            'bad_session',
        );
        expect((await ask('admin_unlock', { admin_pass: 'another long password' })).success).toBe('true');
    });

    it('rate-limits after five wrong passwords', async () => {
        await control({ op: 'admin', password: 'correct horse battery' });
        const { ask } = await adminClient();
        for (let i = 0; i < 5; i++) {
            expect((await ask('admin_unlock', { admin_pass: 'wrong' })).error).toBe('bad_password');
        }
        const limited = await ask('admin_unlock', { admin_pass: 'correct horse battery' });
        expect(limited.error).toBe('rate_limited');
        expect(Number(limited.retry_after)).toBeGreaterThan(0);
    });

    it('update_status needs no session; the other actions do', async () => {
        await control({ op: 'admin', password: 'correct horse battery' });
        const { ask } = await adminClient();

        const status = await ask('admin', { action: 'update_status' });
        expect(status.success).toBe('true');
        expect(status.result).toEqual({ progress: expect.objectContaining({ status: 'idle' }), job: null });

        expect((await ask('admin', { action: 'update_check' })).error).toBe('bad_session');
        expect((await ask('admin', { action: 'update_check', admin_session: '' })).error).toBe('bad_session');
        expect((await ask('admin', { action: 'network_list', admin_session: 'x' })).error).toBe('not_allowed');
    });

    it('versions needs no session and says system: null when the container is down', async () => {
        await control({ op: 'admin', password: 'correct horse battery' });
        const { ask } = await adminClient();

        const up = await ask('admin', { action: 'versions' });
        expect(up.success).toBe('true');
        expect(up.result.server).toBe('4.8.0');
        expect(up.result.system).toMatchObject({ calaos_os: '4.8.0', container: '1.9.1' });
        expect(up.result.system.packages[0]).toEqual({ name: 'calaos-server', version: '4.8.0' });

        await control({ op: 'admin', containerDown: true });
        const down = await ask('admin', { action: 'versions' });
        expect(down.result).toEqual({ server: '4.8.0', system: null, error: 'daemon_unreachable' });

        await control({ op: 'admin', containerDown: 'daemon_too_old' });
        const old = await ask('admin', { action: 'versions' });
        expect(old.result).toEqual({ server: '4.8.0', system: null, error: 'daemon_too_old' });
    });

    it('update_status is the household view without a session, the full one with it', async () => {
        await control({ op: 'admin', password: 'correct horse battery', upgradeMs: 5_000, updates: ['calaos-server'] });
        const { client, ask } = await adminClient();
        const session = await unlock(ask);
        await ask('admin', { action: 'update_upgrade_all', admin_session: session });

        const full = await ask('admin', { action: 'update_status', admin_session: session });
        expect(full.result.progress).toMatchObject({
            current_pkg: 'calaos-server',
            packages: [{ name: 'calaos-server', state: expect.any(String), percent: expect.any(Number) }],
        });

        for (const admin_session of [undefined, '', 'not-hex']) {
            const household = await ask('admin', { action: 'update_status', admin_session });
            expect(household.result.progress).not.toHaveProperty('current_pkg');
            expect(household.result.progress).not.toHaveProperty('message');
            expect(household.result.progress.packages).toEqual([{ state: expect.any(String), percent: expect.any(Number) }]);
            expect(household.result.job).toMatchObject({ kind: 'upgrade_all', status: 'running' });
        }
        // Events never carry the package names.
        const progress = client.frames.filter(isAdminEvent('upgrade_progress'));
        expect(progress.length).toBeGreaterThan(0);
        for (const f of progress) expect(f.data.data).not.toHaveProperty('current_pkg');

        // A well-formed session the daemon does not know is refused.
        await control({ op: 'admin', clearSessions: true });
        expect((await ask('admin', { action: 'update_status', admin_session: session })).error).toBe('bad_session');
    });

    it('the household job loses its package and gets a generic error', async () => {
        await control({ op: 'admin', upgradeMs: 200, failAtPercent: 50 });
        const { ask } = await adminClient();
        const session = await unlock(ask);
        await ask('admin', { action: 'update_upgrade', admin_session: session, params: { package: 'calaos-server' } });
        await sleep(400);
        const household = await ask('admin', { action: 'update_status' });
        expect(household.result.job).toMatchObject({ kind: 'upgrade', status: 'error', error: 'upgrade failed' });
        expect(household.result.job).not.toHaveProperty('package');
        const full = await ask('admin', { action: 'update_status', admin_session: session });
        expect(full.result.job).toMatchObject({ package: 'calaos-server', error: 'apt-get returned 100' });
    });

    it('runs an upgrade: progress events, a drop on the way, done with reboot_required', async () => {
        await control({ op: 'admin', upgradeMs: 300, dropAtPercent: 40, rebootRequired: true });
        const { client, ask } = await adminClient();
        const session = await unlock(ask);

        const check = await ask('admin', { action: 'update_check', admin_session: session });
        expect(Object.keys(check.result)).toEqual(['calaos-server', 'calaos-container']);
        expect(check.result['calaos-server']).toEqual({
            name: 'calaos-server',
            version: '4.6.0',
            current_version: '4.5.0',
        });

        const started = await ask('admin', { action: 'update_upgrade_all', admin_session: session });
        expect(started.result).toMatchObject({ kind: 'upgrade_all', status: 'running', reboot_required: false });
        expect(started.result.id).toMatch(/^[0-9a-f]{16}$/);

        // A second run, a check and a reboot are refused while it runs.
        const busy = await ask('admin', { action: 'update_upgrade_all', admin_session: session });
        expect(busy).toMatchObject({ error: 'upgrade_in_progress', job_id: started.result.id });
        expect((await ask('admin', { action: 'system_reboot', admin_session: session })).error).toBe(
            'upgrade_in_progress',
        );

        // The socket is cut at 40 % with no close frame, and the run goes on.
        expect(await client.closed).toBe(1006);
        await sleep(400);
        const { ask: askAgain } = await adminClient();
        const final = await askAgain('admin', { action: 'update_status' });
        // Idle once the run is over: the job alone says how it ended.
        expect(final.result.progress).toMatchObject({ status: 'idle', total_percent: 0 });
        expect(final.result.job).toMatchObject({
            id: started.result.id,
            status: 'done',
            reboot_required: true,
            finished_at: expect.any(String),
        });
        // Installed: nothing left to update, and the same session still works.
        expect((await askAgain('admin', { action: 'update_available', admin_session: session })).result).toEqual({});
        expect((await control({ op: 'admin_status' })).body.job.status).toBe('done');
    });

    it('publishes upgrade_progress events to the clients that stay connected', async () => {
        await control({ op: 'admin', upgradeMs: 200, updates: ['calaos-server'] });
        const { client, ask } = await adminClient();
        const session = await unlock(ask);
        await ask('admin', { action: 'update_upgrade_all', admin_session: session });

        const done = await client.waitFor(
            (f) => f.msg === 'admin_event' && f.data?.type === 'upgrade_progress' && f.data?.data?.status === 'done',
        );
        expect(done.data.data.total_percent).toBe(100);
        const percents = client.frames
            .filter(isAdminEvent('upgrade_progress'))
            .map((f) => f.data.data.total_percent);
        expect(percents[0]).toBe(0);
        expect(percents).toEqual([...percents].sort((a, b) => a - b));
    });

    it('publishes done while the job still runs, then idle, then ends the job', async () => {
        await control({ op: 'admin', upgradeMs: 200, updates: ['calaos-server'] });
        const { client, ask } = await adminClient();
        const session = await unlock(ask);
        await ask('admin', { action: 'update_upgrade_all', admin_session: session });

        await client.waitFor(
            (f) => f.msg === 'admin_event' && f.data?.type === 'upgrade_progress' && f.data?.data?.status === 'done',
        );
        expect((await ask('admin', { action: 'update_status' })).result.job.status).toBe('running');
        await client.waitFor(
            (f) => f.msg === 'admin_event' && f.data?.type === 'upgrade_progress' && f.data?.data?.status === 'idle',
        );
        const statuses = client.frames.filter(isAdminEvent('upgrade_progress')).map((f) => f.data.data.status);
        expect(statuses.slice(-2)).toEqual(['done', 'idle']);
        expect((await ask('admin', { action: 'update_status' })).result.job.status).toBe('done');
    });

    it('fails the run at failAtPercent with the error in the job', async () => {
        await control({ op: 'admin', upgradeMs: 200, failAtPercent: 50 });
        const { ask } = await adminClient();
        const session = await unlock(ask);
        await ask('admin', { action: 'update_upgrade_all', admin_session: session });
        await sleep(400);
        const status = await ask('admin', { action: 'update_status' });
        expect(status.result.progress.status).toBe('idle');
        expect(status.result.job).toMatchObject({ status: 'error', error: expect.any(String) });
        // The packages are still pending.
        expect(Object.keys((await ask('admin', { action: 'update_available', admin_session: session })).result)).toHaveLength(2);
    });

    it('update_upgrade validates the package name and its pending update', async () => {
        const { ask } = await adminClient();
        const session = await unlock(ask);
        expect((await ask('admin', { action: 'update_upgrade', admin_session: session, params: { package: '../etc' } })).error).toBe('invalid_request');
        expect((await ask('admin', { action: 'update_upgrade', admin_session: session, params: { package: 'nope' } })).error).toBe('package_not_found');
        const started = await ask('admin', { action: 'update_upgrade', admin_session: session, params: { package: 'calaos-server' } });
        expect(started.result).toMatchObject({ kind: 'upgrade', package: 'calaos-server', status: 'running' });
    });

    it('reboot, restart and mcp_regenerate are counted', async () => {
        const { ask } = await adminClient();
        const session = await unlock(ask);
        expect(await ask('admin', { action: 'system_reboot', admin_session: session })).toEqual({ success: 'true', result: null });
        expect(await ask('admin', { action: 'system_restart', admin_session: session })).toEqual({ success: 'true', result: null });
        expect(await ask('admin', { action: 'mcp_regenerate', admin_session: session })).toEqual({ success: 'true', result: {} });
        const info = await ask('admin', { action: 'system_info', admin_session: session });
        expect(info.result).toMatchObject({ hostname: 'calaos-mock' });
        expect((await control({ op: 'admin_status' })).body).toMatchObject({ reboots: 1, restarts: 1, mcpRegenerations: 1 });
    });

    it.each([
        ['unavailable', 'admin_unavailable'],
        ['daemon_too_old', 'daemon_too_old'],
        ['https_required', 'https_required'],
        ['daemon_unreachable', 'daemon_unreachable'],
    ])('scenario %s answers every admin message with %s', async (scenario, code) => {
        await control({ op: 'admin', scenario, password: 'correct horse battery' });
        const { ask } = await adminClient();
        expect((await ask('admin', { action: 'update_status' })).error).toBe(code);
        expect((await ask('admin_unlock', { admin_pass: 'correct horse battery' })).error).toBe(code);
        expect((await ask('admin_set', { new_pass: 'a long admin password' })).error).toBe(code);
    });

    it('scenario old_server never answers an admin message', async () => {
        await control({ op: 'admin', scenario: 'old_server', password: 'correct horse battery' });
        const { client } = await login();
        client.send({ msg: 'admin_unlock', msg_id: '1', data: { admin_pass: 'correct horse battery' } });
        client.send({ msg: 'admin', msg_id: '2', data: { action: 'update_status' } });
        await sleep(200);
        expect(client.frames.filter((f) => f.msg !== 'login')).toEqual([]);
    });

    it('rejects an unknown admin scenario', async () => {
        const bad = await control({ op: 'admin', scenario: 'teleport' });
        expect(bad.status).toBe(400);
        expect(bad.body.known).toContain('old_server');
    });

    describe('/api/console (console.mjs)', () => {
        const PIXEL = '0c1d2e3f4a5b6c7d';

        /** A verified console code: `{session, code_id}`. */
        async function grant() {
            const { ask } = await adminClient();
            const session = await unlock(ask);
            await control({ op: 'admin', approvers: [PIXEL] });
            const { code_id, code } = await requestCode(ask, session, 'console_open');
            const reply = await ask('admin', { action: 'console_open', admin_session: session, params: { code_id, code } });
            expect(reply).toEqual({ success: 'true', result: { action: 'console_open', expires_in: 30 } });
            return { session, code_id };
        }

        function consoleSocket(protocol = 'calaos-console.v1') {
            const ws = new WebSocket(server.wsUrl.replace(/\/api$/, '/api/console'), protocol);
            const text = [];
            const output = [];
            ws.on('message', (data, isBinary) => (isBinary ? output : text).push(data.toString()));
            openClients.push({ terminate: () => ws.terminate() });
            return {
                ws,
                text,
                output,
                opened: new Promise((resolve, reject) => {
                    ws.once('open', resolve);
                    ws.once('error', reject);
                }),
                closed: new Promise((resolve) => ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }))),
            };
        }

        const openFrame = (g, extra = {}) =>
            JSON.stringify({ type: 'open', cn_user: 'demo', cn_pass: 'demo', admin_session: g.session, code_id: g.code_id, columns: 80, rows: 24, ...extra });

        it('opens with a grant, echoes input, and the grant serves once', async () => {
            const g = await grant();
            const c = consoleSocket();
            await c.opened;
            c.ws.send(openFrame(g));
            await expect.poll(() => c.text.length).toBe(1);
            expect(JSON.parse(c.text[0])).toMatchObject({ type: 'ready', expires_in: 3600, idle_timeout: 900 });
            c.ws.send(JSON.stringify({ type: 'input', data: 'ls\r' }));
            c.ws.send(JSON.stringify({ type: 'resize', columns: 100, rows: 30 }));
            await expect.poll(() => c.output.join('')).toContain('ls\r\n');
            const status = (await control({ op: 'console' })).body;
            expect(status.open).toBe(1);
            expect(status.connections[0].url).toBe('/api/console');
            expect(status.received).toEqual([
                { type: 'input', data: 'ls\r' },
                { type: 'resize', columns: 100, rows: 30 },
            ]);

            const again = consoleSocket();
            await again.opened;
            again.ws.send(openFrame(g));
            expect(await again.closed).toEqual({ code: 1008, reason: 'console refused' });
            expect(JSON.parse(again.text[0])).toMatchObject({ type: 'error', error: 'code_expired' });

            await control({ op: 'console', close: 1001 });
            expect((await c.closed).code).toBe(1001);
        });

        it('refuses wrong household credentials and a missing subprotocol', async () => {
            const g = await grant();
            const c = consoleSocket();
            await c.opened;
            c.ws.send(openFrame(g, { cn_pass: 'nope' }));
            expect((await c.closed).code).toBe(1008);
            expect(JSON.parse(c.text[0]).error).toBe('login_failed');

            const bare = new WebSocket(server.wsUrl.replace(/\/api$/, '/api/console'));
            openClients.push({ terminate: () => bare.terminate() });
            await expect(new Promise((resolve, reject) => {
                bare.once('open', resolve);
                bare.once('error', reject);
            })).rejects.toThrow();
        });
    });
});

describe('climate time programs', () => {
    const LEVEL = 'thermo_bureau_heat_level1';
    const range = (over = {}) => ({
        day: '2',
        start_hour: '6',
        start_min: '0',
        start_sec: '0',
        start_type: '0',
        start_offset: '0',
        end_hour: '7',
        end_min: '30',
        end_sec: '0',
        end_type: '0',
        end_offset: '0',
        ...over,
    });
    const reply = (msg, msgId) => (f) => f.msg === msg && f.msg_id === msgId;

    it('the thermostat names its level IOs by role', () => {
        const thermo = FIXTURE.home.flatMap((room) => room.items).find((io) => io.id === 'thermo_bureau');
        expect(thermo.device.ios.heat_level1).toBe(LEVEL);
        expect(thermo.device.ios.cool_level6_setpoint).toBe('thermo_bureau_cool_level6_setpoint');
        expect(thermo.device.capabilities.program).toEqual({ heat_levels: 6, cool_levels: 6, max_levels: 10 });
    });

    it('set_timerange replaces the ranges, get_timerange reads them back, the event carries the id', async () => {
        const { client } = await login();
        client.send({ msg: 'set_timerange', msg_id: 'a', data: { id: LEVEL, months: '111111111111', ranges: [range({ day: 3 })] } });
        // The event goes out before the reply, and waitFor drops what it skips.
        const event = await client.waitFor((f) => f.msg === 'event' && f.data?.type_str === 'timerange_changed');
        expect(event.data.data).toEqual({ id: LEVEL });
        expect((await client.waitFor(reply('set_timerange', 'a'))).data).toEqual({ success: 'true' });
        client.send({ msg: 'get_timerange', msg_id: 'b', data: { id: LEVEL } });
        const read = await client.waitFor(reply('get_timerange', 'b'));
        expect(read.data).toEqual({ months: '111111111111', ranges: [range({ day: '3' })] });
    });

    it.each([
        ['unknown id', { id: 'nope', ranges: [] }, 'wrong input'],
        ['an IO that is not a time range', { id: 'thermo_bureau_heat_default', ranges: [] }, 'wrong input'],
        ['short months', { id: LEVEL, months: '1111', ranges: [] }, 'invalid months'],
        ['day 8', { id: LEVEL, ranges: [range({ day: '8' })] }, 'invalid day'],
        ['hour 24', { id: LEVEL, ranges: [range({ end_hour: '24' })] }, 'invalid range'],
        ['missing field', { id: LEVEL, ranges: [range({ end_sec: undefined })] }, 'invalid range'],
        ['ranges not an array', { id: LEVEL, ranges: {} }, 'invalid ranges'],
    ])('refuses %s and changes nothing', async (_label, data, error) => {
        const { client } = await login();
        client.send({ msg: 'get_timerange', msg_id: 'before', data: { id: LEVEL } });
        const before = await client.waitFor(reply('get_timerange', 'before'));
        client.send({ msg: 'set_timerange', msg_id: 's', data });
        expect((await client.waitFor(reply('set_timerange', 's'))).data).toEqual({ error });
        client.send({ msg: 'get_timerange', msg_id: 'after', data: { id: LEVEL } });
        expect((await client.waitFor(reply('get_timerange', 'after'))).data).toEqual(before.data);
    });

    it('timerange_fail makes the armed write answer config_not_written, then recovers', async () => {
        const { client } = await login();
        await control({ op: 'timerange_fail', after: 1 });
        for (const id of ['1', '2', '3']) {
            client.send({ msg: 'set_timerange', msg_id: id, data: { id: LEVEL, ranges: [] } });
        }
        const answers = [];
        for (const id of ['1', '2', '3']) answers.push((await client.waitFor(reply('set_timerange', id))).data);
        expect(answers).toEqual([{ success: 'true' }, { error: 'config_not_written' }, { success: 'true' }]);
    });

    it('publishes state.program in get_home and republishes the device when the program changes', async () => {
        const { client } = await login();
        client.send({ msg: 'get_home' });
        const home = (await client.waitFor(isGetHome)).data.home;
        const device = home.flatMap((r) => r.items).find((io) => io.id === 'thermo_bureau').device;
        expect(device.state.program).toMatchObject({ enabled: true, mode_set: null });

        const id = 'thermo_bureau_program_enabled';
        client.send({ msg: 'set_state', msg_id: 'p', data: { id, value: 'false' } });
        const frame = await client.waitFor((f) => ioChangedFor('thermo_bureau')(f) && f.data.data.device);
        expect(frame.data.data.device.state.program.enabled).toBe(false);
    });

    it('program_clock withholds state.program', async () => {
        await control({ op: 'program_clock', hidden: true });
        const { client } = await login();
        client.send({ msg: 'get_home' });
        const home = (await client.waitFor(isGetHome)).data.home;
        const device = home.flatMap((r) => r.items).find((io) => io.id === 'thermo_bureau').device;
        expect(device.state.program).toBeUndefined();
    });

    it('program_clock answers 400 on an invalid date', async () => {
        const res = await control({ op: 'program_clock', clock: 'not a date' });
        expect(res.status).toBe(400);
    });

    it('program_reject makes set_state on a program IO fail, until it is lifted', async () => {
        await control({ op: 'program_reject' });
        const { client } = await login();
        client.send({ msg: 'set_state', msg_id: 'r1', data: { id: 'thermo_bureau_program_enabled', value: 'false' } });
        const frame = await client.waitFor((f) => f.msg === 'set_state');
        expect(frame.data.success).toBe('false');
    });

    it('program_reject lifted with on:false lets set_state through again', async () => {
        await control({ op: 'program_reject' });
        await control({ op: 'program_reject', on: false });
        const { client } = await login();
        client.send({ msg: 'set_state', msg_id: 'r2', data: { id: 'thermo_bureau_program_enabled', value: 'false' } });
        const frame = await client.waitFor(reply('set_state', 'r2'));
        expect(frame.data.success).toBe('true');
    });

    it('program_scope makes set_timerange answer scope denied and store nothing, until it is lifted', async () => {
        await control({ op: 'program_scope' });
        const { client } = await login();
        client.send({ msg: 'get_timerange', msg_id: 'b', data: { id: LEVEL } });
        const before = await client.waitFor(reply('get_timerange', 'b'));
        client.send({ msg: 'set_timerange', msg_id: 'd', data: { id: LEVEL, ranges: [range({ day: 3 })] } });
        expect((await client.waitFor(reply('set_timerange', 'd'))).data).toEqual({ error: 'scope denied' });
        client.send({ msg: 'get_timerange', msg_id: 'a', data: { id: LEVEL } });
        expect((await client.waitFor(reply('get_timerange', 'a'))).data).toEqual(before.data);

        await control({ op: 'program_scope', on: false });
        client.send({ msg: 'set_timerange', msg_id: 'e', data: { id: LEVEL, ranges: [range({ day: 3 })] } });
        expect((await client.waitFor(reply('set_timerange', 'e'))).data).toEqual({ success: 'true' });
    });

    it('program_reject does not change the stored value', async () => {
        await control({ op: 'program_reject' });
        const { client } = await login();
        client.send({ msg: 'get_state', msg_id: 'g1', data: { items: ['thermo_bureau_program_enabled'] } });
        const before = (await client.waitFor(reply('get_state', 'g1'))).data;
        client.send({ msg: 'set_state', msg_id: 'r3', data: { id: 'thermo_bureau_program_enabled', value: 'false' } });
        await client.waitFor(reply('set_state', 'r3'));
        client.send({ msg: 'get_state', msg_id: 'g2', data: { items: ['thermo_bureau_program_enabled'] } });
        expect((await client.waitFor(reply('get_state', 'g2'))).data).toEqual(before);
    });

    it('program_clock with a null clock and hidden:false gives state.program back', async () => {
        await control({ op: 'program_clock', hidden: true });
        await control({ op: 'program_clock', clock: null, hidden: false });
        const { client } = await login();
        client.send({ msg: 'get_home' });
        const home = (await client.waitFor(isGetHome)).data.home;
        const device = home.flatMap((r) => r.items).find((io) => io.id === 'thermo_bureau').device;
        expect(device.state.program).toMatchObject({ enabled: true });
    });

    it('get_state and set_state reach the hidden setpoint IOs', async () => {
        const { client } = await login();
        const id = 'thermo_bureau_heat_level2_setpoint';
        client.send({ msg: 'set_state', msg_id: 'w', data: { id, value: '21.5' } });
        await client.waitFor(ioChangedFor(id));
        expect((await client.waitFor(reply('set_state', 'w'))).data).toEqual({ success: 'true' });
        client.send({ msg: 'get_state', msg_id: 'r', data: { items: [id, 'thermo_bureau_cool_default_off'] } });
        expect((await client.waitFor(reply('get_state', 'r'))).data).toEqual({ [id]: '21.5', thermo_bureau_cool_default_off: 'false' });
    });
});
