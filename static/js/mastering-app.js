/**
 * NextGenUp — Mastering screen.
 * Knobs change the sound while it plays (mastering-worklet.js); saving renders
 * the full song with the same engine (mastering-worker.js). Nothing is uploaded.
 */
(function () {
    'use strict';

    const E = window.MasteringEngine;
    const { showToast, saveBlobResult, bindDropzone, isValidAudio, fmtSize } = window.NguAudio;
    const $ = (id) => document.getElementById(id);
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const lin = (db) => Math.pow(10, db / 20);
    const mmss = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
    const signed = (v, d = 1) => `${v > 0 ? '+' : v < 0 ? '\u2212' : ''}${Math.abs(v).toFixed(d)}`;
    const num = (v, d = 1) => (Number.isFinite(v) ? `${v < 0 ? '\u2212' : ''}${Math.abs(v).toFixed(d)}` : '\u2013');

    const COLOR = { original: '#8888a0', master: '#00cec9', cut: '#fdcb6e', grid: '#1e1e2a', label: '#6f6f88', line: '#2a2a3a' };
    const STYLE_TEXT = {
        natural: 'Closest to your mix. Good for acoustic, jazz and speech.',
        balanced: 'Clear and full, at the loudness Spotify and YouTube use.',
        loud: 'Louder and denser, for club and hip-hop. Streaming apps will turn it down.',
        classic: 'The sound of version 1.3: brighter and more exciting, but it can get harsh.',
    };
    // Names the version 1.3 engine gives its tone curves, and the keys it takes back
    const CLASSIC_CURVES = { 'neutral': 'neutral', 'bass-forward': 'bassFwd', 'open / acoustic': 'acoustic', 'warm': 'warm' };
    const KNOBS = {
        tone: {
            name: 'Tone', min: -100, max: 100, step: 5, center: 0, ends: ['Warm', 'Bright'],
            text: (v) => (v === 0 ? 'Neutral' : `${v < 0 ? 'Warmer' : 'Brighter'} ${Math.abs(v)}`),
            hint: 'Tilts the whole song darker or brighter',
        },
        smooth: {
            name: 'Smooth', min: 0, max: 100, step: 5, ends: ['Off', 'Max'], text: (v) => (v ? `${v}%` : 'Off'),
            hint: 'Softens sharp, ringing highs only when they happen', live: 8,
        },
        punch: {
            name: 'Punch', min: 0, max: 100, step: 5, ends: ['Off', 'Max'], text: (v) => (v ? `${v}%` : 'Off'),
            hint: 'Holds the song together so the beat feels solid', live: 6,
        },
        lufs: {
            name: 'Loudness', min: -18, max: -8, step: 0.5, ends: ['Quiet', 'Loud'], text: (v) => `${num(v, v % 1 ? 1 : 0)} LUFS`,
            hint: '\u221214 suits Spotify and YouTube, \u221216 Apple Music', live: 6,
        },
    };
    const FINE = { bass: 0, treble: 0, width: 1, autoTone: true };

    const st = {
        file: null, audio: null, before: null, peaks: null, settings: null, style: 'balanced', plan: null,
        worker: null, nextId: 1, calls: new Map(), song: 0, timer: 0, planning: false, again: false,
        ctx: null, node: null, buffer: null, source: null, inA: null, inD: null, outA: null, latency: 0,
        playing: false, startedAt: 0, offset: 0, listen: 0, matched: false, meters: null, bandsHz: null,
        raf: 0, restTimer: 0, peaksSeen: [], saving: false, done: null,
        classic: null, old: null, oldId: 1, twin: null, direct: false, gA: null, gB: null,
    };
    const knobs = {};

    // ============================== WORKER ==============================

    function call(kind, payload, onProgress) {
        if (!st.worker) {
            st.worker = new Worker('/static/js/mastering-worker.js');
            st.worker.onmessage = ({ data }) => {
                const c = st.calls.get(data.id);
                if (!c) return;
                if (data.stage) { if (c.onProgress) c.onProgress(data.stage, data.fraction); return; }
                st.calls.delete(data.id);
                if (data.error) c.reject(new Error(data.error)); else c.resolve(data);
            };
            st.worker.onerror = () => {
                for (const c of st.calls.values()) c.reject(new Error('the audio engine stopped'));
                st.calls.clear(); st.worker = null;
            };
        }
        return new Promise((resolve, reject) => {
            const id = st.nextId++;
            st.calls.set(id, { resolve, reject, onProgress });
            st.worker.postMessage({ id, kind, ...payload });
        });
    }

    // The engine of version 1.3, kept for the Classic style
    function oldCall(kind, payload, onProgress) {
        return new Promise((resolve, reject) => {
            if (!st.old) st.old = new Worker('/static/js/vendor/remaster-worker.js');
            const id = st.oldId++, w = st.old;
            const handler = ({ data: m }) => {
                if (m.id !== id) return;
                if (m.kind === 'progress') { if (onProgress) onProgress(m.stage, m.fraction); return; }
                w.removeEventListener('message', handler);
                if (m.kind === 'error') reject(new Error(m.message)); else resolve(m);
            };
            w.addEventListener('message', handler);
            w.postMessage({ id, kind, ...payload });
        });
    }

    // =============================== KNOB ===============================

    const SWEEP = 135;
    function arc(r, from, to) {
        const p = (deg) => { const a = (deg - 90) * Math.PI / 180; return `${(60 + r * Math.cos(a)).toFixed(2)} ${(60 + r * Math.sin(a)).toFixed(2)}`; };
        if (to < from) [from, to] = [to, from];
        return to - from < 0.5 ? '' : `M ${p(from)} A ${r} ${r} 0 ${to - from > 180 ? 1 : 0} 1 ${p(to)}`;
    }

    function makeKnob(key) {
        const k = KNOBS[key], el = document.createElement('div');
        el.className = 'knob';
        el.innerHTML = `
            <span class="knob-name" id="knob-${key}-name">${k.name}</span>
            <div class="knob-dial" role="slider" tabindex="0" aria-labelledby="knob-${key}-name" aria-describedby="knob-${key}-hint"
                 aria-valuemin="${k.min}" aria-valuemax="${k.max}">
                <svg viewBox="0 0 120 120" aria-hidden="true">
                    <path class="knob-track" d="${arc(52, -SWEEP, SWEEP)}"/>
                    <path class="knob-value"/>
                    <path class="knob-live"/>
                    <circle class="knob-cap" cx="60" cy="60" r="34"/>
                    <line class="knob-pointer" x1="60" y1="31" x2="60" y2="43"/>
                </svg>
            </div>
            <span class="knob-ends"><i>${k.ends[0]}</i><i>${k.ends[1]}</i></span>
            <b class="knob-text"></b>
            <span class="knob-hint" id="knob-${key}-hint">${k.hint}</span>`;
        const dial = el.querySelector('.knob-dial'), value = el.querySelector('.knob-value');
        const live = el.querySelector('.knob-live'), pointer = el.querySelector('.knob-pointer'), text = el.querySelector('.knob-text');
        const angle = (v) => -SWEEP + 2 * SWEEP * (v - k.min) / (k.max - k.min);
        const put = (v) => {
            v = clamp(Math.round(v / k.step) * k.step, k.min, k.max);
            if (v !== st.settings[key]) { st.settings[key] = v; draw(); changed(); }
        };
        function draw() {
            const v = st.settings[key];
            value.setAttribute('d', arc(52, angle(k.center ?? k.min), angle(v)));
            pointer.setAttribute('transform', `rotate(${angle(v)} 60 60)`);
            text.textContent = k.text(v);
            dial.setAttribute('aria-valuenow', v);
            dial.setAttribute('aria-valuetext', k.text(v));
        }

        let from = null;
        dial.addEventListener('pointerdown', (e) => {
            if (e.button) return;
            dial.setPointerCapture(e.pointerId);
            from = { x: e.clientX, y: e.clientY, v: st.settings[key] };
            dial.classList.add('turning');
            dial.focus({ preventScroll: true });
            e.preventDefault();
        });
        dial.addEventListener('pointermove', (e) => {
            if (!from) return;
            const move = (from.y - e.clientY) + (e.clientX - from.x);
            put(from.v + move / (e.shiftKey ? 600 : 180) * (k.max - k.min));
        });
        const stop = () => { from = null; dial.classList.remove('turning'); };
        dial.addEventListener('pointerup', stop);
        dial.addEventListener('pointercancel', stop);
        dial.addEventListener('dblclick', () => put(E.STYLES[st.style][key]));
        let wheel = 0;
        dial.addEventListener('wheel', (e) => {
            // only when chosen, so that scrolling the page never turns a knob
            if (document.activeElement !== dial) return;
            e.preventDefault();
            wheel -= e.deltaY;
            const steps = Math.trunc(wheel / 30);
            if (steps) { wheel -= steps * 30; put(st.settings[key] + steps * k.step); }
        }, { passive: false });
        dial.addEventListener('keydown', (e) => {
            const v = st.settings[key];
            const to = { ArrowUp: v + k.step, ArrowRight: v + k.step, ArrowDown: v - k.step, ArrowLeft: v - k.step,
                PageUp: v + 4 * k.step, PageDown: v - 4 * k.step, Home: k.min, End: k.max }[e.key];
            if (to === undefined) return;
            e.preventDefault();
            put(to);
        });
        // The inner ring shows how hard this knob is working right now
        let shown = 0;
        return { el, draw, activity(amount) {
            shown += (amount - shown) * 0.35;
            live.setAttribute('d', arc(43, -SWEEP, -SWEEP + 2 * SWEEP * clamp(shown / k.live, 0, 1)));
        } };
    }

    // ============================= SETTINGS =============================

    const isClassic = () => st.style === 'classic';

    function setStyle(name) {
        const was = isClassic();
        st.style = name;
        if (!isClassic()) st.settings = { ...E.STYLES[name], ...FINE };
        for (const b of document.querySelectorAll('#master-styles button')) b.setAttribute('aria-pressed', b.dataset.style === name);
        $('master-style-text').textContent = STYLE_TEXT[name];
        $('master-app-section').classList.toggle('is-classic', isClassic());
        for (const el of [$('master-knobs'), document.querySelector('.mst-fine')]) el.inert = isClassic();
        drawControls();
        if (isClassic()) {
            if (st.listen === 2) setListen(0);
            $('master-reset').classList.add('hidden');
            $('master-report').classList.add('hidden');
            if (st.before) prepareClassic();
        } else changed();
        if (was !== isClassic()) rewire();
        describe();
    }

    // Classic is made ahead of time, the other styles live: a different path for the sound
    function rewire() {
        if (st.playing) { const at = position(); stopSource(); st.offset = at; startSource(); }
        send();
        if (!st.playing) draw();
    }

    // Masters the whole song once with the version 1.3 engine, at its own settings
    function prepareClassic() {
        if (st.classic) return st.classic.ready;
        const song = st.song, c = st.classic = { audio: null, after: null, blob: null, buffer: null, ctx: null, done: 0, ready: null };
        c.ready = (async () => {
            const { analysis } = await oldCall('analyse', { audio: st.audio });
            const { plan } = await oldCall('plan', { analysis });
            const overrides = {
                curveKey: CLASSIC_CURVES[plan.curveName] || 'neutral', eqStrength: Math.round(plan.eqStrength * 100) / 100,
                bassDb: plan.lowShelf.db, trebleDb: plan.highShelf.db, deEss: Math.round(plan.deEss * 2) / 2,
                targetLufs: Math.round(plan.targetLufs), width: Math.round(plan.width * 20) / 20,
            };
            const m = await oldCall('master', { audio: st.audio, analysis, overrides }, (stage, f) => { c.done = f; if (song === st.song) describe(); });
            const { measured } = await call('measure', { audio: m.result.audio });
            if (song !== st.song) return;
            c.audio = m.result.audio; c.after = measured;
            if (isClassic()) rewire();
            describe();
        })();
        c.ready.catch((e) => {
            if (song !== st.song) return;
            st.classic = null;
            showToast('Classic mastering failed: ' + e.message);
            if (isClassic()) setStyle('balanced');
        });
        return c.ready;
    }

    // How loud the master is, or null while that is not known yet
    function levelAfter() {
        if (isClassic()) return st.classic && st.classic.after ? st.classic.after.lufs : null;
        return st.plan ? masterLufs() : null;
    }

    function describe() {
        const c = st.classic;
        if (isClassic() && st.before) {
            $('master-style-text').textContent = c && c.after ? STYLE_TEXT.classic : `Preparing the Classic master\u2026 ${Math.round((c ? c.done : 0) * 100)}%`;
        }
        const after = st.before ? levelAfter() : null;
        if (after === null) { $('master-gain').textContent = ''; return; }
        const d = after - st.before.lufs;
        let text = Math.abs(d) < 0.5 ? 'Mastered is as loud as the original.'
            : d > 0 ? `Mastered is ${num(d)} dB louder than the original.`
            : `Mastered is ${num(-d)} dB quieter: this song was already loud.${isClassic() ? '' : ' Choose Loud, or turn Loudness up, to keep its level.'}`;
        if (st.matched && Math.abs(d) >= 0.5) text += ' Now both play equally loud, so you hear the tone alone.';
        $('master-gain').textContent = text;
    }

    function drawControls() {
        for (const k of Object.values(knobs)) k.draw();
        const s = st.settings;
        $('fine-bass').value = s.bass; $('fine-bass-val').textContent = `${signed(s.bass)} dB`;
        $('fine-treble').value = s.treble; $('fine-treble-val').textContent = `${signed(s.treble)} dB`;
        $('fine-width').value = s.width * 100; $('fine-width-val').textContent = s.width === 1 ? 'As recorded' : `${Math.round(s.width * 100)}%`;
        $('fine-auto').checked = s.autoTone;
    }

    function changed() {
        if (isClassic()) return;
        const isStyle = Object.entries({ ...E.STYLES[st.style], ...FINE }).every(([k, v]) => st.settings[k] === v);
        $('master-reset').classList.toggle('hidden', isStyle);
        $('master-report').classList.add('hidden');
        if (!st.before) return;
        send();
        clearTimeout(st.timer);
        st.timer = setTimeout(replan, 200);
    }

    // The sound follows a knob at once; this measures the song again and
    // refines what depends on it (gain, compressor level, ear check).
    async function replan() {
        if (!st.before) return;
        if (st.planning) { st.again = true; return; }
        st.planning = true;
        const song = st.song;
        try {
            const r = await call('preview', { settings: { ...st.settings } });
            if (song === st.song && r.plan) { st.plan = r.plan; send(); drawNotes(r.notes); }
        } catch (e) {
            if (song === st.song) showToast('Mastering failed: ' + e.message);
        }
        st.planning = false;
        if (st.again) { st.again = false; replan(); }
    }

    function drawNotes(notes) {
        $('master-notes').replaceChildren(...notes.map((n) => { const li = document.createElement('li'); li.textContent = n; return li; }));
    }

    // ============================ LIVE SOUND ============================

    function post(message) {
        if (!st.node) return;
        if (st.node.port) st.node.port.postMessage(message);
        else {
            if (message.params) { st.node.live.set(message.params); st.node.ready = true; }
            if (message.listen) st.node.live.listen(...message.listen);
        }
    }

    function send() {
        describe();
        const direct = (node, v) => { if (node) node.gain.setTargetAtTime(v, st.ctx.currentTime, 0.008); };
        if (isClassic()) {
            // Two players run in step; this picks the one that is heard
            const after = levelAfter(), d = after === null ? 0 : after - st.before.lufs, original = st.listen === 1 || after === null;
            direct(st.gA, original ? (st.matched ? Math.min(1, lin(d)) : 1) : 0);
            direct(st.gB, original ? 0 : (st.matched ? Math.min(1, lin(-d)) : 1));
            return;
        }
        direct(st.gA, 0); direct(st.gB, 0);
        if (!st.plan) return;
        post({ params: E.liveParams(st.settings, st.plan) });
        const gain = masterLufs() - st.before.lufs;
        post({ listen: [st.listen, st.matched ? Math.min(1, lin(-gain)) : 1, st.matched ? Math.min(1, lin(gain)) : 1] });
    }

    const masterLufs = () => (st.plan.shortBy > 0.4 ? Math.min(st.settings.lufs, st.plan.settings.lufs - st.plan.shortBy) : st.settings.lufs);

    async function openSound() {
        if (st.ctx) return;
        const { sampleRate, channels } = st.audio, count = channels.length;
        const ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate });
        st.ctx = ctx;
        let node;
        if (ctx.audioWorklet) {
            await ctx.audioWorklet.addModule('/static/js/mastering-engine.js');
            await ctx.audioWorklet.addModule('/static/js/mastering-worklet.js');
            node = new AudioWorkletNode(ctx, 'mastering', {
                outputChannelCount: [4], channelCount: count, channelCountMode: 'explicit', processorOptions: { count },
            });
            node.port.onmessage = ({ data }) => meter(data);
        } else {
            // Older web views have no worklet: same engine, on the main thread
            node = ctx.createScriptProcessor(2048, count, 4);
            node.live = E.makeLive(sampleRate, count);
            node.onaudioprocess = ({ inputBuffer: i, outputBuffer: o }) => {
                if (!node.ready) return;
                const out = [0, 1, 2, 3].map((c) => o.getChannelData(c));
                node.live.process(channels.map((_, c) => i.getChannelData(c)), out.slice(0, count), out.slice(2, 2 + count), i.length);
                if (count === 1) { out[1].set(out[0]); out[3].set(out[2]); }
                meter(node.live.meters());
            };
        }
        if (st.ctx !== ctx) return;             // another song was opened meanwhile
        const split = ctx.createChannelSplitter(4), heard = ctx.createChannelMerger(2), mastered = ctx.createChannelMerger(2);
        node.connect(split);
        split.connect(heard, 0, 0); split.connect(heard, 1, 1); split.connect(mastered, 2, 0); split.connect(mastered, 3, 1);
        heard.connect(ctx.destination);
        const analyser = () => { const a = ctx.createAnalyser(); a.fftSize = 8192; a.smoothingTimeConstant = 0.82; a.minDecibels = -140; return a; };
        st.inA = analyser(); st.outA = analyser();
        const mute = ctx.createGain(); mute.gain.value = 0;     // keeps the meters running
        // Classic plays its finished master straight to the speakers
        st.gA = ctx.createGain(); st.gB = ctx.createGain();
        for (const g of [st.gA, st.gB]) { g.gain.value = 0; g.connect(ctx.destination); }
        mastered.connect(st.outA); st.outA.connect(mute); st.inA.connect(mute); mute.connect(ctx.destination);
        st.buffer = ctx.createBuffer(count, channels[0].length, sampleRate);
        channels.forEach((c, i) => st.buffer.copyToChannel(c, i));
        const about = E.makeLive(sampleRate, 1);
        st.bandsHz = about.bandsHz; st.latency = about.latency / sampleRate;
        // The master comes out a moment later; hold the original back as much
        st.inD = ctx.createDelay(1); st.inD.delayTime.value = st.latency; st.inD.connect(st.inA);
        st.node = node;
        send();
    }

    // Show the highest peak of the last two seconds, long enough to read
    function meter(m) {
        const now = performance.now();
        st.peaksSeen = st.peaksSeen.filter((p) => now - p.at < 2000);
        st.peaksSeen.push({ at: now, db: m.peakDb });
        m.peakDb = Math.max(...st.peaksSeen.map((p) => p.db));
        st.meters = m;
    }

    const length = () => st.audio.channels[0].length / st.audio.sampleRate;
    const position = () => (st.playing ? clamp(st.offset + st.ctx.currentTime - st.startedAt - (st.direct ? 0 : st.latency), 0, length()) : st.offset);

    function startSource() {
        const ctx = st.ctx, src = ctx.createBufferSource(), c = st.classic;
        let twin = null;
        src.buffer = st.buffer;
        if (isClassic()) {
            src.connect(st.gA); src.connect(st.inA);
            if (c && c.audio) {
                if (c.ctx !== ctx) {
                    c.buffer = ctx.createBuffer(c.audio.channels.length, c.audio.channels[0].length, c.audio.sampleRate);
                    c.audio.channels.forEach((ch, i) => c.buffer.copyToChannel(ch, i));
                    c.ctx = ctx;
                }
                twin = ctx.createBufferSource();
                twin.buffer = c.buffer;
                twin.connect(st.gB); twin.connect(st.outA);
            }
        } else {
            src.connect(st.node); src.connect(st.inD);
        }
        src.onended = () => { if (st.source === src) { stopSource(); setPlaying(false); st.offset = 0; rest(); draw(); } };
        const when = ctx.currentTime + (twin ? 0.03 : 0);
        src.start(when, st.offset);
        if (twin) twin.start(when, st.offset);
        st.source = src; st.twin = twin; st.startedAt = when; st.direct = isClassic();
        send();
    }

    function stopSource() {
        for (const s of [st.source, st.twin]) if (s) { s.onended = null; s.stop(); s.disconnect(); }
        st.source = null; st.twin = null;
    }

    async function play() {
        const song = st.song;
        try {
            await openSound();
            if (song !== st.song || !st.node) return;
            if (st.ctx.state !== 'running') await st.ctx.resume();
        } catch (e) { showToast('Could not start playback: ' + e.message); return; }
        if (song !== st.song || st.playing) return;
        if (st.offset >= length() - 0.05) st.offset = 0;
        startSource();
        setPlaying(true);
        cancelAnimationFrame(st.raf);
        tick();
    }

    function pause() {
        if (!st.playing) return;
        const at = position();
        stopSource();
        setPlaying(false);
        st.offset = at;
        rest();
        draw();
    }

    // Paused for a while: give the audio device back. Not with suspend(),
    // because on Linux (WebKitGTK) a suspended context never resumes.
    function rest() {
        clearTimeout(st.restTimer);
        st.restTimer = setTimeout(() => { if (!st.playing) closeSound(); }, 30000);
    }

    function closeSound() {
        clearTimeout(st.restTimer);
        if (st.ctx) st.ctx.close();
        Object.assign(st, { ctx: null, node: null, buffer: null, inD: null, gA: null, gB: null });
    }

    function setPlaying(on) {
        st.playing = on;
        $('master-play').classList.toggle('playing', on);
        $('master-play').setAttribute('aria-label', on ? 'Pause' : 'Play');
    }

    function seek(t) {
        t = clamp(t, 0, length() - 0.05);
        if (st.playing) { stopSource(); st.offset = t; startSource(); } else { st.offset = t; draw(); }
    }

    function setListen(which) {
        if (which === 2 && isClassic()) return;
        if (which === 2 && st.listen === 2) which = 0;      // the link switches itself off again
        st.listen = which;
        document.querySelectorAll('#master-listen button').forEach((b) => b.setAttribute('aria-pressed', Number(b.dataset.listen) === which));
        $('master-listen').querySelector('.mst-solo').textContent = which === 2 ? 'Back to the master' : 'Hear only what Smooth removes';
        if (st.before) { send(); if (!st.playing) draw(); }
    }

    // ============================== PICTURE ==============================

    function canvas(id) {
        const c = $(id), w = c.clientWidth, h = c.clientHeight, dpr = window.devicePixelRatio || 1;
        if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
        const g = c.getContext('2d');
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.clearRect(0, 0, w, h);
        return { g, w, h };
    }

    const F0 = 25, F1 = 20000;
    const xOf = (f, w) => Math.log(f / F0) / Math.log(F1 / F0) * w;
    const fOf = (x, w) => F0 * Math.pow(F1 / F0, x / w);
    // Music falls about 4.5 dB per octave; tilting the picture makes a healthy song look level
    const tilt = (f) => 4.5 * Math.log2(f / 1000);

    function curve(analyser, w, offsetDb) {
        const n = analyser.frequencyBinCount, data = new Float32Array(n), hz = st.audio.sampleRate / 2 / n, out = [];
        analyser.getFloatFrequencyData(data);
        for (let x = 0; x <= w; x += 3) {
            const f = fOf(x, w), a = f / 1.06 / hz, b = f * 1.06 / hz;
            let v;
            if (b - a < 2) { const i = Math.min(n - 2, Math.floor(f / hz)), m = f / hz - i; v = data[i] * (1 - m) + data[i + 1] * m; }
            else { let s = 0, c = 0; for (let i = Math.floor(a); i <= Math.min(n - 1, b); i++, c++) s += Math.pow(10, data[i] / 10); v = c ? 10 * Math.log10(s / c) : -Infinity; }
            out.push([x, v + tilt(f) + offsetDb]);
        }
        return out;
    }

    function drawSpectrum() {
        const { g, w, h } = canvas('master-spectrum'), top = 22, bottom = h - 20;
        const y = (db) => clamp(bottom - (db + 96) / 66 * (bottom - top), top, bottom);
        g.font = '11px Inter, sans-serif'; g.textBaseline = 'alphabetic';
        g.fillStyle = 'rgba(253, 203, 110, 0.045)';
        g.fillRect(xOf(E.HARSH[0], w), 0, xOf(E.HARSH[1], w) - xOf(E.HARSH[0], w), bottom);
        g.fillStyle = COLOR.label; g.textAlign = 'center';
        g.fillText('harsh zone', (xOf(E.HARSH[0], w) + xOf(E.HARSH[1], w)) / 2, 14);
        g.strokeStyle = COLOR.grid; g.lineWidth = 1;
        for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) {
            const x = Math.round(xOf(f, w)) + 0.5;
            g.beginPath(); g.moveTo(x, top); g.lineTo(x, bottom); g.stroke();
            g.fillText(f < 1000 ? f : `${f / 1000}k`, x, h - 5);
        }
        g.textAlign = 'left';
        if (!st.playing || !st.plan) {
            g.fillStyle = COLOR.label; g.textAlign = 'center';
            if (!st.meters) g.fillText('Press play to see and hear the master', w / 2, h / 2);
            if (!st.outA) return;
        }
        // Both at the same loudness, so the picture shows tone, not volume
        const heard = levelAfter(), level = -14 - (heard === null ? st.before.lufs : heard), path = (pts) => { g.beginPath(); pts.forEach(([x, v], i) => (i ? g.lineTo(x, y(v)) : g.moveTo(x, y(v)))); };
        const before = curve(st.inA, w, -14 - st.before.lufs), after = curve(st.outA, w, level);
        path(before); g.lineTo(w, bottom); g.lineTo(0, bottom); g.fillStyle = 'rgba(136, 136, 160, 0.16)'; g.fill();
        path(before); g.strokeStyle = COLOR.original; g.lineWidth = 1; g.stroke();
        path(after); g.strokeStyle = COLOR.master; g.lineWidth = 2; g.lineJoin = 'round'; g.stroke();

        if (st.meters && st.bandsHz && !isClassic()) {          // what Smooth takes away, hanging from the top
            g.beginPath(); g.moveTo(xOf(st.bandsHz[0], w), top);
            st.meters.smooth.forEach((cut, i) => g.lineTo(xOf(st.bandsHz[i], w), top + cut * (bottom - top) / 20));
            g.lineTo(xOf(st.bandsHz[st.bandsHz.length - 1], w), top); g.closePath();
            g.fillStyle = 'rgba(253, 203, 110, 0.28)'; g.fill();
            g.strokeStyle = COLOR.cut; g.lineWidth = 1.5; g.stroke();
        }
    }

    function drawWave() {
        const { g, w, h } = canvas('master-wave'), mid = h / 2;
        if (!st.peaks || st.peaks.length !== Math.floor(w / 3)) st.peaks = window.RemasterLib.envelope(st.audio, Math.max(1, Math.floor(w / 3)));
        const at = position() / length() * w;
        // The master is drawn as loud as it will be, with the other version faint behind it
        const after = levelAfter(), gain = st.matched || after === null ? 1 : lin(after - st.before.lufs), original = st.listen === 1;
        st.peaks.forEach((p, i) => {
            const a = Math.min(1, p), b = Math.min(0.89, a * gain), size = (v) => Math.max(1, v * (mid - 2));
            const front = size(original ? a : b), back = size(original ? b : a), played = i * 3 < at;
            g.fillStyle = original ? 'rgba(0, 206, 201, 0.25)' : 'rgba(170, 170, 195, 0.3)';
            g.fillRect(i * 3, mid - back, 2, back * 2);
            g.fillStyle = original ? (played ? '#c9c9d8' : '#4a4a60') : (played ? COLOR.master : '#17605f');
            g.fillRect(i * 3, mid - front, 2, front * 2);
        });
        g.fillStyle = '#e4e4eb'; g.fillRect(clamp(at - 1, 0, w - 2), 0, 2, h);
        $('master-time').textContent = `${mmss(position())} / ${mmss(length())}`;
        $('master-wave').setAttribute('aria-valuenow', Math.round(position()));
        $('master-wave').setAttribute('aria-valuetext', `${mmss(position())} of ${mmss(length())}`);
    }

    function drawMeters() {
        const m = st.meters, on = m && st.playing && !isClassic();
        $('meter-lufs').textContent = on ? num(m.lufs) : '\u2013';
        $('meter-lufs-bar').style.width = `${on ? clamp((m.lufs + 30) / 25 * 100, 0, 100) : 0}%`;
        $('meter-lufs-goal').style.left = `${clamp((st.settings.lufs + 30) / 25 * 100, 0, 100)}%`;
        $('meter-limit').textContent = on ? `${num(-m.limiterDb)} dB` : '\u2013';
        $('meter-limit-bar').style.width = `${on ? clamp(m.limiterDb / 8 * 100, 0, 100) : 0}%`;
        $('meter-peak').textContent = on ? `${num(m.peakDb)} dB` : '\u2013';
        $('meter-peak-bar').style.width = `${on ? clamp((m.peakDb + 24) / 24 * 100, 0, 100) : 0}%`;
        let smooth = 0;
        if (on) for (const v of m.smooth) if (v > smooth) smooth = v;
        knobs.smooth.activity(smooth);
        knobs.punch.activity(on ? m.punchDb : 0);
        knobs.lufs.activity(on ? m.limiterDb : 0);
    }

    function draw() {
        if (!st.audio || $('master-spectrum').offsetParent === null) return;
        drawSpectrum(); drawWave(); drawMeters();
    }

    function tick() {
        if (!st.playing) { draw(); return; }
        if ($('master-spectrum').offsetParent === null) { pause(); return; }     // another tool was opened
        draw();
        st.raf = requestAnimationFrame(tick);
    }

    // ============================ OPEN / SAVE ============================

    async function open(file) {
        if (!isValidAudio(file)) { showToast('Please select an audio file.'); return; }
        close();
        const song = st.song;
        st.file = file;
        $('master-file-name').textContent = file.name;
        $('master-file-info').textContent = 'Opening\u2026';
        $('master-upload-section').classList.add('hidden');
        $('master-app-section').classList.remove('hidden');
        $('master-app-section').classList.add('loading');
        try {
            const ctx = new (window.AudioContext || window.webkitAudioContext)();
            let buf;
            try { buf = await ctx.decodeAudioData(await file.arrayBuffer()); }
            catch { throw new Error('This audio file could not be read.'); }
            finally { ctx.close(); }
            if (song !== st.song) return;
            const channels = [];
            for (let c = 0; c < Math.min(2, buf.numberOfChannels); c++) channels.push(buf.getChannelData(c).slice());
            st.audio = { sampleRate: buf.sampleRate, channels };
            $('master-file-info').textContent = 'Listening to the song\u2026';
            const { before } = await call('load', { audio: st.audio });
            if (song !== st.song) return;
            if (!Number.isFinite(before.lufs)) throw new Error('This track is silent.');
            st.before = before;
            $('master-wave').setAttribute('aria-valuemax', Math.round(length()));
            $('master-file-info').textContent = `${mmss(length())} \u00b7 ${fmtSize(file.size)} \u00b7 ${num(before.lufs)} LUFS \u00b7 peak ${num(before.truePeak)} dB`;
            await replan();
            if (song !== st.song) return;
            $('master-app-section').classList.remove('loading');
            draw();
        } catch (e) {
            if (song !== st.song) return;
            showToast(e.message);
            close();
        }
    }

    function close() {
        st.song++;
        clearTimeout(st.timer);
        stopSource();
        setPlaying(false);
        closeSound();
        Object.assign(st, { file: null, audio: null, before: null, peaks: null, plan: null, inA: null, outA: null, meters: null, peaksSeen: [], offset: 0, done: null, classic: null });
        setListen(0);
        setStyle('balanced');
        drawNotes([]);
        $('master-app-section').classList.add('hidden');
        $('master-upload-section').classList.remove('hidden');
        $('master-file-input').value = '';
    }

    async function save() {
        if (st.saving || !st.before) return;
        const song = st.song, settings = { ...st.settings }, key = JSON.stringify(settings);
        const name = `${st.file.name.replace(/\.[^.]+$/, '')}_mastered.wav`;
        const button = $('master-save'), label = button.querySelector('span');
        st.saving = true; button.disabled = true;
        try {
            if (isClassic()) {
                label.textContent = 'Mastering\u2026';
                await prepareClassic().catch(() => {});       // it reports its own failure
                const c = st.classic;
                if (song !== st.song || !c || !c.audio) return;
                if (!c.blob) c.blob = new Blob([window.RemasterLib.encodeWav24(c.audio)], { type: 'audio/wav' });
                if (isClassic()) report({ before: st.before, after: c.after });
                await saveBlobResult(c.blob, name.replace('_mastered', '_mastered_classic'));
                return;
            }
            if (!st.done || st.done.key !== key) {
                const r = await call('master', { settings }, (stage, f) => {
                    if (song === st.song) { label.textContent = `Mastering ${Math.round(f * 100)}%`; button.style.setProperty('--done', `${f * 100}%`); }
                });
                if (song !== st.song) return;
                const blob = new Blob([window.RemasterLib.encodeWav24(r.audio)], { type: 'audio/wav' });
                st.done = { key, blob, before: r.before, after: r.after, notes: r.notes };
                // the full song has now been measured: use that for the live sound too
                if (key === JSON.stringify(st.settings)) { st.plan = r.plan; send(); drawNotes(r.notes); }
            }
            if (key === JSON.stringify(st.settings)) report(st.done);
            await saveBlobResult(st.done.blob, name);
        } catch (e) {
            showToast('Mastering failed: ' + e.message);
        } finally {
            st.saving = false; button.disabled = false;
            label.textContent = 'Save master'; button.style.removeProperty('--done');
        }
    }

    function report({ before, after }) {
        const harsh = (after.harsh - after.lufs) - (before.harsh - before.lufs);
        const row = (name, a, b) => `<tr><td>${name}</td><td>${a}</td><td><b>${b}</b></td></tr>`;
        $('master-report-table').innerHTML = '<tr><th></th><th>Original</th><th>Master</th></tr>'
            + row('Loudness', `${num(before.lufs)} LUFS`, `${num(after.lufs)} LUFS`)
            + row('Highest peak', `${num(before.truePeak)} dB`, `${num(after.truePeak)} dB`)
            + row('Loud to quiet range', `${num(before.lra)} LU`, `${num(after.lra)} LU`)
            + row('Harsh zone, same loudness', '\u2013', `${signed(harsh)} dB`);
        $('master-report').classList.remove('hidden');
    }

    // =============================== START ===============================

    for (const key of Object.keys(KNOBS)) { knobs[key] = makeKnob(key); if (!KNOBS[key].live) knobs[key].activity = () => {}; $('master-knobs').append(knobs[key].el); }
    bindDropzone('#master-dropzone', '#master-file-input', open);
    $('master-styles').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setStyle(b.dataset.style); });
    $('master-reset').addEventListener('click', () => setStyle(st.style));
    $('master-listen').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setListen(Number(b.dataset.listen)); });
    $('master-matched').addEventListener('change', (e) => { st.matched = e.target.checked; if (st.before) { send(); if (!st.playing) draw(); } });
    $('master-play').addEventListener('click', () => (st.playing ? pause() : play()));
    $('master-new-btn').addEventListener('click', close);
    $('master-save').addEventListener('click', save);
    const fine = (id, key, scale) => $(id).addEventListener('input', (e) => { st.settings[key] = Number(e.target.value) / scale; drawControls(); changed(); });
    fine('fine-bass', 'bass', 1); fine('fine-treble', 'treble', 1); fine('fine-width', 'width', 100);
    $('fine-auto').addEventListener('change', (e) => { st.settings.autoTone = e.target.checked; changed(); });
    const wave = $('master-wave');
    const seekTo = (e) => { const r = wave.getBoundingClientRect(); if (st.before) seek((e.clientX - r.left) / r.width * length()); };
    wave.addEventListener('pointerdown', (e) => { wave.setPointerCapture(e.pointerId); seekTo(e); });
    wave.addEventListener('pointerup', (e) => { if (wave.hasPointerCapture(e.pointerId)) seekTo(e); });
    wave.addEventListener('keydown', (e) => {
        const d = { ArrowRight: 5, ArrowLeft: -5 }[e.key];
        if (d && st.before) { e.preventDefault(); seek(position() + d); }
    });
    document.addEventListener('keydown', (e) => {
        if (e.code !== 'Space' || !st.before || wave.offsetParent === null || e.target.closest('button, input, select, textarea, summary')) return;
        e.preventDefault();
        if (st.playing) pause(); else play();
    });
    // A and B on the keyboard switch between the original and the master
    document.addEventListener('keydown', (e) => {
        const which = { a: 1, b: 0 }[(e.key || '').toLowerCase()];
        if (which === undefined || !st.before || wave.offsetParent === null || e.metaKey || e.ctrlKey || e.altKey || !e.target.closest || e.target.closest('input, select, textarea')) return;
        setListen(which);
    });
    new ResizeObserver(() => { if (!st.playing) draw(); }).observe($('master-spectrum'));
    setStyle('balanced');
})();
