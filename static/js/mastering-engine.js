/* NextGenUp mastering engine, version 2.
 *
 * Do less, but do it right. Six steps, in this order:
 *   1 Clean     remove rumble below hearing
 *   2 Tone      small wide EQ moves, only when outside a healthy range
 *   3 Smooth    turn harsh frequencies down only at the moments they stick out
 *   4 Punch     one gentle full-range compressor
 *   5 Loudness  gain into a look-ahead true-peak limiter (no clipper)
 *   6 Ear check at equal loudness, undo any harshness the steps above added
 *
 * No DOM. The same code makes the saved file (in a Web Worker), the live
 * sound while knobs turn (in an AudioWorklet), and runs in Node for tests.
 * audio = { sampleRate, channels: [Float32Array, ...] }, mono or stereo.
 */
(function (root) {
    'use strict';

    const db = (gain) => 20 * Math.log10(gain + 1e-20);
    const dbPow = (power) => 10 * Math.log10(power + 1e-30);
    const lin = (decibels) => Math.pow(10, decibels / 20);
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const copy = (chs) => chs.map((c) => Float32Array.from(c));

    const STYLES = {
        natural: { tone: 0, smooth: 30, punch: 20, lufs: -16 },
        balanced: { tone: 0, smooth: 40, punch: 50, lufs: -14 },
        loud: { tone: 5, smooth: 55, punch: 60, lufs: -10 },
    };
    const CEILING_DB = -1;        // true peak, what streaming services ask for
    const MAX_LIMITER_DB = 4;     // more limiting than this audibly flattens a song
    const EAR_CHECK_DB = 1;       // most the harsh zone may rise, unless asked for
    const HARSH = [2500, 10000];

    /* Average spectrum of number-one singles 1950-2010: [Hz, dB].
     * Read off Fig. 1 of Pestana, Ma, Reiss, Barbosa, Black, "Spectral
     * Characteristics of Popular Commercial Recordings 1950-2010" (AES 135,
     * 2013): about -5 dB/octave from 100 Hz to 4 kHz, steeper above. Values
     * are approximate; the healthy ranges below are wide on purpose. */
    const REFERENCE = [[40, -5], [63, 5.5], [100, 6], [160, 3], [250, 0], [500, -5],
        [1000, -10], [2000, -15.5], [4000, -21], [8000, -29], [12000, -36], [16000, -46]];

    /* Tone zones. lo/hi: how far a zone may sit from the reference before it
     * is touched. Genres differ by roughly 4.5 to 8 dB/octave in that paper,
     * so dark material gets more room than bright. */
    const ZONES = [
        { name: 'bass', from: 50, to: 120, lo: -7, hi: 6, max: 2, shape: 'low', f: 120 },
        { name: 'low mids', from: 160, to: 400, lo: -5, hi: 5, max: 2, shape: 'bell', f: 260 },
        { name: 'presence', from: 2500, to: 6000, lo: -8, hi: 5, max: 1.5, shape: 'bell', f: 3900 },
        { name: 'air', from: 7000, to: 14000, lo: -9, hi: 5, max: 1, shape: 'high', f: 8000 },
    ];

    const refAt = (f) => {
        if (f <= REFERENCE[0][0]) return REFERENCE[0][1];
        for (let i = 1; i < REFERENCE.length; i++) {
            const [f1, d1] = REFERENCE[i], [f0, d0] = REFERENCE[i - 1];
            if (f <= f1) return d0 + (d1 - d0) * Math.log(f / f0) / Math.log(f1 / f0);
        }
        return REFERENCE[REFERENCE.length - 1][1];
    };

    // ------------------------------------------------------------- filters

    function biquad(type, fs, f, gainDb, q) {
        const A = Math.pow(10, (gainDb || 0) / 40), w = 2 * Math.PI * f / fs;
        const c = Math.cos(w), al = Math.sin(w) / (2 * (q || Math.SQRT1_2)), s = 2 * Math.sqrt(A) * al;
        let b0, b1, b2, a0, a1, a2;
        if (type === 'highpass') {
            b0 = b2 = (1 + c) / 2; b1 = -(1 + c); a0 = 1 + al; a1 = -2 * c; a2 = 1 - al;
        } else if (type === 'bell') {
            b0 = 1 + al * A; b1 = a1 = -2 * c; b2 = 1 - al * A; a0 = 1 + al / A; a2 = 1 - al / A;
        } else {
            const k = type === 'low' ? 1 : -1;
            b0 = A * (A + 1 - k * (A - 1) * c + s); b1 = 2 * k * A * (A - 1 - k * (A + 1) * c);
            b2 = A * (A + 1 - k * (A - 1) * c - s); a0 = A + 1 + k * (A - 1) * c + s;
            a1 = -2 * k * (A - 1 + k * (A + 1) * c); a2 = A + 1 + k * (A - 1) * c - s;
        }
        return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
    }

    // `state` carries the filter from one block to the next
    function filter(x, [b0, b1, b2, a1, a2], state) {
        let z1 = state ? state[0] : 0, z2 = state ? state[1] : 0;
        for (let i = 0; i < x.length; i++) {
            const v = x[i], y = b0 * v + z1;
            z1 = b1 * v - a1 * y + z2; z2 = b2 * v - a2 * y;
            x[i] = y;
        }
        if (state) { state[0] = z1; state[1] = z2; }
    }

    function eq(chs, fs, type, f, gainDb, q) {
        if (f >= fs * 0.45 || (type !== 'highpass' && Math.abs(gainDb) < 0.05)) return;
        const k = biquad(type, fs, f, gainDb, q);
        for (const c of chs) filter(c, k);
    }

    // ------------------------------------------------------------ loudness

    // ITU-R BS.1770 K-weighting, designed for any sample rate
    function kWeighting(fs) {
        let K = Math.tan(Math.PI * 1681.974450955533 / fs), Q = 0.7071752369554196;
        const Vh = lin(3.999843853973347), Vb = Math.pow(Vh, 0.4996667741545416);
        let a0 = 1 + K / Q + K * K;
        const shelf = [(Vh + Vb * K / Q + K * K) / a0, 2 * (K * K - Vh) / a0, (Vh - Vb * K / Q + K * K) / a0,
            2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0];
        K = Math.tan(Math.PI * 38.13547087602444 / fs); Q = 0.5003270373238773;
        a0 = 1 + K / Q + K * K;
        return [shelf, [1, -2, 1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0]];
    }

    function loudness({ sampleRate: fs, channels }) {
        const n = channels[0].length, hop = Math.round(fs * 0.1);
        const nh = Math.floor(n / hop), hops = new Float64Array(Math.max(1, nh));
        const ks = kWeighting(fs);
        for (const c of channels) {
            const x = Float32Array.from(c);
            ks.forEach((k) => filter(x, k));
            if (!nh) for (let i = 0; i < n; i++) hops[0] += x[i] * x[i] / n;
            for (let h = 0; h < nh; h++) {
                let s = 0;
                for (let i = h * hop, e = i + hop; i < e; i++) s += x[i] * x[i];
                hops[h] += s / hop;
            }
        }
        const windows = (len) => {
            const out = [], w = Math.min(len, hops.length);
            for (let h = 0; h + w <= hops.length; h++) {
                let s = 0;
                for (let j = 0; j < w; j++) s += hops[h + j];
                out.push(s / w);
            }
            return out;
        };
        const L = (p) => -0.691 + dbPow(p), mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
        const gate = (blocks, rel) => {
            const loud = blocks.filter((p) => L(p) > -70);
            if (!loud.length) return [];
            const t = L(mean(loud)) - rel;
            return loud.filter((p) => L(p) > t);
        };
        const main = gate(windows(4), 10);
        const st = gate(windows(30), 20).map(L).sort((a, b) => a - b);
        const pick = (q) => st[Math.round(q * (st.length - 1))];
        return {
            lufs: main.length ? L(mean(main)) : -Infinity,
            lra: st.length > 1 ? pick(0.95) - pick(0.1) : 0,
        };
    }

    // ----------------------------------------------------------- true peak

    const TAPS = 24;
    const PHASES = [0.25, 0.5, 0.75].map((frac) => {
        const h = new Float64Array(TAPS); let sum = 0;
        for (let i = 0; i < TAPS; i++) {
            const t = i - (TAPS / 2 - 1) - frac, u = (t + TAPS / 2) / TAPS;
            h[i] = (Math.abs(t) < 1e-9 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t))
                * (0.42 - 0.5 * Math.cos(2 * Math.PI * u) + 0.08 * Math.cos(4 * Math.PI * u));
            sum += h[i];
        }
        return h.map((v) => v / sum);
    });

    /* Peak of all channels per sample, 4x oversampled where it can matter
     * (samples within 12 dB of the loudest one). */
    function peakEnvelope(chs) {
        const n = chs[0].length, env = new Float32Array(n);
        let top = 0;
        for (const c of chs) for (let i = 0; i < n; i++) {
            const a = Math.abs(c[i]);
            if (a > env[i]) env[i] = a;
            if (a > top) top = a;
        }
        const floor = top * 0.25, off = TAPS / 2 - 1;
        for (const c of chs) for (let i = 0; i < n; i++) {
            if (Math.abs(c[i]) < floor && Math.abs(c[i + 1] || 0) < floor) continue;
            for (const h of PHASES) {
                let s = 0;
                const a = Math.max(0, off - i), b = Math.min(TAPS, n - i + off);
                for (let j = a; j < b; j++) s += c[i + j - off] * h[j];
                s = Math.abs(s);
                if (s > env[i]) env[i] = s;
                // the peak lies between this sample and the next: guard both
                if (i + 1 < n && s > env[i + 1]) env[i + 1] = s;
            }
        }
        return env;
    }

    const maxOf = (a) => { let m = 0; for (let i = 0; i < a.length; i++) if (a[i] > m) m = a[i]; return m; };
    const truePeakDb = (chs) => db(maxOf(peakEnvelope(chs)));

    // ------------------------------------------------------------ spectrum

    function makeFFT(n) {
        const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2), rev = new Uint32Array(n);
        for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = Math.sin(2 * Math.PI * i / n); }
        const bits = Math.log2(n);
        for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); rev[i] = r; }
        return (re, im) => {
            for (let i = 0; i < n; i++) {
                const j = rev[i];
                if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
            }
            for (let len = 2; len <= n; len <<= 1) {
                const half = len >> 1, step = n / len;
                for (let i = 0; i < n; i += len) for (let k = 0, t = 0; k < half; k++, t += step) {
                    const a = i + k, b = a + half, wr = cos[t], wi = -sin[t];
                    const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
                    re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
                }
            }
        };
    }

    const hann = (n) => Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n));

    /* Long-term spectrum: average magnitude per bin (as in the reference
     * paper) and average power per bin (weighs loud moments, as ears do). */
    function spectrum({ sampleRate: fs, channels }) {
        const N = fs > 50000 ? 8192 : 4096, n = channels[0].length, R = channels[1] || channels[0];
        const fft = makeFFT(N), w = hann(N), re = new Float64Array(N), im = new Float64Array(N);
        const mag = new Float64Array(N / 2), pow = new Float64Array(N / 2);
        const count = clamp(Math.floor(n / N), 1, 600), step = count > 1 ? (n - N) / (count - 1) : 0;
        for (let m = 0; m < count; m++) {
            const at = Math.floor(m * step);
            for (let i = 0; i < N; i++) { re[i] = (channels[0][at + i] || 0) * w[i]; im[i] = (R[at + i] || 0) * w[i]; }
            fft(re, im);
            for (let k = 1; k < N / 2; k++) {
                // power of both channels, recovered from one complex transform
                const p = (re[k] ** 2 + im[k] ** 2 + re[N - k] ** 2 + im[N - k] ** 2) / 4;
                pow[k] += p / count; mag[k] += Math.sqrt(p) / count;
            }
        }
        return { fs, N, mag, pow };
    }

    // Mean level of [from, to] in dB, every 1/6 octave counting the same
    function zoneDb(spec, from, to, against) {
        let sum = 0, count = 0;
        for (let f = from; f < to; f *= Math.pow(2, 1 / 6)) {
            const a = Math.round(f / spec.fs * spec.N), b = Math.max(a + 1, Math.round(f * Math.pow(2, 1 / 6) / spec.fs * spec.N));
            if (b >= spec.N / 2) break;
            let s = 0;
            for (let k = a; k < b; k++) s += against ? spec.mag[k] : spec.pow[k];
            s /= b - a;
            sum += (against ? db(s) - refAt(f * Math.pow(2, 1 / 12)) : dbPow(s)); count++;
        }
        return count ? sum / count : -Infinity;
    }

    // ------------------------------------------------------------- analyse

    function correlation([l, r]) {
        if (!r) return 1;
        let a = 0, b = 0, c = 0;
        for (let i = 0; i < l.length; i++) { a += l[i] * r[i]; b += l[i] * l[i]; c += r[i] * r[i]; }
        return b * c > 0 ? a / Math.sqrt(b * c) : 1;
    }

    function analyse(audio) {
        const spec = spectrum(audio), loud = loudness(audio);
        const anchor = zoneDb(spec, 160, 2000, true);
        let sq = 0, n = 0, peak = 0;
        for (const c of audio.channels) for (let i = 0; i < c.length; i++) {
            sq += c[i] * c[i]; n++; const a = Math.abs(c[i]); if (a > peak) peak = a;
        }
        return {
            ...loud, spec, anchor, truePeak: truePeakDb(audio.channels), crest: db(peak) - dbPow(sq / Math.max(1, n)),
            correlation: correlation(audio.channels), harsh: zoneDb(spec, HARSH[0], HARSH[1]),
            zones: ZONES.map((z) => zoneDb(spec, z.from, z.to, true) - anchor),
        };
    }

    // -------------------------------------------------------------- 2 tone

    function planTone(analysis) {
        const moves = [];
        ZONES.forEach((z, i) => {
            const d = analysis.zones[i];
            let gain = 0;
            if (d > z.hi) gain = -Math.min(2, (d - z.hi) / 2);
            // Far below: the music simply has nothing there (a piano without
            // deep bass, an old tape). Boosting would only raise noise.
            else if (d < z.lo && d > z.lo - 5) gain = Math.min(z.max, (z.lo - d) / 2);
            if (Math.abs(gain) >= 0.3) moves.push({ zone: z.name, shape: z.shape, f: z.f, db: gain, off: d });
        });
        return moves;
    }

    // ------------------------------------------------------------ 3 smooth

    /* Splits the sound into short overlapping slices. In each slice, every
     * 1/6-octave band above 1.5 kHz is compared with (a) its neighbours, to
     * find ringing, and (b) the level healthy music has there, to find sharp
     * bursts. Only the excess is turned down, only while it lasts.
     * Streaming: the output is `latency` samples behind the input. */
    function makeSmoother(fs, count) {
        const N = fs > 50000 ? 4096 : 2048, H = N / 4, fft = makeFFT(N);
        const w = hann(N).map(Math.sqrt), stereo = count > 1;
        const bands = [];
        for (let f = 800; f < Math.min(18000, fs * 0.45); f *= Math.pow(2, 1 / 6)) {
            const a = Math.round(f / fs * N), b = Math.max(a + 1, Math.round(f * Math.pow(2, 1 / 6) / fs * N));
            const mid = f * Math.pow(2, 1 / 12);
            const ear = mid < 1500 ? 0 : mid < 2500 ? (mid - 1500) / 1000 : mid < 10000 ? 1 : 0.7;
            bands.push({ a, b, mid, ear, limit: Infinity });
        }
        const M = bands.length, lev = new Float64Array(M), want = new Float64Array(M), gr = new Float32Array(M);
        const fall = Math.exp(-H / fs / 0.006), rise = Math.exp(-H / fs / 0.07);
        let ringAllowance = 9, cap = 0;

        // For each bin: which two bands to blend
        const lo = new Int16Array(N / 2 + 1), mix = new Float64Array(N / 2 + 1);
        for (let k = 0; k <= N / 2; k++) {
            const pos = Math.log2(Math.max(1, k) * fs / N / (800 * Math.pow(2, 1 / 12))) * 6;
            lo[k] = clamp(Math.floor(pos), 0, M - 2); mix[k] = clamp(pos - lo[k], 0, 1);
        }

        const make = (len) => Array.from({ length: count }, () => new Float32Array(len));
        const hist = make(N), acc = make(N), fresh = make(H), ready = make(H);
        const re = new Float64Array(N), im = new Float64Array(N), share = stereo ? 4 : 2;
        const stats = { sum: 0, n: 0, peak: 0 };
        let pos = 0;

        function frame() {
            for (let c = 0; c < count; c++) { hist[c].copyWithin(0, H); hist[c].set(fresh[c], N - H); }
            for (let i = 0; i < N; i++) { re[i] = hist[0][i] * w[i]; im[i] = stereo ? hist[1][i] * w[i] : 0; }
            fft(re, im);
            for (let b = 0; b < M; b++) {
                let s = 0;
                for (let k = bands[b].a; k < bands[b].b; k++) s += re[k] ** 2 + im[k] ** 2 + re[N - k] ** 2 + im[N - k] ** 2;
                lev[b] = dbPow(s / share / (bands[b].b - bands[b].a));
            }
            for (let b = 0; b < M; b++) {
                want[b] = 0;
                if (!bands[b].ear || !cap) continue;
                let base = 0, c = 0;
                for (let j = Math.max(0, b - 5); j <= Math.min(M - 1, b + 5); j++) if (Math.abs(j - b) > 1) { base += lev[j]; c++; }
                // ringing only counts when it is loud enough to be heard
                const audible = clamp((lev[b] - (bands[b].limit - 18)) / 9, 0, 1);
                const ring = Math.max(0, lev[b] - base / c - ringAllowance) * 0.6 * audible;
                const burst = Math.max(0, lev[b] - bands[b].limit) * 0.7;
                want[b] = Math.min(cap, Math.max(ring, burst)) * bands[b].ear;
            }
            for (let b = 0; b < M; b++) {
                // full depth where the problem is, half on each side
                const t = Math.max(want[b], want[Math.max(0, b - 1)] / 2, want[Math.min(M - 1, b + 1)] / 2);
                const k = t > gr[b] ? fall : rise;
                gr[b] = k * gr[b] + (1 - k) * t;
                if (bands[b].ear === 1) { stats.sum += gr[b]; stats.n++; if (gr[b] > stats.peak) stats.peak = gr[b]; }
            }
            for (let k = 0; k <= N / 2; k++) {
                const g = lin(-(gr[lo[k]] * (1 - mix[k]) + gr[lo[k] + 1] * mix[k]));
                re[k] *= g; im[k] *= g;
                if (k && k < N / 2) { re[N - k] *= g; im[N - k] *= g; }
            }
            fft(im, re);        // inverse transform by swapping the two parts
            for (let c = 0; c < count; c++) {
                const part = c ? im : re, a = acc[c];
                for (let i = 0; i < N; i++) a[i] += part[i] * w[i] / N / 2;
                ready[c].set(a.subarray(0, H));
                a.copyWithin(0, H); a.fill(0, N - H);
            }
        }

        return {
            latency: N, gr, stats, bandsHz: bands.map((b) => b.mid),
            set(amount, anchor) {
                const amt = isFinite(anchor) ? amount / 100 : 0;
                // anchor was measured with the analyser's longer window; the mean
                // magnitude of noise-like sound grows with the square root of it
                const shift = 10 * Math.log10((fs > 50000 ? 8192 : 4096) / N);
                for (const b of bands) b.limit = refAt(b.mid) + anchor - shift + 15 - 7 * amt;
                ringAllowance = 9 - 4 * amt; cap = amt > 0 ? 2 + 6 * amt : 0;
            },
            process(input, output, n) {
                for (let at = 0; at < n;) {
                    const m = Math.min(H - pos, n - at);
                    for (let c = 0; c < count; c++) for (let i = 0; i < m; i++) {
                        const v = input[c][at + i];
                        output[c][at + i] = ready[c][pos + i];
                        fresh[c][pos + i] = v;
                    }
                    pos += m; at += m;
                    if (pos === H) { frame(); pos = 0; }
                }
            },
        };
    }

    function smooth(chs, fs, amount, anchor, onProgress) {
        if (amount <= 0 || !isFinite(anchor)) return { channels: chs, averageDb: 0, peakDb: 0 };
        const sm = makeSmoother(fs, chs.length), n = chs[0].length, total = n + sm.latency;
        sm.set(amount, anchor);
        const out = chs.map(() => new Float32Array(total)), block = 1 << 20;
        for (let at = 0; at < total; at += block) {
            const len = Math.min(block, total - at);
            const input = chs.map((c) => {
                const part = c.subarray(Math.min(at, n), Math.min(at + len, n));
                if (part.length === len) return part;
                const padded = new Float32Array(len); padded.set(part); return padded;
            });
            sm.process(input, out.map((o) => o.subarray(at, at + len)), len);
            if (onProgress) onProgress((at + len) / total);
        }
        return { channels: out.map((o) => o.subarray(sm.latency)), averageDb: sm.stats.sum / Math.max(1, sm.stats.n), peakDb: sm.stats.peak };
    }

    // ------------------------------------------------------------- 4 punch

    /* One compressor for the whole range, so it cannot change the tone. The
     * detector ignores deep bass (no pumping), and the slow attack lets drum
     * hits through. */
    function makePunch(fs, count) {
        const hp = biquad('highpass', fs, 120), state = Array.from({ length: count }, () => [0, 0]);
        const k = Math.exp(-1 / (fs * 0.01)), at = Math.exp(-1 / (fs * 0.03)), rl = Math.exp(-1 / (fs * 0.2)), knee = 8;
        let e = 0, g = 0, slope = 0, threshold = 0;
        return {
            // Up to half way it is gentle glue (1.5:1 on the loudest quarter).
            // Past that it grips more of the song, and harder, up to 4:1, so
            // the top half of the knob is plain to hear.
            set(amount, thresholdDb) {
                const extra = Math.max(0, amount - 50) / 50, ratio = amount <= 50 ? 1 + amount / 100 : 1.5 + 2.5 * extra;
                slope = 1 - 1 / ratio;
                threshold = Number.isFinite(thresholdDb) ? thresholdDb - 6 * extra : 200;
            },
            get gr() { return g; },
            // sum of the gain reduction, for averages; `levels` collects the detector instead of compressing
            process(chs, n, levels, every) {
                let total = 0;
                for (let i = 0; i < n; i++) {
                    let p = 0;
                    for (let c = 0; c < count; c++) {
                        const v = chs[c][i], z = state[c], y = hp[0] * v + z[0];
                        z[0] = hp[1] * v - hp[3] * y + z[1]; z[1] = hp[2] * v - hp[4] * y;
                        p += y * y;
                    }
                    e = k * e + (1 - k) * p / count;
                    if (levels) { if (i % every === 0) levels.push(dbPow(e)); continue; }
                    const over = dbPow(e) - threshold;
                    const t = over <= -knee / 2 ? 0 : over >= knee / 2 ? over * slope : slope * (over + knee / 2) ** 2 / (2 * knee);
                    const s = t > g ? at : rl;
                    g = s * g + (1 - s) * t;
                    total += g;
                    if (g > 1e-4) { const m = lin(-g); for (let c = 0; c < count; c++) chs[c][i] *= m; }
                }
                return total;
            },
        };
    }

    // Works only on the loudest quarter or so of the song
    function punchThreshold(chs, fs) {
        const levels = [];
        makePunch(fs, chs.length).process(chs, chs[0].length, levels, Math.ceil(fs * 0.02));
        const heard = levels.filter((v) => v > -60).sort((a, b) => a - b);
        return heard.length ? heard[Math.floor(heard.length * 0.75)] - 2 : null;
    }

    // ---------------------------------------------------------- 5 loudness

    const lookahead = (fs) => Math.max(2, Math.round(fs * 0.004));
    const limiterRelease = (fs) => 1 - Math.exp(-1 / (fs * 0.1));

    /* Gain only, never a clipper, so it cannot create new frequencies the way
     * clipping does. The gain is worked out ahead of time: hold the lowest
     * value needed over the look-ahead, let it recover slowly, then average
     * over the same span, which guarantees it is low enough at every peak.
     * This version works on a whole song; makeLimiter is the same thing live. */
    function limiterGain(env, fs, drive, ceiling) {
        const n = env.length, W = lookahead(fs), g = new Float32Array(n), rel = limiterRelease(fs);
        const q = new Int32Array(n), held = new Float32Array(n + W);
        let head = 0, tail = 0, hold = 1;
        for (let i = 0; i < n + W; i++) {              // held[i] covers samples i-W .. i
            if (i < n) {
                const p = env[i] * drive, v = p > ceiling ? ceiling / p : 1;
                g[i] = v;
                while (tail > head && g[q[tail - 1]] >= v) tail--;
                q[tail++] = i;
            }
            while (head < tail && q[head] < i - W) head++;
            const low = head < tail ? g[q[head]] : 1;
            hold = low < hold ? low : hold + (low - hold) * rel;
            held[i] = hold;
        }
        let s = 0;
        for (let i = 0; i <= W; i++) s += held[Math.min(i, n + W - 1)];
        for (let i = 0; i < n; i++) {                  // mean of held[i .. i+W]
            g[i] = s / (W + 1);
            s += held[Math.min(i + W + 1, n + W - 1)] - held[i];
        }
        return g;
    }

    function makeLimiter(fs, count) {
        const W = lookahead(fs), rel = limiterRelease(fs), ahead = TAPS / 2, off = TAPS / 2 - 1;
        const ceiling = lin(CEILING_DB - 0.05), size = 1 << Math.ceil(Math.log2(W + 2 * TAPS + 2)), mask = size - 1;
        const x = Array.from({ length: count }, () => new Float32Array(size));
        const q = new Float64Array(size), need = new Float32Array(size), held = new Float32Array(W + 1).fill(1);
        let t = 0, head = 0, tail = 0, hold = 1, sum = W + 1, carry = 0, at = 0, lowest = 1, top = 0;
        return {
            latency: W + ahead,
            // most reduction and highest sample since the last call
            read() { const r = [-db(lowest), top]; lowest = 1; top = 0; return r; },
            process(chs, n) {
                for (let j = 0; j < n; j++, t++) {
                    for (let c = 0; c < count; c++) x[c][t & mask] = chs[c][j];
                    const i = t - ahead;
                    let peak = carry; carry = 0;
                    for (let c = 0; c < count; c++) {
                        const b = x[c], a0 = Math.abs(b[i & mask]), a1 = Math.abs(b[(i + 1) & mask]);
                        if (a0 > peak) peak = a0;
                        if (a0 < ceiling * 0.35 && a1 < ceiling * 0.35) continue;
                        for (const h of PHASES) {
                            let s = 0;
                            for (let m = 0; m < TAPS; m++) s += b[(i + m - off) & mask] * h[m];
                            s = Math.abs(s);
                            if (s > peak) peak = s;
                            if (s > carry) carry = s;
                        }
                    }
                    const v = peak > ceiling ? ceiling / peak : 1;
                    need[i & mask] = v;
                    while (tail > head && need[q[(tail - 1) & mask] & mask] >= v) tail--;
                    q[tail++ & mask] = i;
                    while (q[head & mask] < i - W) head++;
                    const low = need[q[head & mask] & mask];
                    hold = low < hold ? low : hold + (low - hold) * rel;
                    sum += hold - held[at]; held[at] = hold;
                    if (++at > W) { at = 0; sum = 0; for (let m = 0; m <= W; m++) sum += held[m]; }
                    const g = sum / (W + 1);
                    if (g < lowest) lowest = g;
                    for (let c = 0; c < count; c++) {
                        const o = x[c][(i - W) & mask] * g, a = Math.abs(o);
                        if (a > top) top = a;
                        chs[c][j] = o;
                    }
                }
            },
        };
    }

    function maximise(chs, fs, target) {
        const env = peakEnvelope(chs), ceiling = lin(CEILING_DB - 0.05), start = loudness({ sampleRate: fs, channels: chs }).lufs;
        const apply = (gainDb) => {
            const drive = lin(gainDb), g = limiterGain(env, fs, drive, ceiling);
            const out = chs.map((c) => { const o = new Float32Array(c.length); for (let i = 0; i < o.length; i++) o[i] = c[i] * drive * g[i]; return o; });
            // How hard it works in the loud parts: 95th percentile of 10 ms steps
            const steps = [], hop = Math.max(1, Math.round(fs * 0.01));
            for (let i = 0; i < g.length; i += hop) steps.push(-db(g[i]));
            steps.sort((a, b) => a - b);
            return { out, work: steps[Math.floor((steps.length - 1) * 0.95)], max: steps[steps.length - 1], lufs: loudness({ sampleRate: fs, channels: out }).lufs };
        };
        let gain = target - start, r = apply(gain), hi = Infinity;
        for (let i = 0; i < 7; i++) {
            if (r.work > MAX_LIMITER_DB + 0.1) { hi = gain; gain -= Math.max(0.3, (r.work - MAX_LIMITER_DB) * 0.8); }
            else if (target - r.lufs > 0.15) {
                const next = Math.min(gain + (target - r.lufs) * 1.2, hi - 0.25);
                if (next - gain < 0.1) break;
                gain = next;
            } else if (r.lufs - target > 0.15) gain += target - r.lufs;
            else break;
            r = apply(gain);
        }
        const over = truePeakDb(r.out) - CEILING_DB;
        if (over > 0) { const t = lin(-over); for (const c of r.out) for (let i = 0; i < c.length; i++) c[i] *= t; }
        return { channels: r.out, workDb: r.work, maxDb: r.max, gainDb: gain, lufs: r.lufs };
    }

    // --------------------------------------------------------------- chain

    /* settings: { style, tone -100..100, smooth 0..100, punch 0..100, lufs,
     * bass, treble (dB), width (1 = as recorded), autoTone }. Anything left
     * out comes from the style. */
    function resolve(given) {
        const g = given || {}, s = { bass: 0, treble: 0, width: 1, ...(STYLES[g.style] || STYLES.balanced) };
        for (const k of Object.keys(s)) if (Number.isFinite(g[k])) s[k] = g[k];
        return {
            tone: clamp(s.tone, -100, 100), smooth: clamp(s.smooth, 0, 100), punch: clamp(s.punch, 0, 100),
            lufs: clamp(s.lufs, -24, -8), bass: clamp(s.bass, -6, 6), treble: clamp(s.treble, -6, 6),
            width: clamp(s.width, 0, 1.5), autoTone: g.autoTone !== false,
        };
    }

    // EQ the listener asked for: [type, Hz, dB, Q]
    const chosenEq = (s) => [
        ['low', 200, -s.tone * 0.04], ['high', 3500, s.tone * 0.055],
        ['low', 90, s.bass], ['high', 9000, s.treble],
    ];
    const autoEq = (moves) => ZONES.map((z) => {
        const m = moves.find((v) => v.zone === z.name);
        return [z.shape, z.f, m ? m.db : 0, 0.8];
    });
    const EAR_SHELF = 2200;

    function widen(chs, n, width) {
        if (chs.length < 2 || Math.abs(width - 1) < 0.005) return;
        const [l, r] = chs;
        for (let i = 0; i < n; i++) { const m = (l[i] + r[i]) / 2, s = (l[i] - r[i]) / 2 * width; l[i] = m + s; r[i] = m - s; }
    }

    // Everything between the analysis and the finished sound
    function build(audio, s, before, target, p) {
        const fs = audio.sampleRate, chs = copy(audio.channels), notes = [];
        const harshness = (a) => zoneDb(spectrum(a), HARSH[0], HARSH[1]) - loudness(a).lufs;

        p('Clean and tone', 0.15);
        eq(chs, fs, 'highpass', 25);
        for (const [type, f, gain, q] of chosenEq(s)) eq(chs, fs, type, f, gain, q);
        // What the listener chose is not a fault: the ear check compares with
        // this version, not with the untouched song.
        const wanted = harshness({ sampleRate: fs, channels: chs });
        const moves = s.autoTone ? planTone(before) : [];
        for (const [type, f, gain, q] of autoEq(moves)) eq(chs, fs, type, f, gain, q);
        widen(chs, chs[0].length, s.width);
        if (moves.length) for (const m of moves) notes.push(`${m.zone[0].toUpperCase()}${m.zone.slice(1)} ${m.off > 0 ? 'above' : 'below'} the healthy range: ${m.db > 0 ? '+' : ''}${m.db.toFixed(1)} dB`);
        else if (s.autoTone) notes.push('Tone is already in the healthy range, so it was left alone');

        p('Smoothing harshness', 0.25);
        const sm = smooth(chs, fs, s.smooth, before.anchor, (f) => p('Smoothing harshness', 0.25 + f * 0.3));
        const work = sm.channels;
        if (sm.peakDb > 1) notes.push(`Harsh moments turned down by up to ${sm.peakDb.toFixed(1)} dB`);

        p('Punch', 0.58);
        // A song that is already squashed does not need compressing twice
        const dense = before.crest < 11 && before.lra < 4.5, amount = dense ? s.punch / 2 : s.punch;
        if (dense && s.punch > 0) notes.push('Already heavily compressed, so only half of Punch is used');
        const threshold = punchThreshold(work, fs);
        const pu = makePunch(fs, work.length);
        pu.set(amount, threshold);
        const punchAverageDb = pu.process(work, work[0].length) / work[0].length;

        p('Ear check', 0.65);
        let ear = 0;
        const check = (chans) => {
            const rise = harshness({ sampleRate: fs, channels: chans }) - wanted;
            if (rise <= EAR_CHECK_DB || ear >= 6) return false;
            const cut = Math.min(3, (rise - EAR_CHECK_DB) * 1.2 + 0.1);
            eq(work, fs, 'high', EAR_SHELF, -cut);
            ear += cut;
            return true;
        };
        for (let i = 0; i < 3 && check(work); i++);

        p('Loudness', 0.75);
        let mx = maximise(work, fs, target);
        // Limiting holds back loud low notes, which can bring highs forward
        // again, so the ear check has the last word.
        if (check(mx.channels)) mx = maximise(work, fs, target);
        if (ear) notes.push(`Ear check: highs had become too strong, taken back by ${ear.toFixed(1)} dB`);
        return {
            channels: mx.channels, moves, notes,
            stats: { smoothAverageDb: sm.averageDb, smoothPeakDb: sm.peakDb, punchAverageDb, limiterWorkDb: mx.workDb, limiterMaxDb: mx.maxDb, backedOffDb: ear },
            plan: { moves, ear, dense, threshold, anchor: before.anchor, gainDb: mx.gainDb, shortBy: Math.max(0, target - mx.lufs), settings: s },
        };
    }

    function clean(audio) {
        if (!audio.channels.length || !audio.channels[0].length) throw new Error('This file has no sound in it.');
        const n = audio.channels[0].length;
        return {
            sampleRate: audio.sampleRate,
            channels: audio.channels.slice(0, 2).map((c) => {
                const o = new Float32Array(n);
                for (let i = 0; i < n; i++) o[i] = Number.isFinite(c[i]) ? c[i] : 0;
                return o;
            }),
        };
    }

    const stopped = (s, reached) => `Stopped at ${reached.toFixed(1)} LUFS: going to ${s.lufs} would flatten the song`;

    // The finished file. `known` is an earlier analyse() of the same audio.
    function master(audio, settings, onProgress, known) {
        const p = onProgress || (() => {}), s = resolve(settings), input = clean(audio);
        p('Listening', 0.03);
        const before = known || analyse(input);
        if (!isFinite(before.lufs)) {
            return { audio: input, settings: s, before, after: before, moves: [], notes: ['This track is silent, so nothing was changed.'], stats: null, plan: null };
        }
        const b = build(input, s, before, s.lufs, p);
        p('Final check', 0.95);
        const result = { sampleRate: input.sampleRate, channels: b.channels }, after = analyse(result);
        if (s.lufs - after.lufs > 0.4) b.notes.push(stopped(s, after.lufs));
        b.stats.harshChangeDb = (after.harsh - after.lufs) - (before.harsh - before.lufs);
        p('Done', 1);
        return { audio: result, settings: s, before, after, moves: b.moves, notes: b.notes, stats: b.stats, plan: b.plan };
    }

    // ---------------------------------------------------------------- live

    // A few short pieces from the whole song, enough to plan the live sound
    function excerpt(audio, pieces = 6, seconds = 3) {
        const { sampleRate: fs, channels } = clean(audio), n = channels[0].length, len = Math.round(seconds * fs);
        if (n <= pieces * len) return { sampleRate: fs, channels };
        const fade = Math.round(fs * 0.005);
        return { sampleRate: fs, channels: channels.map((c) => {
            const o = new Float32Array(pieces * len);
            for (let k = 0; k < pieces; k++) {
                const from = Math.round((n - len) * (k + 0.5) / pieces);
                for (let i = 0; i < len; i++) o[k * len + i] = c[from + i] * Math.min(1, i / fade, (len - 1 - i) / fade);
            }
            return o;
        }) };
    }

    /* Quick plan for live listening: the same steps as master(), on the
     * excerpt. The saved file is always worked out from the full song. */
    function preview(piece, settings, before) {
        const s = resolve(settings), own = loudness(piece).lufs;
        if (!isFinite(before.lufs) || !isFinite(own)) return { plan: null, notes: ['This track is silent.'], stats: null, settings: s };
        const b = build(piece, s, before, s.lufs + own - before.lufs, () => {});
        if (b.plan.shortBy > 0.4) b.notes.push(stopped(s, s.lufs - b.plan.shortBy));
        return { plan: b.plan, notes: b.notes, stats: b.stats, settings: s };
    }

    /* What the live chain needs. Knob changes apply at once; the parts that
     * must be measured come from the last plan until a new one is ready. */
    function liveParams(settings, plan) {
        const s = resolve(settings), reached = plan.settings.lufs - plan.shortBy;
        // Past the point where the song would be flattened, louder stops helping
        const change = plan.shortBy > 0.4 ? Math.min(0, s.lufs - reached) : s.lufs - plan.settings.lufs;
        return {
            eq: [...chosenEq(s), ...autoEq(s.autoTone ? plan.moves : [])], width: s.width,
            smooth: s.smooth, anchor: plan.anchor, punch: plan.dense ? s.punch / 2 : s.punch, threshold: plan.threshold,
            ear: -plan.ear, gainDb: plan.gainDb + change,
        };
    }

    /* The whole chain, streaming. listen: 0 mastered, 1 original, 2 what
     * Smooth takes away. Writes what should be heard to `heard` and the
     * master at its real loudness to `mastered`. */
    function makeLive(fs, count) {
        const BLOCK = 128, arr = (len) => Array.from({ length: count }, () => new Float32Array(len));
        const stage = (type, f, q) => ({ type, f, q, now: 0, goal: 0, k: null, z: Array.from({ length: count }, () => [0, 0]) });
        const hp = stage('highpass', 25), ear = stage('high', EAR_SHELF);
        hp.k = biquad('highpass', fs, 25);
        const eqs = [...chosenEq(resolve()), ...autoEq([])].map(([type, f, , q]) => stage(type, f, q));
        const sm = makeSmoother(fs, count), pu = makePunch(fs, count), li = makeLimiter(fs, count);
        const dryLen = sm.latency + li.latency, size = 1 << Math.ceil(Math.log2(dryLen + BLOCK + 1)), mask = size - 1;
        const dry = arr(size), pre = arr(size), work = arr(BLOCK), wet = arr(BLOCK), diff = arr(size);
        const kw = kWeighting(fs), kz = Array.from({ length: count }, () => [[0, 0], [0, 0]]);
        const hop = Math.round(fs * 0.1), hops = new Float32Array(30);
        let t = 0, gain = 1, gainGoal = 1, width = 1, widthGoal = 1, first = true;
        const mixNow = [1, 0, 0], mixGoal = [1, 0, 0], fade = 1 - Math.exp(-1 / (fs * 0.008));
        let hopSum = 0, hopN = 0, hopAt = 0, hopSeen = 0;

        const run = (st) => {
            if (st.type !== 'highpass' && st.now !== st.goal) {
                st.now += (st.goal - st.now) * 0.05;       // small steps: a fast turn of a knob must not click
                if (Math.abs(st.goal - st.now) < 0.01) st.now = st.goal;
                st.k = Math.abs(st.now) < 0.005 || st.f >= fs * 0.45 ? null : biquad(st.type, fs, st.f, st.now, st.q);
                if (!st.k) for (const z of st.z) z[0] = z[1] = 0;
            }
            if (st.k) for (let c = 0; c < count; c++) filter(wet[c], st.k, st.z[c]);
        };

        return {
            latency: dryLen, bandsHz: sm.bandsHz,
            set(params) {
                params.eq.forEach(([, , gainDb], i) => { eqs[i].goal = Math.abs(gainDb) < 0.05 ? 0 : gainDb; });
                ear.goal = params.ear; widthGoal = params.width; gainGoal = lin(params.gainDb);
                sm.set(params.smooth, params.anchor); pu.set(params.punch, params.threshold);
                if (first) {
                    for (const st of [...eqs, ear]) { st.now = st.goal + 1e-9; }
                    gain = gainGoal; width = widthGoal; first = false;
                }
            },
            // playback gains, so that both versions can be heard equally loud
            listen(which, masterGain, originalGain) {
                mixGoal[0] = which === 0 ? masterGain : 0; mixGoal[1] = which === 1 ? originalGain : 0; mixGoal[2] = which === 2 ? masterGain : 0;
            },
            process(input, heard, mastered, n) {
                for (let at = 0; at < n; at += BLOCK) {
                    const m = Math.min(BLOCK, n - at);
                    for (let c = 0; c < count; c++) for (let i = 0; i < m; i++) {
                        const v = input[c] ? input[c][at + i] : 0;
                        dry[c][(t + i) & mask] = wet[c][i] = v;
                    }
                    if (m < BLOCK) for (const w of wet) w.fill(0, m);
                    run(hp); eqs.forEach(run);
                    width += (widthGoal - width) * 0.15;
                    widen(wet, m, width);
                    for (let c = 0; c < count; c++) for (let i = 0; i < m; i++) pre[c][(t + i) & mask] = wet[c][i];
                    sm.process(wet, work, m);
                    for (let c = 0; c < count; c++) for (let i = 0; i < m; i++) {
                        diff[c][(t + i) & mask] = pre[c][(t + i - sm.latency) & mask] - work[c][i];
                        wet[c][i] = work[c][i];
                    }
                    pu.process(wet, m);
                    run(ear);
                    const from = gain;
                    gain += (gainGoal - gain) * 0.1;
                    for (let c = 0; c < count; c++) for (let i = 0; i < m; i++) wet[c][i] *= from + (gain - from) * i / m;
                    li.process(wet, m);
                    for (let i = 0; i < m; i++) {
                        for (let j = 0; j < 3; j++) mixNow[j] += (mixGoal[j] - mixNow[j]) * fade;
                        for (let c = 0; c < count; c++) {
                            mastered[c][at + i] = wet[c][i];
                            heard[c][at + i] = wet[c][i] * mixNow[0] + dry[c][(t + i - dryLen) & mask] * mixNow[1]
                                + diff[c][(t + i - li.latency) & mask] * gain * mixNow[2];
                        }
                    }
                    for (let c = 0; c < count; c++) {
                        filter(wet[c], kw[0], kz[c][0]); filter(wet[c], kw[1], kz[c][1]);
                        for (let i = 0; i < m; i++) hopSum += wet[c][i] * wet[c][i];
                    }
                    hopN += m;
                    if (hopN >= hop) { hops[hopAt++ % 30] = hopSum / hopN; hopSeen = Math.min(30, hopSeen + 1); hopSum = hopN = 0; }
                    t += m;
                }
            },
            meters() {
                let s = 0;
                for (let i = 0; i < hopSeen; i++) s += hops[i];
                const [limiterDb, peak] = li.read();
                return { smooth: Array.from(sm.gr), punchDb: pu.gr, limiterDb, peakDb: db(peak), lufs: hopSeen > 3 ? -0.691 + dbPow(s / hopSeen) : -Infinity };
            },
        };
    }

    const api = {
        STYLES, HARSH, master, analyse, loudness, truePeakDb, excerpt, preview, liveParams, makeLive,
        internals: { smooth, spectrum, zoneDb, limiterGain, peakEnvelope },
    };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.MasteringEngine = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
