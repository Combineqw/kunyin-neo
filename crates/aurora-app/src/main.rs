//! KUNYIN Neo Pure Rust Native Desktop Binary Entrypoint.
//!
//! 100% Pure Rust Native Client (Zero Electron / Zero WebView / Zero Node.js)

use aurora_app::{KunyinApp, ThemeMode};
use std::env;
use std::ffi::{OsStr, OsString};
use std::path::PathBuf;

#[derive(Debug, Default, PartialEq, Eq)]
struct LaunchOptions {
    show_version: bool,
    self_check: bool,
    audio_info: bool,
    light_theme: bool,
    audio_file: Option<PathBuf>,
}

fn parse_launch_args(args: impl IntoIterator<Item = OsString>) -> LaunchOptions {
    let mut options = LaunchOptions::default();
    for arg in args {
        match arg.as_os_str() {
            value if value == OsStr::new("--version") || value == OsStr::new("-v") => {
                options.show_version = true;
            }
            value if value == OsStr::new("--self-check") => options.self_check = true,
            value if value == OsStr::new("--audio-info") => options.audio_info = true,
            value if value == OsStr::new("--light") => options.light_theme = true,
            value if value.to_str().is_some_and(|value| value.starts_with('-')) => {}
            _ if options.audio_file.is_none() => options.audio_file = Some(PathBuf::from(arg)),
            _ => {}
        }
    }
    options
}

fn main() {
    let options = parse_launch_args(env::args_os().skip(1));

    if options.show_version {
        println!("kunyin-desktop (pure rust native) v{}", env!("CARGO_PKG_VERSION"));
        println!("Architecture: x86_64-pc-windows-msvc");
        println!("Audio Engine: Symphonia + WASAPI Exclusive / Shared Direct");
        println!("GUI System: Apple HIG Pure Rust Native (Zero WebView)");
        return;
    }

    if options.self_check {
        let mut app = KunyinApp::new();
        match app.run_self_check() {
            Ok(diag) => {
                println!("{}", serde_json::to_string_pretty(&diag).unwrap());
                std::process::exit(0);
            }
            Err(err) => {
                eprintln!("Self check failed: {err}");
                std::process::exit(1);
            }
        }
    }

    if options.audio_info {
        println!("Querying audio backend capabilities...");
        let caps = aurora_audio::probe_capabilities();
        println!("{}", serde_json::to_string_pretty(&caps).unwrap());
        return;
    }

    println!("Starting KUNYIN Neo Pure Rust Native Desktop Client v{}...", env!("CARGO_PKG_VERSION"));
    let mut app = match KunyinApp::try_new() {
        Ok(app) => app,
        Err(error) => {
            eprintln!("Failed to initialize local library: {error}");
            std::process::exit(1);
        }
    };
    if options.light_theme {
        app.theme = aurora_app::AppleTheme::new(ThemeMode::Light);
    }
    if let Some(path) = options.audio_file {
        if let Err(error) = app.open_audio_file(&path) {
            eprintln!("Unable to open requested audio file: {error}");
        }
    }
    println!("Theme initialized: {:?}", app.theme.mode);
    println!("Ready. Launching 100% pure Rust desktop window...");

    if let Err(err) = aurora_app::window::win32::run_desktop_window(app) {
        eprintln!("Failed to run native desktop window: {err}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launch_args_preserve_audio_paths_with_spaces_and_flags() {
        let options = parse_launch_args([
            OsString::from("--light"),
            OsString::from(r"C:\Users\Music Files\track.flac"),
        ]);

        assert!(options.light_theme);
        assert_eq!(
            options.audio_file,
            Some(PathBuf::from(r"C:\Users\Music Files\track.flac"))
        );
    }

    #[test]
    fn launch_args_keep_existing_diagnostic_modes() {
        let options = parse_launch_args([
            OsString::from("--version"),
            OsString::from("--self-check"),
            OsString::from("--audio-info"),
        ]);

        assert!(options.show_version);
        assert!(options.self_check);
        assert!(options.audio_info);
        assert_eq!(options.audio_file, None);
    }

    #[test]
    fn launch_args_retain_non_unicode_file_paths() {
        #[cfg(unix)]
        let path = {
            use std::os::unix::ffi::OsStringExt;
            OsString::from_vec(vec![b'/', b't', b'm', b'p', b'/', 0xff])
        };
        #[cfg(windows)]
        let path = {
            use std::os::windows::ffi::OsStringExt;
            OsString::from_wide(&[b'C' as u16, b':' as u16, b'\\' as u16, 0xd800])
        };

        let options = parse_launch_args([path.clone()]);
        assert_eq!(options.audio_file, Some(PathBuf::from(path)));
    }
}
