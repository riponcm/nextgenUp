/* Runs the mastering engine off the main thread. Holds one song at a time. */
importScripts('/static/js/mastering-engine.js');

const E = self.MasteringEngine;
let audio = null, before = null, piece = null;

self.onmessage = ({ data: { id, kind, ...m } }) => {
    try {
        if (kind === 'load') {
            audio = m.audio;
            before = E.analyse(audio);
            piece = E.excerpt(audio);
            self.postMessage({ id, before });
        } else if (kind === 'preview') {
            self.postMessage({ id, ...E.preview(piece, m.settings, before) });
        } else if (kind === 'measure') {
            self.postMessage({ id, measured: E.analyse(m.audio) });
        } else if (kind === 'master') {
            const r = E.master(audio, m.settings, (stage, fraction) => self.postMessage({ id, stage, fraction }), before);
            self.postMessage({ id, ...r }, [...new Set(r.audio.channels.map((c) => c.buffer))]);
        }
    } catch (e) {
        self.postMessage({ id, error: e.message });
    }
};
