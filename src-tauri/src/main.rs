// NextGenUp desktop shell: spawns the bundled Python server as a sidecar
// and shows the web UI in a native window.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::process::{Child, Command};
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::Mutex;
use tauri::Manager;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_updater::{Update, UpdaterExt};

const SERVER_PORT: u16 = 18790;

struct ServerChild(Mutex<Option<Child>>);

fn server_binary_name() -> &'static str {
    if cfg!(windows) {
        "nextgenup-server.exe"
    } else {
        "nextgenup-server"
    }
}

// PyInstaller one-file binaries run as a bootloader that spawns the real
// server as its own child, so killing only the direct child leaves an
// orphan. Kill the whole tree: the process group on Unix, taskkill /T on
// Windows.
fn kill_server_tree(child: &mut Child) {
    #[cfg(unix)]
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGTERM);
    }
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .output();
    }
    let _ = child.kill();
    let _ = child.wait();
}

// How many jobs the local engine is running right now. Any failure (engine
// not up, slow answer) counts as zero so closing the window never hangs.
fn active_jobs() -> u32 {
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpStream};
    use std::time::Duration;

    let addr: SocketAddr = ([127, 0, 0, 1], SERVER_PORT).into();
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(500)) {
        Ok(s) => s,
        Err(_) => return 0,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1200)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
    let req = "GET /api/jobs/active HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";
    if stream.write_all(req.as_bytes()).is_err() {
        return 0;
    }
    let mut reply = String::new();
    let _ = stream.read_to_string(&mut reply);
    parse_active(&reply)
}

// Reads the number out of an HTTP reply whose body is {"active": N}.
fn parse_active(reply: &str) -> u32 {
    reply
        .split("\"active\":")
        .nth(1)
        .and_then(|rest| {
            rest.trim_start()
                .split(|c: char| !c.is_ascii_digit())
                .next()
                .map(|n| n.to_string())
        })
        .and_then(|n| n.parse().ok())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::parse_active;

    #[test]
    fn reads_the_job_count() {
        let ok = "HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n{\"active\":3}\n";
        assert_eq!(parse_active(ok), 3);
        assert_eq!(parse_active("HTTP/1.0 200 OK\r\n\r\n{\"active\": 12}"), 12);
        assert_eq!(parse_active("HTTP/1.0 200 OK\r\n\r\n{\"active\":0}"), 0);
    }

    #[test]
    fn anything_unexpected_counts_as_no_jobs() {
        assert_eq!(parse_active(""), 0);
        assert_eq!(parse_active("HTTP/1.0 403 FORBIDDEN\r\n\r\n{\"error\":\"Not authorized\"}"), 0);
        assert_eq!(parse_active("{\"active\":\"x\"}"), 0);
    }
}

// Keeps the computer from going to sleep while the engine has a job running
// (a long video can take hours; a sleeping machine silently stalls it). The
// screen may still turn off. macOS: `caffeinate -i`, which ends by itself
// when this app exits. Windows: SetThreadExecutionState on this thread.
#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn SetThreadExecutionState(flags: u32) -> u32;
}

fn spawn_keep_awake() {
    std::thread::spawn(|| {
        let mut awake = false;
        #[cfg(target_os = "macos")]
        let mut holder: Option<Child> = None;
        loop {
            std::thread::sleep(std::time::Duration::from_secs(5));
            let busy = active_jobs() > 0;
            if busy == awake {
                continue;
            }
            awake = busy;
            #[cfg(target_os = "macos")]
            {
                if busy {
                    holder = Command::new("caffeinate")
                        .args(["-i", "-w", &std::process::id().to_string()])
                        .spawn()
                        .ok();
                } else if let Some(mut c) = holder.take() {
                    let _ = c.kill();
                    let _ = c.wait();
                }
            }
            #[cfg(windows)]
            unsafe {
                const ES_CONTINUOUS: u32 = 0x8000_0000;
                const ES_SYSTEM_REQUIRED: u32 = 0x0000_0001;
                SetThreadExecutionState(if busy {
                    ES_CONTINUOUS | ES_SYSTEM_REQUIRED
                } else {
                    ES_CONTINUOUS
                });
            }
        }
    });
}

// Closing the app stops the engine, which loses a job that is still
// running (a long video can take hours). Ask first. Returns true when the
// close was held back and the question is being shown.
fn hold_close_if_busy(handle: &tauri::AppHandle) -> bool {
    use std::sync::atomic::{AtomicBool, Ordering};
    static ASKING: AtomicBool = AtomicBool::new(false);

    if active_jobs() == 0 {
        return false;
    }
    // A second close while the question is already showing must not stack
    // another dialog; just keep holding the close.
    if ASKING.swap(true, Ordering::SeqCst) {
        return true;
    }
    let handle = handle.clone();
    std::thread::spawn(move || {
        let quit = handle
            .dialog()
            .message(
                "NextGenUp is still working on a job. If you close the app now, \
                 the job will be lost.\n\nClose anyway?",
            )
            .title("Job in progress")
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Close anyway".to_string(),
                "Keep working".to_string(),
            ))
            .blocking_show();
        if quit {
            handle.exit(0);
        } else {
            ASKING.store(false, Ordering::SeqCst);
        }
    });
    true
}

// ---- Updates ---------------------------------------------------------------
// The app's page offers the update and shows its progress
// (static/js/update-app.js calls the three commands below). If the page never
// asks, for example because the engine does not start, a plain system dialog
// offers the update instead, so a broken version can still repair itself.

// 0 means nothing is happening
const UP_DOWNLOADING: u8 = 1;
const UP_INSTALLING: u8 = 2;
const UP_FAILED: u8 = 3;

// Who offers the update: decided once, so the user is never asked twice
const ASK_NOBODY: u8 = 0;
const ASK_PAGE: u8 = 1;
const ASK_DIALOG: u8 = 2;
static ASKER: AtomicU8 = AtomicU8::new(ASK_NOBODY);

#[derive(Default)]
struct UpdateState {
    found: Mutex<Option<Update>>,
    phase: AtomicU8,
    done: AtomicU64,
    total: AtomicU64,
    error: Mutex<String>,
}

fn stop_server(handle: &tauri::AppHandle) {
    if let Some(state) = handle.try_state::<ServerChild>() {
        if let Some(mut child) = state.0.lock().unwrap().take() {
            kill_server_tree(&mut child);
        }
    }
}

// Download first, with the app still usable, then install and restart.
async fn install_update(handle: &tauri::AppHandle, update: &Update) -> Result<(), String> {
    let state = handle.state::<UpdateState>();
    let state = state.inner();
    state.done.store(0, Ordering::SeqCst);
    state.total.store(0, Ordering::SeqCst);
    state.phase.store(UP_DOWNLOADING, Ordering::SeqCst);
    let bytes = update
        .download(
            |chunk, total| {
                state.done.fetch_add(chunk as u64, Ordering::SeqCst);
                if let Some(total) = total {
                    state.total.store(total, Ordering::SeqCst);
                }
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())?;
    state.phase.store(UP_INSTALLING, Ordering::SeqCst);
    // Windows cannot overwrite a running exe, and there the installer ends
    // this process as soon as it starts, so the engine has to stop first.
    #[cfg(windows)]
    stop_server(handle);
    if let Err(e) = update.install(bytes) {
        // Windows already lost its engine: come back as the old version
        #[cfg(windows)]
        handle.restart();
        return Err(e.to_string());
    }
    stop_server(handle);
    handle.restart();
}

#[tauri::command]
async fn update_check(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let current = app.package_info().version.to_string();
    let none = serde_json::json!({ "available": false, "current": current });
    let _ = ASKER.compare_exchange(ASK_NOBODY, ASK_PAGE, Ordering::SeqCst, Ordering::SeqCst);
    if ASKER.load(Ordering::SeqCst) == ASK_DIALOG {
        return Ok(none); // the system dialog is already asking
    }
    let found = app
        .updater()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())?;
    Ok(match found {
        Some(update) => {
            let info = serde_json::json!({
                "available": true, "version": update.version, "current": current,
            });
            *app.state::<UpdateState>().found.lock().unwrap() = Some(update);
            info
        }
        None => none,
    })
}

#[tauri::command]
async fn update_install(app: tauri::AppHandle) -> Result<(), String> {
    let update = {
        let state = app.state::<UpdateState>();
        let phase = state.phase.load(Ordering::SeqCst);
        if phase == UP_DOWNLOADING || phase == UP_INSTALLING {
            return Ok(());
        }
        let found = state.found.lock().unwrap().clone();
        found.ok_or("No update was found yet.")?
    };
    if active_jobs() > 0 {
        return Err("busy".into());
    }
    app.state::<UpdateState>().phase.store(UP_DOWNLOADING, Ordering::SeqCst);
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = install_update(&handle, &update).await {
            let state = handle.state::<UpdateState>();
            *state.error.lock().unwrap() = e;
            state.phase.store(UP_FAILED, Ordering::SeqCst);
        }
    });
    Ok(())
}

#[tauri::command]
fn update_progress(app: tauri::AppHandle) -> serde_json::Value {
    let state = app.state::<UpdateState>();
    let phase = match state.phase.load(Ordering::SeqCst) {
        UP_DOWNLOADING => "downloading",
        UP_INSTALLING => "installing",
        UP_FAILED => "failed",
        _ => "idle",
    };
    serde_json::json!({
        "phase": phase,
        "done": state.done.load(Ordering::SeqCst),
        "total": state.total.load(Ordering::SeqCst),
        "error": state.error.lock().unwrap().clone(),
    })
}

// The safety net: when the page has not asked about updates a good while
// after launch, offer the update with a system dialog.
fn spawn_update_fallback(handle: tauri::AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(90));
        if ASKER
            .compare_exchange(ASK_NOBODY, ASK_DIALOG, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        tauri::async_runtime::block_on(async move {
            let updater = match handle.updater() {
                Ok(u) => u,
                Err(_) => return,
            };
            let update = match updater.check().await {
                Ok(Some(u)) => u,
                _ => return,
            };
            let msg = format!(
                "NextGenUp {} is available (you have {}).\n\nDownload and install now? \
                 The download can take a few minutes; the app restarts when it is done.",
                update.version, update.current_version
            );
            let install = handle
                .dialog()
                .message(msg)
                .title("Update available")
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Install".to_string(),
                    "Later".to_string(),
                ))
                .blocking_show();
            if install {
                if let Err(e) = install_update(&handle, &update).await {
                    handle
                        .dialog()
                        .message(format!("The update could not be installed.\n\n{e}"))
                        .title("Update failed")
                        .blocking_show();
                }
            }
        });
    });
}

fn main() {
    // Linux only (compiled out on macOS and Windows): WebKitGTK's DMA-BUF
    // renderer aborts on some Fedora/NVIDIA setups with "Could not create
    // surfaceless EGL display: EGL_BAD_ALLOC" (issue #8). Must be set before
    // the webview starts; a value the user set themselves is respected.
    #[cfg(target_os = "linux")]
    {
        if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        }
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .manage(UpdateState::default())
        .invoke_handler(tauri::generate_handler![
            update_check,
            update_install,
            update_progress
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if hold_close_if_busy(window.app_handle()) {
                    api.prevent_close();
                }
            }
        })
        .setup(|app| {
            let exe_dir = std::env::current_exe()?
                .parent()
                .expect("executable has a parent dir")
                .to_path_buf();
            let server = exe_dir.join(server_binary_name());

            let data_dir = app
                .path()
                .app_data_dir()
                .expect("app data dir available");
            std::fs::create_dir_all(&data_dir).ok();
            std::fs::create_dir_all(data_dir.join("models")).ok();

            if server.exists() {
                let mut cmd = Command::new(&server);
                cmd.env("PORT", SERVER_PORT.to_string())
                    .env("NEXTGENUP_DATA", &data_dir)
                    // The desktop backend must never listen on the network;
                    // LAN serving is a web-mode (run-from-source) feature.
                    .env("NEXTGENUP_HOST", "127.0.0.1")
                    // Lets the engine save results to the user's folder and
                    // clean leftovers; web mode never sets this.
                    .env("NEXTGENUP_DESKTOP", "1")
                    .current_dir(&data_dir);
                #[cfg(unix)]
                {
                    use std::os::unix::process::CommandExt;
                    cmd.process_group(0);
                }
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                    cmd.creation_flags(CREATE_NO_WINDOW);
                }
                match cmd.spawn() {
                    Ok(child) => {
                        app.manage(ServerChild(Mutex::new(Some(child))));
                    }
                    Err(e) => eprintln!("failed to start server sidecar: {e}"),
                }
            } else {
                // Dev fallback: assume `python app.py` is running separately.
                eprintln!("server sidecar not found at {server:?}; expecting a dev server");
            }

            spawn_update_fallback(app.handle().clone());
            spawn_keep_awake();
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building NextGenUp")
        .run(|app, event| match event {
            // Cmd+Q / explicit quit while a job runs (closing the window is
            // handled above; an exit the app asked for itself has a code)
            tauri::RunEvent::ExitRequested { code, api, .. } => {
                if code.is_none() && hold_close_if_busy(app) {
                    api.prevent_exit();
                }
            }
            tauri::RunEvent::Exit => {
                if let Some(state) = app.try_state::<ServerChild>() {
                    if let Some(mut child) = state.0.lock().unwrap().take() {
                        kill_server_tree(&mut child);
                    }
                }
                // Copies of the user's uploads and extracted video frames are
                // useless once the app is closed; do not leave them behind.
                if let Ok(data_dir) = app.path().app_data_dir() {
                    for sub in ["uploads", "frames"] {
                        let _ = std::fs::remove_dir_all(data_dir.join(sub));
                    }
                }
            }
            _ => {}
        });
}
