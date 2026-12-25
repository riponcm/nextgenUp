// Run with: node --test tests/mastering.test.js
const test = require('node:test');
const assert = require('node:assert');
const E = require('../static/js/mastering-engine.js');

const FS = 44100;
const rng = (seed) => () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 31 - 1; };

// Noise shaped like real music: about -5 dB/octave, with a slow beat
function song(seconds = 12, fs = FS, seed = 5) {
    const n = Math.floor(seconds * fs);
    return { sampleRate: fs, channels: [seed, seed + 1].map((s) => {
        const r = rng(s), o = new Float32Array(n); let a = 0, b = 0;
        const k1 = Math.exp(-2 * Math.PI * 90 / fs), k2 = Math.exp(-2 * Math.PI * 3000 / fs);
        for (let i = 0; i < n; i++) {
            const w = r(); a = k1 * a + (1 - k1) * w; b = k2 * b + (1 - k2) * w;
            o[i] = (a * 3 + b * 0.10 + w * 0.012) * (0.5 + 0.5 * Math.exp(-((i / fs) % 0.5) * 6));
        }
        return o;
    }) };
}
const tone = (f, amp, seconds, fs = FS) => Float32Array.from({ length: Math.floor(seconds * fs) }, (_, i) => amp * Math.sin(2 * Math.PI * f * i / fs));
const clone = (a) => ({ sampleRate: a.sampleRate, channels: a.channels.map((c) => c.slice()) });
const power = (x, f, from, to, fs = FS) => {
    let a = 0, b = 0;
    for (let i = from; i < to; i++) { a += x[i] * Math.cos(2 * Math.PI * f * i / fs); b += x[i] * Math.sin(2 * Math.PI * f * i / fs); }
    return 20 * Math.log10(2 * Math.hypot(a, b) / (to - from) + 1e-12);
};

test('loudness meter matches the standard: 997 Hz stereo sine at -23 dBFS is -23 LUFS', () => {
    for (const fs of [44100, 48000]) {
        const s = tone(997, 10 ** (-23 / 20), 6, fs);
        assert.ok(Math.abs(E.loudness({ sampleRate: fs, channels: [s, s] }).lufs + 23) < 0.1);
    }
});

test('true peak sees peaks between samples', () => {
    const s = Float32Array.from({ length: 4410 }, (_, i) => Math.sin(Math.PI / 2 * i + Math.PI / 4));
    assert.ok(Math.abs(E.truePeakDb([s])) < 0.2, 'a sine sampled at 0.707 really peaks at 1.0');
});

test('every style hits its loudness (or stops early on purpose) and stays under -1 dBTP', () => {
    for (const style of ['natural', 'balanced', 'loud']) {
        const r = E.master(song(), { style });
        const missed = r.settings.lufs - r.after.lufs;
        assert.ok(Math.abs(missed) < 0.4 || (missed > 0 && r.notes.some((n) => n.startsWith('Stopped at'))), `${style}: ${r.after.lufs}`);
        assert.ok(r.after.truePeak <= -0.95, `${style} true peak ${r.after.truePeak}`);
        assert.ok(r.stats.limiterWorkDb < 4.6);
    }
});

test('mastering never adds harshness by itself', () => {
    for (const seed of [5, 50, 500]) for (const style of ['natural', 'balanced', 'loud']) {
        const r = E.master(song(8, FS, seed), { style });
        // Loud asks for a touch of brightness itself (Tone 10 = +0.3 dB)
        assert.ok(r.stats.harshChangeDb < 1.6, `${style}: +${r.stats.harshChangeDb.toFixed(2)} dB`);
    }
});

test('a dark recording stays dark', () => {
    const a = song();
    const r = E.master({ sampleRate: FS, channels: a.channels.map((c) => { let y = 0, z = 0; return c.map((v) => { y += 0.05 * (v - y); z += 0.05 * (y - z); return z; }); }) }, {});
    assert.ok(!r.moves.some((m) => m.zone === 'air' && m.db > 1));
    assert.ok(r.stats.harshChangeDb < 1.2, `+${r.stats.harshChangeDb.toFixed(2)} dB`);
});

test('Smooth turns a harsh burst down and leaves the rest alone', () => {
    const a = song(8), anchor = E.analyse(a).anchor, h = clone(a);
    const ring = tone(5200, 0.12, 1);
    for (const c of h.channels) for (let i = 0; i < ring.length; i++) c[i + 4 * FS] += ring[i];
    const out = E.internals.smooth(h.channels, FS, 60, anchor).channels;
    const cut = power(h.channels[0], 5200, 4.2 * FS, 4.9 * FS) - power(out[0], 5200, 4.2 * FS, 4.9 * FS);
    assert.ok(cut > 4, `burst cut by ${cut.toFixed(1)} dB`);
    const low = power(h.channels[0], 100, FS, 7 * FS) - power(out[0], 100, FS, 7 * FS);
    assert.ok(Math.abs(low) < 0.2);
});

test('Smooth is exact when there is nothing harsh', () => {
    const a = song(4), out = E.internals.smooth(a.channels, FS, 40, 200).channels;
    let worst = 0;
    for (let i = 0; i < out[0].length; i++) worst = Math.max(worst, Math.abs(out[0][i] - a.channels[0][i]), Math.abs(out[1][i] - a.channels[1][i]));
    assert.ok(worst < 1e-5, `error ${worst}`);
});

test('the limiter adds no new frequencies the way a clipper does', () => {
    const s = tone(9000, 0.9, 4), r = E.master({ sampleRate: FS, channels: [s, s.slice()] }, { smooth: 0, punch: 0, lufs: -8 });
    const o = r.audio.channels[0], folded = power(o, FS - 27000, FS, 3 * FS) - power(o, 9000, FS, 3 * FS);
    assert.ok(folded < -90, `folded harmonic at ${folded.toFixed(0)} dB`);
});

test('the Tone knob does what it says', () => {
    const h = [-60, 0, 60].map((t) => E.master(song(), { tone: t }).stats.harshChangeDb);
    assert.ok(h[0] < h[1] - 0.7 && h[1] < h[2] - 0.7, h.map((v) => v.toFixed(1)).join(' < '));
});

test('odd files: mono, silent, very short, broken samples, 32/48/96 kHz, empty', () => {
    const a = song(3);
    assert.equal(E.master({ sampleRate: FS, channels: [a.channels[0]] }, {}).audio.channels.length, 1);
    assert.match(E.master({ sampleRate: FS, channels: [new Float32Array(FS)] }, {}).notes[0], /silent/);
    E.master({ sampleRate: FS, channels: [a.channels[0].slice(0, 3000)] }, {});
    const bad = clone(a); bad.channels[0][100] = NaN; bad.channels[1][200] = Infinity;
    for (const fs of [32000, 48000, 96000]) assert.ok(E.master(song(3, fs), {}).after.truePeak <= -0.95);
    for (const r of [E.master(bad, {})]) for (const c of r.audio.channels) assert.ok(c.every(Number.isFinite));
    assert.throws(() => E.master({ sampleRate: FS, channels: [] }, {}), /no sound/);
});

test('the input is never modified', () => {
    const a = song(3), b = clone(a);
    E.master(a, { style: 'loud' });
    assert.deepEqual(a.channels[0], b.channels[0]);
});

// What the knobs play must be what gets saved
function playLive(audio, params, block = 128) {
    const n = audio.channels[0].length, live = E.makeLive(audio.sampleRate, audio.channels.length), total = n + live.latency;
    live.set(params); live.listen(0, 1, 1);
    const pad = audio.channels.map((c) => { const o = new Float32Array(total); o.set(c); return o; });
    const heard = pad.map(() => new Float32Array(total)), mastered = pad.map(() => new Float32Array(total));
    for (let at = 0; at < total; at += block) {
        const m = Math.min(block, total - at), cut = (a) => a.map((c) => c.subarray(at, at + m));
        live.process(cut(pad), cut(heard), cut(mastered), m);
    }
    return { live, heard: heard.map((c) => c.subarray(live.latency)), mastered: mastered.map((c) => c.subarray(live.latency)) };
}
const errorDb = (a, b, from = 0) => {
    let e = 0, p = 0;
    for (let i = from; i < a.length; i++) { e += (a[i] - b[i]) ** 2; p += b[i] ** 2; }
    return 10 * Math.log10(e / p);
};

test('live sound and the saved file are the same sound', () => {
    const a = song(8);
    for (const settings of [{ style: 'balanced' }, { style: 'loud', tone: 40, bass: 2, treble: -2, width: 1.2 }]) {
        const r = E.master(a, settings), l = playLive(a, E.liveParams(settings, r.plan));
        const err = Math.max(errorDb(l.mastered[0], r.audio.channels[0], FS), errorDb(l.mastered[1], r.audio.channels[1], FS));
        assert.ok(err < -35, `${settings.style}: differs by ${err.toFixed(0)} dB`);
        assert.ok(E.truePeakDb(l.mastered) < -0.9);
    }
});

test('the quick plan from an excerpt lands close to the full song', () => {
    const a = song(40), before = E.analyse(a), piece = E.excerpt(a);
    assert.ok(piece.channels[0].length < 19 * FS);
    for (const style of ['balanced', 'loud']) {
        const quick = E.preview(piece, { style }, before), full = E.master(a, { style }, null, before);
        assert.ok(Math.abs(quick.plan.gainDb - full.plan.gainDb) < 0.7, `${style}: ${quick.plan.gainDb} vs ${full.plan.gainDb}`);
    }
});

test('Original plays the untouched song, and "removed" is what Smooth took', () => {
    const a = song(4), r = E.master(a, {}), live = E.makeLive(FS, 2), n = a.channels[0].length;
    live.set(E.liveParams({}, r.plan)); live.listen(1, 1, 1);
    const h = [new Float32Array(n), new Float32Array(n)], m = [new Float32Array(n), new Float32Array(n)];
    live.process(a.channels, h, m, n);
    assert.ok(errorDb(h[0].subarray(live.latency + FS), a.channels[0].subarray(FS, n - live.latency)) < -90);
    const none = E.makeLive(FS, 2);
    none.set(E.liveParams({ smooth: 0 }, r.plan)); none.listen(2, 1, 1);
    none.process(a.channels, h, m, n);
    let worst = 0;
    for (let i = FS; i < n; i++) worst = Math.max(worst, Math.abs(h[0][i]));
    assert.ok(worst < 1e-4, `Smooth at 0 still removed ${worst}`);
});

test('turning knobs while playing makes no clicks or bad numbers', () => {
    const s = tone(200, 0.2, 4), a = { sampleRate: FS, channels: [s, s.slice()] }, plan = E.master(a, {}).plan;
    const live = E.makeLive(FS, 2), n = s.length, m = [new Float32Array(n), new Float32Array(n)], h = [new Float32Array(n), new Float32Array(n)];
    live.listen(0, 1, 1);
    for (let at = 0, k = 0; at + 128 <= n; at += 128, k++) {
        if (k % 10 === 0) live.set(E.liveParams({ tone: 100 * Math.sin(k / 30), smooth: k % 100, punch: (k * 3) % 100, lufs: -14 + 3 * Math.sin(k / 50), bass: 4 * Math.sin(k / 40) }, plan));
        const cut = (x) => x.map((c) => c.subarray(at, at + 128));
        live.process(cut(a.channels), cut(h), cut(m), 128);
    }
    let jump = 0, top = 0;
    for (let i = FS; i < n - 200; i++) { jump = Math.max(jump, Math.abs(m[0][i + 1] - 2 * m[0][i] + m[0][i - 1])); top = Math.max(top, Math.abs(m[0][i])); }
    assert.ok(m[0].every(Number.isFinite) && top < 0.9);
    // a clean 200 Hz sine bends by (2*pi*200/44100)^2 = 0.0008 per sample
    assert.ok(jump < 0.006, `jump ${jump}`);
    assert.ok(live.meters().smooth.length === live.bandsHz.length);
});
