/* Live mastering on the audio thread. mastering-engine.js is added to the same
 * worklet first. Output channels: 0-1 what you hear, 2-3 the master. */
registerProcessor('mastering', class extends AudioWorkletProcessor {
    constructor({ processorOptions: { count } }) {
        super();
        this.count = count;
        this.live = globalThis.MasteringEngine.makeLive(sampleRate, count);
        this.blocks = 0;
        this.ready = false;
        this.quiet = 0;             // samples since the last sound came in
        this.port.onmessage = ({ data }) => {
            if (data.params) { this.live.set(data.params); this.ready = true; }
            if (data.listen) this.live.listen(...data.listen);
        };
    }

    process([input], [out]) {
        if (!this.ready) return true;
        // Paused: once the tail has played out there is nothing to work on
        let sound = false;
        for (const c of input) for (let i = 0; i < c.length && !sound; i++) sound = c[i] !== 0;
        this.quiet = sound ? 0 : this.quiet + out[0].length;
        if (this.quiet > sampleRate) return true;
        this.live.process(input, out.slice(0, this.count), out.slice(2, 2 + this.count), out[0].length);
        if (this.count === 1) { out[1].set(out[0]); out[3].set(out[2]); }
        if (++this.blocks % 10 === 0) this.port.postMessage(this.live.meters());
        return true;
    }
});
