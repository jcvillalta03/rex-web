// A desktop window for rex-web. It starts server.js inside WSL (or directly, on macOS and Linux),
// waits for the URL it prints, and shows that page. Closing the window closes the relay's stdin,
// and server.js exits on that.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use tauri::{Manager, RunEvent, Url};

struct Relay(Mutex<Option<Child>>);

// A login, interactive shell so `node` and `rex` are on PATH however they were installed (nvm, ~/.local/bin).
const START: &str = r#"exec "${SHELL:-$(getent passwd "$(id -un)" | cut -d: -f7)}" -lic 'exec node server.js --app'"#;

fn relay(dir: &Path) -> Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let dir = dir.to_string_lossy();
        let mut cmd = Command::new("wsl.exe");
        // --cd takes a Windows path and translates it, so WSL runs the copy of server.js that ships with the app.
        cmd.args(["--cd", dir.trim_start_matches(r"\\?\"), "--exec", "sh", "-c", START]);
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console window flashing up
        cmd
    }
    #[cfg(not(windows))]
    {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", START]).current_dir(dir);
        cmd
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            let dir = app.path().resource_dir()?.join("app");
            let mut child = relay(&dir)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|e| format!("couldn't start the Rex relay: {e}"))?;
            let stdout = child.stdout.take().unwrap();
            let mut stderr = child.stderr.take().unwrap();
            app.manage(Relay(Mutex::new(Some(child))));

            // Keep the relay's errors to show if it stops.
            let errors = Arc::new(Mutex::new(String::new()));
            let errors_in = errors.clone();
            std::thread::spawn(move || {
                let mut buf = [0u8; 4096];
                while let Ok(n) = stderr.read(&mut buf) {
                    if n == 0 { break; }
                    errors_in.lock().unwrap().push_str(&String::from_utf8_lossy(&buf[..n]));
                }
            });

            let window = app.get_webview_window("main").unwrap();
            let splash = window.url()?;
            std::thread::spawn(move || {
                // Shell startup files can print other lines first; only the URL line matters.
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    if let Some(url) = line.strip_prefix("open ").and_then(|u| Url::parse(u).ok()) {
                        let _ = window.navigate(url);
                    }
                }
                std::thread::sleep(std::time::Duration::from_millis(200)); // let the stderr thread finish
                let text = errors.lock().unwrap().clone();
                let text = if text.trim().is_empty() { "The relay exited without an error message.".into() } else { text };
                let tail: String = text.chars().rev().take(2000).collect::<Vec<_>>().into_iter().rev().collect();
                let mut page = splash.clone();
                page.set_fragment(Some(&tail));
                let _ = window.navigate(page);
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the Rex window")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                if let Some(mut child) = app.state::<Relay>().0.lock().unwrap().take() {
                    let _ = child.kill();
                }
            }
        });
}
