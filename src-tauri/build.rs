fn main() {
    // Commands the app's page may call. The page is served by the local
    // engine, which Tauri treats as a remote origin, so each command also
    // has to be allowed in capabilities/remote.json.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "update_check",
            "update_install",
            "update_progress",
        ]),
    ))
    .expect("failed to run tauri-build");
}
