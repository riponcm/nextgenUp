/**
 * NextGenUp - updates inside the desktop app.
 *
 * The desktop shell (src-tauri/src/main.rs) finds, downloads and installs
 * the update; this file offers it in a bar at the bottom of the window and
 * shows the progress. In a browser (run from source) there is no shell, so
 * nothing here runs and the About dialog links to the release page instead.
 */
(function () {
    'use strict';

    const core = window.__TAURI__ && window.__TAURI__.core;
    const invoke = core && core.invoke ? (cmd) => core.invoke(cmd) : null;
    const RELEASES = 'https://github.com/riponcm/nextgenUp/releases/latest';
    const $ = (sel) => document.querySelector(sel);
    const mb = (bytes) => Math.round(bytes / 1048576);

    let found = null;       // { version, current }
    let timer = 0;

    function show(html) {
        const bar = $('#update-bar');
        bar.innerHTML = html;
        bar.classList.remove('hidden');
        return bar;
    }

    function hide() { $('#update-bar').classList.add('hidden'); }

    function offer() {
        const bar = show(
            '<div class="update-bar-text"><strong>NextGenUp ' + found.version + ' is ready.</strong>' +
            '<span>You have ' + found.current + '. The update downloads here and the app restarts by itself.</span></div>' +
            '<button class="update-btn primary" id="update-now">Update now</button>' +
            '<button class="update-btn" id="update-later">Later</button>');
        bar.querySelector('#update-now').addEventListener('click', install);
        bar.querySelector('#update-later').addEventListener('click', hide);
    }

    function progress(text, fraction) {
        const bar = $('#update-bar');
        if (!bar.querySelector('.update-bar-fill')) {
            show('<div class="update-bar-text"><strong id="update-line"></strong>' +
                '<div class="update-bar-track"><div class="update-bar-fill"></div></div></div>');
        }
        bar.querySelector('#update-line').textContent = text;
        const fill = bar.querySelector('.update-bar-fill');
        fill.classList.toggle('busy', fraction === null);
        fill.style.width = fraction === null ? '100%' : Math.round(fraction * 100) + '%';
    }

    function failed(why) {
        clearInterval(timer);
        const bar = show(
            '<div class="update-bar-text"><strong>The update could not be installed.</strong><span></span></div>' +
            '<button class="update-btn primary" id="update-now">Try again</button>' +
            '<button class="update-btn" id="update-web">Get it from the website</button>' +
            '<button class="update-btn" id="update-later">Close</button>');
        bar.querySelector('span').textContent = why;
        bar.querySelector('#update-now').addEventListener('click', install);
        bar.querySelector('#update-later').addEventListener('click', hide);
        bar.querySelector('#update-web').addEventListener('click', () => {
            if (window.NguOpenExternal) window.NguOpenExternal(RELEASES);
        });
    }

    async function install() {
        try {
            await invoke('update_install');
        } catch (e) {
            if (String(e) === 'busy') {
                const bar = show(
                    '<div class="update-bar-text"><strong>A job is still running.</strong>' +
                    '<span>Let it finish or cancel it, then update. Updating restarts the app.</span></div>' +
                    '<button class="update-btn primary" id="update-now">Update now</button>' +
                    '<button class="update-btn" id="update-later">Later</button>');
                bar.querySelector('#update-now').addEventListener('click', install);
                bar.querySelector('#update-later').addEventListener('click', hide);
            } else {
                failed(String(e));
            }
            return;
        }
        progress('Starting the download…', null);
        clearInterval(timer);
        timer = setInterval(async () => {
            let p;
            try { p = await invoke('update_progress'); } catch (e) { return; }
            if (p.phase === 'downloading') {
                if (p.total) progress('Downloading the update… ' + mb(p.done) + ' of ' + mb(p.total) + ' MB', p.done / p.total);
                else progress('Downloading the update… ' + mb(p.done) + ' MB', null);
            } else if (p.phase === 'installing') {
                progress('Installing… NextGenUp restarts by itself in a moment.', null);
            } else if (p.phase === 'failed') {
                failed(p.error || 'Unknown error');
            }
        }, 400);
    }

    // Returns { available, version, current }, or throws when offline
    async function check() {
        const info = await invoke('update_check');
        found = info.available ? info : null;
        return info;
    }

    window.NguUpdate = invoke ? { check, offer: () => { if (found) offer(); }, install: () => { if (found) install(); } } : null;

    if (invoke) {
        // A moment after start, so the first screen is not covered at once
        setTimeout(() => {
            check().then((info) => { if (info.available) offer(); }).catch(() => {});
        }, 2500);
    }
})();
