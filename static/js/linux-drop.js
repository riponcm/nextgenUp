/* Drag and drop for the Linux desktop app (WebKitGTK).
 *
 * WebKitGTK hands a file dropped from the file manager to page scripts with
 * an empty file list (dataTransfer.files.length === 0), so every drop zone
 * ignored it (issue #19). A drop onto an <input type="file"> does carry the
 * files. So while files are dragged over the window, each drop zone's own
 * file input is laid invisibly over its zone: the drop lands on the input
 * and runs the zone's normal "file picked" (change) handler.
 *
 * Only WebKitGTK (Linux, not Chrome/Firefox/Android) is affected: macOS,
 * Windows and every browser in web mode keep the zones' own drop handlers.
 */
(function () {
    const ua = navigator.userAgent;
    const isWebKitGTK = /Linux/.test(ua) && /AppleWebKit/.test(ua)
        && !/Chrome|Chromium|Android|Firefox|Edg\//.test(ua);
    if (!isWebKitGTK) return;

    const root = document.documentElement;
    root.classList.add('webkitgtk-drop');
    // A blank title stops the input's native "No files selected" tooltip
    // from popping up over the zone while it covers it.
    const quiet = () => document.querySelectorAll('.dropzone > input[type="file"]')
        .forEach((input) => { input.title = ' '; });
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', quiet);
    else quiet();

    const overlayInput = (el) => el instanceof HTMLInputElement && el.type === 'file'
        && el.parentElement && el.parentElement.classList.contains('dropzone');
    // WebKitGTK reports a file manager drag as text/uri-list, not Files.
    const hasFiles = (e) => {
        const types = Array.from((e.dataTransfer && e.dataTransfer.types) || []);
        return types.includes('Files') || types.includes('text/uri-list');
    };

    let lastOver = 0;
    let lit = null;

    function light(zone) {
        if (lit === zone) return;
        if (lit) lit.classList.remove('drag-over');
        lit = zone;
        if (zone) zone.classList.add('drag-over');
    }

    function end() {
        root.classList.remove('files-dragging');
        light(null);
    }

    window.addEventListener('dragenter', (e) => {
        lastOver = Date.now();
        if (hasFiles(e)) root.classList.add('files-dragging');
    }, true);

    window.addEventListener('dragover', (e) => {
        lastOver = Date.now();
        if (!overlayInput(e.target)) { light(null); return; }
        // Keep the zone's own handlers out of it: a page that cancels
        // dragover/drop takes the drop over, and the input then gets nothing.
        e.stopPropagation();
        light(e.target.parentElement);
    }, true);

    window.addEventListener('drop', (e) => {
        if (overlayInput(e.target)) e.stopPropagation();
        setTimeout(end, 0);
    }, true);

    // External drags send no dragend, and WebKitGTK sends dragover only
    // while the pointer moves, so a short pause over a zone is normal. Tidy
    // up only after a long quiet spell (drag left the window or was
    // cancelled). A leftover overlay is harmless: clicking the input opens
    // the same file picker the zone opens.
    setInterval(() => {
        if (root.classList.contains('files-dragging') && Date.now() - lastOver > 5000) end();
    }, 1000);
})();
