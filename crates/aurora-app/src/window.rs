//! Windows Native Desktop Window & GDI Renderer for KUNYIN Neo.
//!
//! 100% Pure Rust Native Win32 Desktop Window:
//! - Direct Win32 Event Loop (GetMessageW / DispatchMessageW)
//! - Double-Buffered GDI Surface for flicker-free 60 FPS presentation
//! - Apple HIG 4-zone Desktop Layout: Sidebar, Toolbar, Main Song List, Bottom PlayerBar
//! - Interactive Route Navigation, 44pt Tactile Play/Pause button, scrubbing timeline timer

#[cfg(windows)]
pub mod win32 {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStringExt;
    use std::ptr::{null, null_mut};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;
    use std::thread;
    use std::path::PathBuf;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows_sys::Win32::Graphics::Gdi::{
        BeginPaint, BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, CreateFontW,
        CreateSolidBrush, DeleteDC, DeleteObject, DrawTextW, EndPaint, FillRect,
        InvalidateRect, RoundRect, SelectObject, SetBkMode, SetTextColor,
        UpdateWindow, DT_CENTER, DT_LEFT, DT_NOPREFIX, DT_SINGLELINE, DT_VCENTER,
        HBRUSH, HDC, HGDIOBJ, PAINTSTRUCT, SRCCOPY, TRANSPARENT,
    };
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, GetClipboardData, OpenClipboard,
    };
    use windows_sys::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};
    use windows_sys::Win32::System::Ole::CF_UNICODETEXT;
    use windows_sys::Win32::System::Com::{
        CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED,
    };
    use windows_sys::Win32::UI::Controls::Dialogs::{GetOpenFileNameW, OPENFILENAMEW};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, SetFocus};
    use windows_sys::Win32::UI::Shell::{
        SHBrowseForFolderW, SHGetPathFromIDListEx, BROWSEINFOW, BIF_NEWDIALOGSTYLE,
        BIF_RETURNONLYFSDIRS,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DispatchMessageW, GetClientRect, GetMessageW, PostMessageW,
        KillTimer, LoadCursorW, MessageBoxW, PostQuitMessage, RegisterClassW, SetTimer, ShowWindow,
        TranslateMessage, CS_HREDRAW, CS_VREDRAW, CW_USEDEFAULT, IDC_ARROW, MSG,
        MB_ICONERROR, MB_OK, SW_SHOW, WM_CHAR, WM_DESTROY, WM_ERASEBKGND, WM_KEYDOWN,
        WM_KILLFOCUS, WM_LBUTTONDOWN, WM_MOUSEWHEEL, WM_PAINT, WM_SIZE, WM_TIMER,
        WNDCLASSW, WS_EX_APPWINDOW,
        WS_OVERLAPPEDWINDOW, WS_VISIBLE,
    };

    use crate::components::{EqPreset, LibraryCategoryTab, LibraryStats, PlayerBarView, SearchSourceTab, FREQUENCIES};
    use crate::state::{AppRoute, WindowDisplayMode};
    use crate::KunyinApp;

    const DT_RIGHT: u32 = 2;

    #[inline(always)]
    const fn rgb(r: u8, g: u8, b: u8) -> u32 {
        (r as u32) | ((g as u32) << 8) | ((b as u32) << 16)
    }

    static APP_INSTANCE: Mutex<Option<KunyinApp>> = Mutex::new(None);
    static PENDING_DIRECTORY_SCAN: Mutex<Option<Result<aurora_core::scan::ScanResult, String>>> =
        Mutex::new(None);
    static DIRECTORY_SCAN_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
    struct KgSearchCompletion {
        generation: u64,
        query: String,
        result: Result<crate::provider_search::KgSearchResponse, String>,
    }
    static PENDING_KG_SEARCHES: Mutex<Vec<KgSearchCompletion>> = Mutex::new(Vec::new());
    struct KwSearchCompletion {
        generation: u64,
        query: String,
        result: Result<crate::provider_search::KwSearchResponse, String>,
    }
    static PENDING_KW_SEARCHES: Mutex<Vec<KwSearchCompletion>> = Mutex::new(Vec::new());
    struct QqSearchCompletion {
        generation: u64,
        query: String,
        result: Result<crate::provider_qq::QqSearchResponse, String>,
    }
    static PENDING_QQ_SEARCHES: Mutex<Vec<QqSearchCompletion>> = Mutex::new(Vec::new());
    struct WySearchCompletion {
        generation: u64,
        query: String,
        result: Result<crate::provider_wy::WySearchResponse, String>,
    }
    static PENDING_WY_SEARCHES: Mutex<Vec<WySearchCompletion>> = Mutex::new(Vec::new());
    enum KgPlaybackEvent {
        Started {
            generation: u64,
            result_id: String,
            audio: crate::remote_audio::StreamingAudio,
        },
        Finished {
            generation: u64,
            result_id: String,
            result: Result<(), String>,
        },
    }

    impl KgPlaybackEvent {
        fn generation(&self) -> u64 {
            match self {
                Self::Started { generation, .. } | Self::Finished { generation, .. } => *generation,
            }
        }
    }

    static PENDING_KG_PLAYBACKS: Mutex<Vec<KgPlaybackEvent>> = Mutex::new(Vec::new());

    enum KwPlaybackEvent {
        Started {
            generation: u64,
            result_id: String,
            audio: crate::remote_audio::StreamingAudio,
        },
        Finished {
            generation: u64,
            result_id: String,
            result: Result<(), String>,
        },
    }

    impl KwPlaybackEvent {
        fn generation(&self) -> u64 {
            match self {
                Self::Started { generation, .. } | Self::Finished { generation, .. } => *generation,
            }
        }
    }

    static PENDING_KW_PLAYBACKS: Mutex<Vec<KwPlaybackEvent>> = Mutex::new(Vec::new());

    enum QqPlaybackEvent {
        Started {
            generation: u64,
            result_id: String,
            audio: crate::remote_audio::StreamingAudio,
        },
        Finished {
            generation: u64,
            result_id: String,
            result: Result<(), String>,
        },
    }

    impl QqPlaybackEvent {
        fn generation(&self) -> u64 {
            match self {
                Self::Started { generation, .. } | Self::Finished { generation, .. } => *generation,
            }
        }
    }

    static PENDING_QQ_PLAYBACKS: Mutex<Vec<QqPlaybackEvent>> = Mutex::new(Vec::new());

    enum WyPlaybackEvent {
        Started {
            generation: u64,
            result_id: String,
            audio: crate::remote_audio::StreamingAudio,
        },
        Finished {
            generation: u64,
            result_id: String,
            result: Result<(), String>,
        },
    }

    impl WyPlaybackEvent {
        fn generation(&self) -> u64 {
            match self {
                Self::Started { generation, .. } | Self::Finished { generation, .. } => *generation,
            }
        }
    }

    static PENDING_WY_PLAYBACKS: Mutex<Vec<WyPlaybackEvent>> = Mutex::new(Vec::new());
    static PENDING_AUTHST_RESULTS: Mutex<Vec<Result<(), String>>> = Mutex::new(Vec::new());

    fn kg_search_total_rect(width: i32) -> RECT {
        RECT {
            left: 730,
            top: 108,
            right: width - 40,
            bottom: 138,
        }
    }

    const TIMER_ID_PLAYBACK: usize = 1001;
    const TIMER_ID_KG_SEARCH: usize = 1002;
    const TIMER_ID_KW_SEARCH: usize = 1003;
    const TIMER_ID_QQ_SEARCH: usize = 1004;
    const TIMER_ID_WY_SEARCH: usize = 1005;
    const WM_APP_DIRECTORY_SCAN_COMPLETE: u32 = 0x8001;
    const WM_APP_KG_SEARCH_COMPLETE: u32 = 0x8002;
    const WM_APP_KG_PLAYBACK_COMPLETE: u32 = 0x8003;
    const WM_APP_KW_SEARCH_COMPLETE: u32 = 0x8004;
    const WM_APP_KW_PLAYBACK_COMPLETE: u32 = 0x8005;
    const WM_APP_AUTHST_COMPLETE: u32 = 0x8006;
    const WM_APP_QQ_SEARCH_COMPLETE: u32 = 0x8007;
    const WM_APP_WY_SEARCH_COMPLETE: u32 = 0x8008;
    const WM_APP_QQ_PLAYBACK_COMPLETE: u32 = 0x8009;
    const WM_APP_WY_PLAYBACK_COMPLETE: u32 = 0x800A;
    const WM_APP_OPEN_SOURCE_MANAGER: u32 = 0x800B;
    const MAX_SEARCH_PASTE_UNITS: usize = 16 * 1024;

    struct ClipboardGuard;

    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            unsafe { CloseClipboard() };
        }
    }

    struct ClipboardMemoryGuard(windows_sys::Win32::Foundation::HGLOBAL);

    impl Drop for ClipboardMemoryGuard {
        fn drop(&mut self) {
            unsafe { GlobalUnlock(self.0) };
        }
    }

    unsafe fn read_clipboard_search_text(hwnd: HWND) -> Option<Vec<u16>> {
        if OpenClipboard(hwnd) == 0 {
            return None;
        }
        let _clipboard = ClipboardGuard;
        let handle = GetClipboardData(CF_UNICODETEXT as u32);
        if handle.is_null() {
            return None;
        }

        let global_handle = handle as windows_sys::Win32::Foundation::HGLOBAL;
        let byte_len = GlobalSize(global_handle);
        if byte_len < std::mem::size_of::<u16>() {
            return None;
        }
        let data = GlobalLock(global_handle).cast::<u16>();
        if data.is_null() {
            return None;
        }
        let _memory = ClipboardMemoryGuard(global_handle);
        let unit_len = (byte_len / std::mem::size_of::<u16>()).min(MAX_SEARCH_PASTE_UNITS);
        let units = std::slice::from_raw_parts(data, unit_len);
        let end = units.iter().position(|unit| *unit == 0).unwrap_or(units.len());
        Some(units[..end].to_vec())
    }

    // Helper: Wide string conversion
    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    // Window Procedure
    unsafe extern "system" fn wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_ERASEBKGND => 1, // Avoid flicker; we handle entire background in double buffer
            WM_PAINT => {
                let mut ps: PAINTSTRUCT = std::mem::zeroed();
                let hdc = BeginPaint(hwnd, &mut ps);
                paint_window(hwnd, hdc);
                EndPaint(hwnd, &ps);
                0
            }
            WM_SIZE => {
                if let Ok(mut guard) = APP_INSTANCE.lock() {
                    if let Some(app) = guard.as_mut() {
                        let mut rect: RECT = std::mem::zeroed();
                        GetClientRect(hwnd, &mut rect);
                        app.state.scroll_search(0, crate::state::AppState::search_visible_rows(rect.bottom));
                    }
                }
                InvalidateRect(hwnd, null(), 0);
                0
            }
            WM_TIMER => {
                if wparam == TIMER_ID_KG_SEARCH {
                    KillTimer(hwnd, TIMER_ID_KG_SEARCH);
                    start_kg_search(hwnd);
                    return 0;
                }
                if wparam == TIMER_ID_KW_SEARCH {
                    KillTimer(hwnd, TIMER_ID_KW_SEARCH);
                    start_kw_search(hwnd);
                    return 0;
                }
                if wparam == TIMER_ID_QQ_SEARCH {
                    KillTimer(hwnd, TIMER_ID_QQ_SEARCH);
                    start_qq_search(hwnd);
                    return 0;
                }
                if wparam == TIMER_ID_WY_SEARCH {
                    KillTimer(hwnd, TIMER_ID_WY_SEARCH);
                    start_wy_search(hwnd);
                    return 0;
                }
                if wparam == TIMER_ID_PLAYBACK {
                    if let Ok(mut guard) = APP_INSTANCE.lock() {
                        if let Some(app) = guard.as_mut() {
                            if app.state.snapshot().status == aurora_player::PlaybackStatus::Playing {
                                app.state.tick(100);

                                if app.state.desktop_lyric_visible {
                                    let active = app.state.active_lyric.as_ref();
                                    let appearance = aurora_core::lyrics::compute_desktop_lyric_appearance(
                                        app.state.desktop_lyric_opacity as f64,
                                        100.0,
                                        600,
                                        0.72,
                                        2,
                                    );
                                    let frame = aurora_core::lyrics::render_desktop_lyric_frame(
                                        active.map(|line| line.text.as_str()).unwrap_or_default(),
                                        active.and_then(|line| line.next_text.as_deref()),
                                        active.map(|line| line.progress).unwrap_or(0.0),
                                        "#E8C083",
                                        "#8E8E93",
                                        &appearance,
                                        24,
                                        true,
                                    );
                                    crate::desktop_lyric_window::win32::refresh_desktop_lyric(frame);
                                }

                                InvalidateRect(hwnd, null(), 0);
                            }
                        }
                    }
                }
                0
            }
            WM_APP_DIRECTORY_SCAN_COMPLETE => {
                finish_directory_scan(hwnd);
                0
            }
            WM_APP_KG_SEARCH_COMPLETE => {
                finish_kg_search(hwnd, wparam as u64);
                0
            }
            WM_APP_KW_SEARCH_COMPLETE => {
                finish_kw_search(hwnd, wparam as u64);
                0
            }
            WM_APP_KG_PLAYBACK_COMPLETE => {
                finish_kg_playback(hwnd, wparam as u64);
                0
            }
            WM_APP_KW_PLAYBACK_COMPLETE => {
                finish_kw_playback(hwnd, wparam as u64);
                0
            }
            WM_APP_AUTHST_COMPLETE => {
                finish_authst_validation(hwnd);
                0
            }
            WM_APP_QQ_SEARCH_COMPLETE => {
                finish_qq_search(hwnd, wparam as u64);
                0
            }
            WM_APP_WY_SEARCH_COMPLETE => {
                finish_wy_search(hwnd, wparam as u64);
                0
            }
            WM_APP_QQ_PLAYBACK_COMPLETE => {
                finish_qq_playback(hwnd, wparam as u64);
                0
            }
            WM_APP_WY_PLAYBACK_COMPLETE => {
                finish_wy_playback(hwnd, wparam as u64);
                0
            }
            WM_APP_OPEN_SOURCE_MANAGER => {
                // Creating an owned window sends focus messages synchronously.
                // Open outside APP_INSTANCE's lock so WM_KILLFOCUS can reenter.
                if let Err(error) = crate::source_window::open(hwnd) {
                    if let Ok(mut guard) = APP_INSTANCE.lock() {
                        if let Some(app) = guard.as_mut() { app.state.playback_error = Some(error); }
                    }
                    InvalidateRect(hwnd, null(), 0);
                }
                0
            }
            WM_KEYDOWN => {
                let mut handled_authst_key = false;
                let mut authst_candidate = None;
                let mut handled_search_key = false;
                let mut search_has_focus = false;
                let ctrl_pressed = GetAsyncKeyState(0x11) < 0;
                if let Ok(mut guard) = APP_INSTANCE.lock() {
                    if let Some(app) = guard.as_mut() {
                        if app.state.authst_input_focused {
                            handled_authst_key = true;
                            match wparam {
                                0x08 => app.state.backspace_authst(),
                                0x0D => {
                                    authst_candidate = app.state.begin_authst_validation();
                                }
                                0x1B => app.state.clear_authst_input(),
                                0x56 if ctrl_pressed => {
                                    if let Some(mut text) = read_clipboard_search_text(hwnd) {
                                        app.state.append_authst_clipboard_utf16(&mut text);
                                    }
                                }
                                _ => {}
                            }
                        } else if app.state.search_focused {
                            search_has_focus = true;
                            match wparam {
                                0x08 => app.state.backspace_search(),
                                0x0D => {
                                    let query = app.state.search_query.clone();
                                    app.state.search(&query);
                                }
                                0x1B => app.state.set_search_focused(false),
                                0x56 if ctrl_pressed => {
                                    if let Some(text) = read_clipboard_search_text(hwnd) {
                                        app.state.append_search_clipboard_utf16(&text);
                                    }
                                }
                                _ => {}
                            }
                            handled_search_key = matches!(wparam, 0x08 | 0x0D | 0x1B)
                                || (wparam == 0x56 && ctrl_pressed);
                        }
                    }
                }
                if handled_authst_key {
                    if let Some(candidate) = authst_candidate {
                        if let Err(error) = start_authst_validation(hwnd, candidate) {
                            if let Ok(mut guard) = APP_INSTANCE.lock() {
                                if let Some(app) = guard.as_mut() {
                                    app.state.finish_authst_validation(Err(error));
                                }
                            }
                        }
                    }
                    InvalidateRect(hwnd, null(), 0);
                    return 0;
                }
                if handled_search_key {
                    queue_kg_search(hwnd, false);
                    queue_kw_search(hwnd, false);
                    queue_qq_search(hwnd, false);
                    queue_wy_search(hwnd, false);
                    InvalidateRect(hwnd, null(), 0);
                    return 0;
                }
                if search_has_focus && wparam == 0x20 {
                    return 0;
                }

                // Space = Play/Pause
                if wparam == 0x20 {
                    if let Ok(mut guard) = APP_INSTANCE.lock() {
                        if let Some(app) = guard.as_mut() {
                            app.state.toggle_play_pause();
                            InvalidateRect(hwnd, null(), 0);
                        }
                    }
                } else if wparam == 0x4f && GetAsyncKeyState(0x11) < 0 {
                    open_local_audio(hwnd);
                }
                0
            }
            WM_CHAR => {
                if let Ok(mut guard) = APP_INSTANCE.lock() {
                    if let Some(app) = guard.as_mut() {
                        if app.state.authst_input_focused {
                            app.state.append_authst_utf16_unit(wparam as u16);
                            InvalidateRect(hwnd, null(), 0);
                            return 0;
                        } else if app.state.search_focused {
                            app.state.append_search_utf16_unit(wparam as u16);
                            InvalidateRect(hwnd, null(), 0);
                        }
                    }
                }
                queue_kg_search(hwnd, false);
                queue_kw_search(hwnd, false);
                queue_qq_search(hwnd, false);
                queue_wy_search(hwnd, false);
                0
            }
            WM_KILLFOCUS => {
                if let Ok(mut guard) = APP_INSTANCE.lock() {
                    if let Some(app) = guard.as_mut() {
                        app.state.set_search_focused(false);
                        app.state.authst_input_focused = false;
                    }
                }
                InvalidateRect(hwnd, null(), 0);
                0
            }
            WM_MOUSEWHEEL => {
                let delta = ((wparam >> 16) as u16) as i16;
                if delta != 0 {
                    if let Ok(mut guard) = APP_INSTANCE.lock() {
                        if let Some(app) = guard.as_mut() {
                            if matches!(&app.state.current_route, AppRoute::Library) {
                                let mut rect: RECT = std::mem::zeroed();
                                GetClientRect(hwnd, &mut rect);
                                let available_rows = (rect.bottom - 80 - (195 + 28)).max(0) as usize;
                                let visible_rows = (available_rows / 48).max(1);
                                let step = (visible_rows / 2).max(1) as isize;
                                app.state.scroll_library(if delta > 0 { -step } else { step }, visible_rows);
                                InvalidateRect(hwnd, null(), 0);
                            } else if matches!(&app.state.current_route, AppRoute::Search) {
                                let mut rect: RECT = std::mem::zeroed();
                                GetClientRect(hwnd, &mut rect);
                                let visible_rows = crate::state::AppState::search_visible_rows(rect.bottom);
                                let step = (visible_rows / 2).max(1) as isize;
                                app.state.scroll_search(if delta > 0 { -step } else { step }, visible_rows);
                                InvalidateRect(hwnd, null(), 0);
                            }
                        }
                    }
                }
                0
            }
            WM_LBUTTONDOWN => {
                let x = (lparam & 0xFFFF) as i32;
                let y = ((lparam >> 16) & 0xFFFF) as i32;
                handle_click(hwnd, x, y);
                0
            }
            WM_DESTROY => {
                KillTimer(hwnd, TIMER_ID_PLAYBACK);
                KillTimer(hwnd, TIMER_ID_KG_SEARCH);
                KillTimer(hwnd, TIMER_ID_KW_SEARCH);
                KillTimer(hwnd, TIMER_ID_QQ_SEARCH);
                KillTimer(hwnd, TIMER_ID_WY_SEARCH);
                if let Ok(mut pending) = PENDING_KG_SEARCHES.lock() {
                    pending.clear();
                }
                if let Ok(mut pending) = PENDING_KG_PLAYBACKS.lock() {
                    pending.clear();
                }
                if let Ok(mut pending) = PENDING_KW_PLAYBACKS.lock() {
                    pending.clear();
                }
                if let Ok(mut pending) = PENDING_QQ_SEARCHES.lock() {
                    pending.clear();
                }
                if let Ok(mut pending) = PENDING_WY_SEARCHES.lock() {
                    pending.clear();
                }
                if let Ok(mut pending) = PENDING_QQ_PLAYBACKS.lock() {
                    pending.clear();
                }
                if let Ok(mut pending) = PENDING_WY_PLAYBACKS.lock() {
                    pending.clear();
                }
                if let Ok(mut pending) = PENDING_AUTHST_RESULTS.lock() {
                    pending.clear();
                }
                if let Ok(mut guard) = APP_INSTANCE.lock() {
                    if let Some(app) = guard.as_mut() {
                        app.state.shutdown_playback();
                        app.state.clear_authst_input();
                    }
                }
                PostQuitMessage(0);
                0
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    unsafe fn show_playback_error(hwnd: HWND, error: &str) {
        show_message(hwnd, "无法播放本地音频", error, MB_OK | MB_ICONERROR);
    }

    unsafe fn show_message(hwnd: HWND, title: &str, message: &str, flags: u32) {
        let title = to_wide(title);
        let message = to_wide(message);
        MessageBoxW(hwnd, message.as_ptr(), title.as_ptr(), flags);
    }

    struct ComApartmentGuard;

    impl Drop for ComApartmentGuard {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }

    unsafe fn choose_local_directory(hwnd: HWND) -> Result<Option<PathBuf>, String> {
        let initialized = CoInitializeEx(null(), COINIT_APARTMENTTHREADED as u32);
        if initialized < 0 {
            return Err(format!(
                "无法初始化 Windows 文件夹选择器 (HRESULT 0x{:08X})",
                initialized as u32
            ));
        }
        let _com_apartment = ComApartmentGuard;

        let title = to_wide("选择音乐目录");
        let mut display_name = [0u16; 260];
        let browse_info = BROWSEINFOW {
            hwndOwner: hwnd,
            pszDisplayName: display_name.as_mut_ptr(),
            lpszTitle: title.as_ptr(),
            ulFlags: BIF_RETURNONLYFSDIRS | BIF_NEWDIALOGSTYLE,
            ..Default::default()
        };
        let item = SHBrowseForFolderW(&browse_info);
        if item.is_null() {
            return Ok(None);
        }

        let mut path = [0u16; 32_768];
        let found = SHGetPathFromIDListEx(item, path.as_mut_ptr(), path.len() as u32, 0);
        CoTaskMemFree(item as *const c_void);
        if found == 0 {
            return Err("Windows 无法读取所选目录路径".to_string());
        }
        let end = path.iter().position(|unit| *unit == 0).unwrap_or(path.len());
        Ok(Some(PathBuf::from(std::ffi::OsString::from_wide(&path[..end]))))
    }

    unsafe fn start_local_directory_scan(hwnd: HWND) {
        if DIRECTORY_SCAN_IN_PROGRESS.load(Ordering::Acquire) {
            show_message(hwnd, "曲库扫描中", "请等待当前目录扫描完成。", MB_OK);
            return;
        }
        let path = match choose_local_directory(hwnd) {
            Ok(Some(path)) => path,
            Ok(None) => return,
            Err(error) => {
                show_message(hwnd, "无法选择音乐目录", &error, MB_OK | MB_ICONERROR);
                return;
            }
        };
        if DIRECTORY_SCAN_IN_PROGRESS
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            show_message(hwnd, "曲库扫描中", "请等待当前目录扫描完成。", MB_OK);
            return;
        }

        let window_handle = hwnd as isize;
        let worker = thread::Builder::new()
            .name("library-directory-scan".to_string())
            .spawn(move || {
                let result = aurora_core::scan::scan_dir(&path)
                    .map_err(|error| error.to_string());
                let stored = PENDING_DIRECTORY_SCAN
                    .lock()
                    .map(|mut pending| *pending = Some(result))
                    .is_ok();
                if !stored {
                    DIRECTORY_SCAN_IN_PROGRESS.store(false, Ordering::Release);
                    return;
                }
                if unsafe {
                    PostMessageW(
                        window_handle as HWND,
                        WM_APP_DIRECTORY_SCAN_COMPLETE,
                        0,
                        0,
                    )
                } == 0
                {
                    if let Ok(mut pending) = PENDING_DIRECTORY_SCAN.lock() {
                        pending.take();
                    }
                    DIRECTORY_SCAN_IN_PROGRESS.store(false, Ordering::Release);
                }
            });
        if let Err(error) = worker {
            DIRECTORY_SCAN_IN_PROGRESS.store(false, Ordering::Release);
            show_message(
                hwnd,
                "无法启动曲库扫描",
                &error.to_string(),
                MB_OK | MB_ICONERROR,
            );
        } else {
            InvalidateRect(hwnd, null(), 0);
        }
    }

    unsafe fn finish_directory_scan(hwnd: HWND) {
        let result = PENDING_DIRECTORY_SCAN
            .lock()
            .ok()
            .and_then(|mut pending| pending.take());
        DIRECTORY_SCAN_IN_PROGRESS.store(false, Ordering::Release);

        let message = match result {
            Some(Ok(scan)) => {
                let imported = APP_INSTANCE
                    .lock()
                    .ok()
                    .and_then(|mut guard| {
                        guard
                            .as_mut()
                            .map(|app| app.state.import_scanned_directory(scan))
                    })
                    .unwrap_or_else(|| Err("原生曲库状态当前不可用".to_string()));
                match imported {
                    Ok(summary) => format!(
                        "扫描完成：{} 首音频，跳过非音频 {} 个，标签回退 {} 首，遍历错误 {} 个。",
                        summary.tracks,
                        summary.skipped_non_audio,
                        summary.parse_failed,
                        summary.walk_errors,
                    ),
                    Err(error) => {
                        show_message(hwnd, "曲库导入失败", &error, MB_OK | MB_ICONERROR);
                        let _ = InvalidateRect(hwnd, null(), 0);
                        return;
                    }
                }
            }
            Some(Err(error)) => {
                show_message(hwnd, "曲库扫描失败", &error, MB_OK | MB_ICONERROR);
                let _ = InvalidateRect(hwnd, null(), 0);
                return;
            }
            None => {
                show_message(
                    hwnd,
                    "曲库扫描失败",
                    "扫描结果不可用，请重试。",
                    MB_OK | MB_ICONERROR,
                );
                let _ = InvalidateRect(hwnd, null(), 0);
                return;
            }
        };
        let title = if message.starts_with("扫描完成") {
            "曲库扫描完成"
        } else {
            "曲库扫描"
        };
        show_message(hwnd, title, &message, MB_OK);
        let _ = InvalidateRect(hwnd, null(), 0);
    }

    unsafe fn queue_kg_search(hwnd: HWND, allow_unfocused: bool) {
        let should_queue = APP_INSTANCE.lock().ok().and_then(|guard| {
            guard.as_ref().map(|app| {
                matches!(&app.state.current_route, AppRoute::Search)
                    && app.state.search_source_tab == SearchSourceTab::Kg
                    && (allow_unfocused || app.state.search_focused)
            })
        }).unwrap_or(false);
        if should_queue {
            KillTimer(hwnd, TIMER_ID_KG_SEARCH);
            SetTimer(hwnd, TIMER_ID_KG_SEARCH, 300, None);
        } else if !allow_unfocused {
            KillTimer(hwnd, TIMER_ID_KG_SEARCH);
        }
    }

    unsafe fn queue_kw_search(hwnd: HWND, allow_unfocused: bool) {
        let should_queue = APP_INSTANCE
            .lock()
            .ok()
            .and_then(|guard| {
                guard.as_ref().map(|app| {
                    matches!(&app.state.current_route, AppRoute::Search)
                        && app.state.search_source_tab == SearchSourceTab::Kw
                        && (allow_unfocused || app.state.search_focused)
                })
            })
            .unwrap_or(false);
        if should_queue {
            KillTimer(hwnd, TIMER_ID_KW_SEARCH);
            SetTimer(hwnd, TIMER_ID_KW_SEARCH, 300, None);
        } else if !allow_unfocused {
            KillTimer(hwnd, TIMER_ID_KW_SEARCH);
        }
    }

    unsafe fn queue_qq_search(hwnd: HWND, allow_unfocused: bool) {
        let should_queue = APP_INSTANCE
            .lock()
            .ok()
            .and_then(|guard| {
                guard.as_ref().map(|app| {
                    matches!(&app.state.current_route, AppRoute::Search)
                        && app.state.search_source_tab == SearchSourceTab::Qq
                        && (allow_unfocused || app.state.search_focused)
                })
            })
            .unwrap_or(false);
        if should_queue {
            KillTimer(hwnd, TIMER_ID_QQ_SEARCH);
            SetTimer(hwnd, TIMER_ID_QQ_SEARCH, 300, None);
        } else if !allow_unfocused {
            KillTimer(hwnd, TIMER_ID_QQ_SEARCH);
        }
    }

    unsafe fn queue_wy_search(hwnd: HWND, allow_unfocused: bool) {
        let should_queue = APP_INSTANCE
            .lock()
            .ok()
            .and_then(|guard| {
                guard.as_ref().map(|app| {
                    matches!(&app.state.current_route, AppRoute::Search)
                        && app.state.search_source_tab == SearchSourceTab::Wy
                        && (allow_unfocused || app.state.search_focused)
                })
            })
            .unwrap_or(false);
        if should_queue {
            KillTimer(hwnd, TIMER_ID_WY_SEARCH);
            SetTimer(hwnd, TIMER_ID_WY_SEARCH, 300, None);
        } else if !allow_unfocused {
            KillTimer(hwnd, TIMER_ID_WY_SEARCH);
        }
    }

    unsafe fn start_kg_search(hwnd: HWND) {
        let request = APP_INSTANCE.lock().ok().and_then(|mut guard| {
            guard.as_mut().and_then(|app| {
                if !matches!(&app.state.current_route, AppRoute::Search) {
                    return None;
                }
                app.state.begin_kg_search()
            })
        });
        let Some((generation, query)) = request else {
            InvalidateRect(hwnd, null(), 0);
            return;
        };
        InvalidateRect(hwnd, null(), 0);

        let window_handle = hwnd as isize;
        let worker_query = query.clone();
        let worker = thread::Builder::new()
            .name("kg-provider-search".to_string())
            .spawn(move || {
                let result = crate::provider_search::search_kg(&worker_query, 0, 30);
                let stored = PENDING_KG_SEARCHES
                    .lock()
                    .map(|mut pending| {
                        pending.push(KgSearchCompletion {
                            generation,
                            query: worker_query,
                            result,
                        });
                    })
                    .is_ok();
                if !stored {
                    return;
                }
                if unsafe {
                    PostMessageW(
                        window_handle as HWND,
                        WM_APP_KG_SEARCH_COMPLETE,
                        generation as usize,
                        0,
                    )
                } == 0
                {
                    if let Ok(mut pending) = PENDING_KG_SEARCHES.lock() {
                        pending.retain(|item| item.generation != generation);
                    }
                }
            });
        if let Err(error) = worker {
            if let Ok(mut guard) = APP_INSTANCE.lock() {
                if let Some(app) = guard.as_mut() {
                    app.state.apply_kg_search_result(
                        generation,
                        &query,
                        Err(format!("无法启动酷狗搜索：{error}")),
                    );
                }
            }
            InvalidateRect(hwnd, null(), 0);
        }
    }

    unsafe fn finish_kg_search(hwnd: HWND, generation: u64) {
        let response = PENDING_KG_SEARCHES
            .lock()
            .ok()
            .and_then(|mut pending| {
                pending
                    .iter()
                    .position(|item| item.generation == generation)
                    .map(|index| pending.remove(index))
            });
        if let Some(completion) = response {
            if let Ok(mut guard) = APP_INSTANCE.lock() {
                if let Some(app) = guard.as_mut() {
                    app.state.apply_kg_search_result(
                        generation,
                        &completion.query,
                        completion.result,
                    );
                }
            }
            InvalidateRect(hwnd, null(), 0);
        }
    }

    unsafe fn start_kw_search(hwnd: HWND) {
        let request = APP_INSTANCE.lock().ok().and_then(|mut guard| {
            guard.as_mut().and_then(|app| {
                if !matches!(&app.state.current_route, AppRoute::Search) {
                    return None;
                }
                app.state.begin_kw_search()
            })
        });
        let Some((generation, query)) = request else {
            InvalidateRect(hwnd, null(), 0);
            return;
        };
        InvalidateRect(hwnd, null(), 0);

        let window_handle = hwnd as isize;
        let worker_query = query.clone();
        let worker = thread::Builder::new()
            .name("kw-provider-search".to_string())
            .spawn(move || {
                let result = crate::provider_search::search_kw(&worker_query, 0, 30);
                let stored = PENDING_KW_SEARCHES
                    .lock()
                    .map(|mut pending| {
                        pending.push(KwSearchCompletion {
                            generation,
                            query: worker_query,
                            result,
                        });
                    })
                    .is_ok();
                if !stored {
                    return;
                }
                if unsafe {
                    PostMessageW(
                        window_handle as HWND,
                        WM_APP_KW_SEARCH_COMPLETE,
                        generation as usize,
                        0,
                    )
                } == 0
                {
                    if let Ok(mut pending) = PENDING_KW_SEARCHES.lock() {
                        pending.retain(|item| item.generation != generation);
                    }
                }
            });
        if let Err(error) = worker {
            if let Ok(mut guard) = APP_INSTANCE.lock() {
                if let Some(app) = guard.as_mut() {
                    app.state.apply_kw_search_result(
                        generation,
                        &query,
                        Err(format!("无法启动酷我搜索：{error}")),
                    );
                }
            }
            InvalidateRect(hwnd, null(), 0);
        }
    }

    unsafe fn finish_kw_search(hwnd: HWND, generation: u64) {
        let response = PENDING_KW_SEARCHES
            .lock()
            .ok()
            .and_then(|mut pending| {
                pending
                    .iter()
                    .position(|item| item.generation == generation)
                    .map(|index| pending.remove(index))
            });
        if let Some(completion) = response {
            if let Ok(mut guard) = APP_INSTANCE.lock() {
                if let Some(app) = guard.as_mut() {
                    app.state.apply_kw_search_result(
                        generation,
                        &completion.query,
                        completion.result,
                    );
                }
            }
            InvalidateRect(hwnd, null(), 0);
        }
    }

    unsafe fn start_qq_search(hwnd: HWND) {
        let request = APP_INSTANCE.lock().ok().and_then(|mut guard| {
            guard.as_mut().and_then(|app| {
                if !matches!(&app.state.current_route, AppRoute::Search) {
                    return None;
                }
                app.state.begin_qq_search()
            })
        });
        let Some((generation, query)) = request else {
            InvalidateRect(hwnd, null(), 0);
            return;
        };
        InvalidateRect(hwnd, null(), 0);

        let window_handle = hwnd as isize;
        let worker_query = query.clone();
        let worker = thread::Builder::new()
            .name("qq-provider-search".to_string())
            .spawn(move || {
                let result = crate::provider_qq::search_qq(&worker_query, 0, 30);
                let stored = PENDING_QQ_SEARCHES
                    .lock()
                    .map(|mut pending| {
                        pending.push(QqSearchCompletion {
                            generation,
                            query: worker_query,
                            result,
                        });
                    })
                    .is_ok();
                if !stored {
                    return;
                }
                if unsafe {
                    PostMessageW(
                        window_handle as HWND,
                        WM_APP_QQ_SEARCH_COMPLETE,
                        generation as usize,
                        0,
                    )
                } == 0
                {
                    if let Ok(mut pending) = PENDING_QQ_SEARCHES.lock() {
                        pending.retain(|item| item.generation != generation);
                    }
                }
            });
        if let Err(error) = worker {
            if let Ok(mut guard) = APP_INSTANCE.lock() {
                if let Some(app) = guard.as_mut() {
                    app.state.apply_qq_search_result(
                        generation,
                        &query,
                        Err(format!("无法启动 QQ 音乐搜索：{error}")),
                    );
                }
            }
            InvalidateRect(hwnd, null(), 0);
        }
    }

    unsafe fn finish_qq_search(hwnd: HWND, generation: u64) {
        let response = PENDING_QQ_SEARCHES.lock().ok().and_then(|mut pending| {
            pending
                .iter()
                .position(|item| item.generation == generation)
                .map(|index| pending.remove(index))
        });
        if let Some(completion) = response {
            if let Ok(mut guard) = APP_INSTANCE.lock() {
                if let Some(app) = guard.as_mut() {
                    app.state.apply_qq_search_result(
                        generation,
                        &completion.query,
                        completion.result,
                    );
                }
            }
            InvalidateRect(hwnd, null(), 0);
        }
    }

    unsafe fn start_wy_search(hwnd: HWND) {
        let request = APP_INSTANCE.lock().ok().and_then(|mut guard| {
            guard.as_mut().and_then(|app| {
                if !matches!(&app.state.current_route, AppRoute::Search) {
                    return None;
                }
                app.state.begin_wy_search()
            })
        });
        let Some((generation, query)) = request else {
            InvalidateRect(hwnd, null(), 0);
            return;
        };
        InvalidateRect(hwnd, null(), 0);

        let window_handle = hwnd as isize;
        let worker_query = query.clone();
        let worker = thread::Builder::new()
            .name("wy-provider-search".to_string())
            .spawn(move || {
                let result = crate::provider_wy::search_wy(&worker_query, 0, 30);
                let stored = PENDING_WY_SEARCHES
                    .lock()
                    .map(|mut pending| {
                        pending.push(WySearchCompletion {
                            generation,
                            query: worker_query,
                            result,
                        });
                    })
                    .is_ok();
                if !stored {
                    return;
                }
                if unsafe {
                    PostMessageW(
                        window_handle as HWND,
                        WM_APP_WY_SEARCH_COMPLETE,
                        generation as usize,
                        0,
                    )
                } == 0
                {
                    if let Ok(mut pending) = PENDING_WY_SEARCHES.lock() {
                        pending.retain(|item| item.generation != generation);
                    }
                }
            });
        if let Err(error) = worker {
            if let Ok(mut guard) = APP_INSTANCE.lock() {
                if let Some(app) = guard.as_mut() {
                    app.state.apply_wy_search_result(
                        generation,
                        &query,
                        Err(format!("无法启动网易云搜索：{error}")),
                    );
                }
            }
            InvalidateRect(hwnd, null(), 0);
        }
    }

    unsafe fn finish_wy_search(hwnd: HWND, generation: u64) {
        let response = PENDING_WY_SEARCHES.lock().ok().and_then(|mut pending| {
            pending
                .iter()
                .position(|item| item.generation == generation)
                .map(|index| pending.remove(index))
        });
        if let Some(completion) = response {
            if let Ok(mut guard) = APP_INSTANCE.lock() {
                if let Some(app) = guard.as_mut() {
                    app.state.apply_wy_search_result(
                        generation,
                        &completion.query,
                        completion.result,
                    );
                }
            }
            InvalidateRect(hwnd, null(), 0);
        }
    }

    unsafe fn start_kg_playback(
        hwnd: HWND,
        generation: u64,
        track: crate::provider_search::KgSearchResult,
        cancelled: std::sync::Arc<AtomicBool>,
    ) -> Result<(), String> {
        let window_handle = hwnd as isize;
        thread::Builder::new()
            .name("kg-remote-playback".to_string())
            .spawn(move || {
                let mut last_error = "酷狗结果没有可用音质档".to_string();
                let mut started = false;
                let mut result = Err(last_error.clone());
                for quality in &track.quality_ids {
                    if cancelled.load(Ordering::Acquire) {
                        return;
                    }
                    let resolved = crate::custom_sources::resolve_preferred_url(
                        "kg", &crate::custom_sources::lx_music_info(&track, "kg"), quality,
                        || crate::remote_audio::resolve_kugou_url(&track.hash, quality),
                    );
                    match resolved {
                        Ok(resolved) => {
                            let stream_result = crate::remote_audio::stream_audio(
                                &resolved,
                                &format!("kg-{generation}"),
                                &cancelled,
                                |audio| {
                                    if cancelled.load(Ordering::Acquire) {
                                        return Err("酷狗播放请求已取消".to_string());
                                    }
                                    enqueue_kg_playback_event(
                                        window_handle as HWND,
                                        KgPlaybackEvent::Started {
                                            generation,
                                            result_id: track.id.clone(),
                                            audio,
                                        },
                                    )?;
                                    started = true;
                                    Ok(())
                                },
                            );
                            match stream_result {
                                Ok(()) => {
                                    result = Ok(());
                                    break;
                                }
                                Err(error) => {
                                    last_error = error.clone();
                                    result = Err(error);
                                    if started {
                                        break;
                                    }
                                }
                            }
                        }
                        Err(error) => {
                            last_error = error.clone();
                            result = Err(error);
                        }
                    }
                }
                if cancelled.load(Ordering::Acquire) {
                    return;
                }
                if result.is_err() && !started {
                    result = Err(last_error);
                }
                let _ = enqueue_kg_playback_event(
                    window_handle as HWND,
                    KgPlaybackEvent::Finished {
                        generation,
                        result_id: track.id,
                        result,
                    },
                );
            })
            .map(|_| ())
            .map_err(|error| format!("无法启动酷狗在线播放：{error}"))
    }

    unsafe fn start_kw_playback(
        hwnd: HWND,
        generation: u64,
        track: crate::provider_search::KwSearchResult,
        cancelled: std::sync::Arc<AtomicBool>,
    ) -> Result<(), String> {
        let window_handle = hwnd as isize;
        thread::Builder::new()
            .name("kw-remote-playback".to_string())
            .spawn(move || {
                let mut last_error = "酷我结果没有可用音质档".to_string();
                let mut started = false;
                let mut result = Err(last_error.clone());
                for quality in &track.quality_ids {
                    if cancelled.load(Ordering::Acquire) {
                        return;
                    }
                    let resolved = crate::custom_sources::resolve_preferred_url(
                        "kw", &crate::custom_sources::lx_music_info(&track, "kw"), quality,
                        || match crate::credential_store::load_authst() {
                        Ok(credential) => crate::remote_audio::resolve_kuwo_url(
                            &track.id,
                            quality,
                            credential.as_ref().map(|value| value.as_str()).unwrap_or(""),
                        ),
                        Err(error) => Err(format!("无法读取安全保存的卡密：{error}")),
                        },
                    );
                    match resolved {
                        Ok(resolved) => {
                            let stream_result = crate::remote_audio::stream_audio(
                                &resolved,
                                &format!("kw-{generation}"),
                                &cancelled,
                                |audio| {
                                    if cancelled.load(Ordering::Acquire) {
                                        return Err("酷我播放请求已取消".to_string());
                                    }
                                    enqueue_kw_playback_event(
                                        window_handle as HWND,
                                        KwPlaybackEvent::Started {
                                            generation,
                                            result_id: track.id.clone(),
                                            audio,
                                        },
                                    )?;
                                    started = true;
                                    Ok(())
                                },
                            );
                            match stream_result {
                                Ok(()) => {
                                    result = Ok(());
                                    break;
                                }
                                Err(error) => {
                                    last_error = error.clone();
                                    result = Err(error);
                                    if started {
                                        break;
                                    }
                                }
                            }
                        }
                        Err(error) => {
                            last_error = error.clone();
                            result = Err(error);
                        }
                    }
                }
                if cancelled.load(Ordering::Acquire) {
                    return;
                }
                if result.is_err() && !started {
                    result = Err(last_error);
                }
                let _ = enqueue_kw_playback_event(
                    window_handle as HWND,
                    KwPlaybackEvent::Finished {
                        generation,
                        result_id: track.id,
                        result,
                    },
                );
            })
            .map(|_| ())
            .map_err(|error| format!("无法启动酷我在线播放：{error}"))
    }

    unsafe fn enqueue_kw_playback_event(
        hwnd: HWND,
        event: KwPlaybackEvent,
    ) -> Result<(), String> {
        let generation = event.generation();
        PENDING_KW_PLAYBACKS
            .lock()
            .map_err(|_| "酷我播放事件队列不可用".to_string())?
            .push(event);
        if PostMessageW(
            hwnd,
            WM_APP_KW_PLAYBACK_COMPLETE,
            generation as usize,
            0,
        ) == 0
        {
            if let Ok(mut pending) = PENDING_KW_PLAYBACKS.lock() {
                if let Some(index) = pending
                    .iter()
                    .rposition(|item| item.generation() == generation)
                {
                    pending.remove(index);
                }
            }
            return Err("酷我播放事件无法发送到窗口".to_string());
        }
        Ok(())
    }

    unsafe fn finish_kw_playback(hwnd: HWND, generation: u64) {
        let event = PENDING_KW_PLAYBACKS.lock().ok().and_then(|mut pending| {
            pending
                .iter()
                .position(|item| item.generation() == generation)
                .map(|index| pending.remove(index))
        });
        if let Some(event) = event {
            if let Ok(mut guard) = APP_INSTANCE.lock() {
                if let Some(app) = guard.as_mut() {
                    match event {
                        KwPlaybackEvent::Started {
                            generation,
                            result_id,
                            audio,
                        } => {
                            app.state.apply_kw_playback_started(generation, &result_id, audio);
                        }
                        KwPlaybackEvent::Finished {
                            generation,
                            result_id,
                            result,
                        } => {
                            app.state.finish_kw_playback(generation, &result_id, result);
                        }
                    }
                }
            }
            InvalidateRect(hwnd, null(), 0);
        }
    }

    unsafe fn start_authst_validation(hwnd: HWND, candidate: String) -> Result<(), String> {
        let window_handle = hwnd as isize;
        let candidate = crate::credential_store::SecretString::new(candidate);
        thread::Builder::new()
            .name("authst-validation".to_string())
            .spawn(move || {
                let result = crate::credential_store::validate_and_save_authst(candidate.as_str());
                if let Ok(mut pending) = PENDING_AUTHST_RESULTS.lock() {
                    pending.push(result);
                }
                if PostMessageW(window_handle as HWND, WM_APP_AUTHST_COMPLETE, 0, 0) == 0 {
                    if let Ok(mut pending) = PENDING_AUTHST_RESULTS.lock() {
                        pending.pop();
                    }
                }
            })
            .map(|_| ())
            .map_err(|error| format!("无法启动卡密验证：{error}"))
    }

    unsafe fn finish_authst_validation(hwnd: HWND) {
        let result = PENDING_AUTHST_RESULTS
            .lock()
            .ok()
            .and_then(|mut pending| (!pending.is_empty()).then(|| pending.remove(0)));
        if let Some(result) = result {
            if let Ok(mut guard) = APP_INSTANCE.lock() {
                if let Some(app) = guard.as_mut() {
                    app.state.finish_authst_validation(result);
                }
            }
            InvalidateRect(hwnd, null(), 0);
        }
    }

    unsafe fn enqueue_kg_playback_event(
        hwnd: HWND,
        event: KgPlaybackEvent,
    ) -> Result<(), String> {
        let generation = event.generation();
        PENDING_KG_PLAYBACKS
            .lock()
            .map_err(|_| "酷狗播放事件队列不可用".to_string())?
            .push(event);
        if PostMessageW(
            hwnd,
            WM_APP_KG_PLAYBACK_COMPLETE,
            generation as usize,
            0,
        ) == 0
        {
            if let Ok(mut pending) = PENDING_KG_PLAYBACKS.lock() {
                if let Some(index) = pending
                    .iter()
                    .rposition(|item| item.generation() == generation)
                {
                    pending.remove(index);
                }
            }
            return Err("酷狗播放事件无法发送到窗口".to_string());
        }
        Ok(())
    }

    unsafe fn finish_kg_playback(hwnd: HWND, generation: u64) {
        let event = PENDING_KG_PLAYBACKS.lock().ok().and_then(|mut pending| {
            pending
                .iter()
                .position(|item| item.generation() == generation)
                .map(|index| pending.remove(index))
        });
        if let Some(event) = event {
            if let Ok(mut guard) = APP_INSTANCE.lock() {
                if let Some(app) = guard.as_mut() {
                    match event {
                        KgPlaybackEvent::Started {
                            generation,
                            result_id,
                            audio,
                        } => {
                            app.state.apply_kg_playback_started(generation, &result_id, audio);
                        }
                        KgPlaybackEvent::Finished {
                            generation,
                            result_id,
                            result,
                        } => {
                            app.state.finish_kg_playback(generation, &result_id, result);
                        }
                    }
                }
            }
            InvalidateRect(hwnd, null(), 0);
        }
    }

    unsafe fn start_qq_playback(
        hwnd: HWND,
        generation: u64,
        track: crate::provider_qq::QqSearchResult,
        cancelled: std::sync::Arc<AtomicBool>,
    ) -> Result<(), String> {
        let window_handle = hwnd as isize;
        thread::Builder::new()
            .name("qq-remote-playback".to_string())
            .spawn(move || {
                let mut last_error = "QQ 音乐结果没有可用音质档".to_string();
                let mut started = false;
                let mut result = Err(last_error.clone());
                for quality in &track.quality_ids {
                    if cancelled.load(Ordering::Acquire) {
                        return;
                    }
                    let resolved = crate::custom_sources::resolve_preferred_url(
                        "qq", &crate::custom_sources::lx_music_info(&track, "qq"), quality,
                        || match crate::credential_store::load_authst() {
                        Ok(credential) => crate::remote_audio::resolve_qq_url(
                            &track.id,
                            quality,
                            credential.as_ref().map(|value| value.as_str()).unwrap_or(""),
                        ),
                        Err(error) => Err(format!("无法读取安全保存的卡密：{error}")),
                        },
                    );
                    match resolved {
                        Ok(resolved) => {
                            let stream_result = crate::remote_audio::stream_audio(
                                &resolved,
                                &format!("qq-{generation}"),
                                &cancelled,
                                |audio| {
                                    if cancelled.load(Ordering::Acquire) {
                                        return Err("QQ 音乐播放请求已取消".to_string());
                                    }
                                    enqueue_qq_playback_event(
                                        window_handle as HWND,
                                        QqPlaybackEvent::Started {
                                            generation,
                                            result_id: track.id.clone(),
                                            audio,
                                        },
                                    )?;
                                    started = true;
                                    Ok(())
                                },
                            );
                            match stream_result {
                                Ok(()) => {
                                    result = Ok(());
                                    break;
                                }
                                Err(error) => {
                                    last_error = error.clone();
                                    result = Err(error);
                                    if started {
                                        break;
                                    }
                                }
                            }
                        }
                        Err(error) => {
                            last_error = error.clone();
                            result = Err(error);
                        }
                    }
                }
                if cancelled.load(Ordering::Acquire) {
                    return;
                }
                if result.is_err() && !started {
                    result = Err(last_error);
                }
                let _ = enqueue_qq_playback_event(
                    window_handle as HWND,
                    QqPlaybackEvent::Finished {
                        generation,
                        result_id: track.id,
                        result,
                    },
                );
            })
            .map(|_| ())
            .map_err(|error| format!("无法启动 QQ 音乐在线播放：{error}"))
    }

    unsafe fn enqueue_qq_playback_event(
        hwnd: HWND,
        event: QqPlaybackEvent,
    ) -> Result<(), String> {
        let generation = event.generation();
        PENDING_QQ_PLAYBACKS
            .lock()
            .map_err(|_| "QQ 音乐播放事件队列不可用".to_string())?
            .push(event);
        if PostMessageW(
            hwnd,
            WM_APP_QQ_PLAYBACK_COMPLETE,
            generation as usize,
            0,
        ) == 0
        {
            if let Ok(mut pending) = PENDING_QQ_PLAYBACKS.lock() {
                if let Some(index) = pending
                    .iter()
                    .rposition(|item| item.generation() == generation)
                {
                    pending.remove(index);
                }
            }
            return Err("QQ 音乐播放事件无法发送到窗口".to_string());
        }
        Ok(())
    }

    unsafe fn finish_qq_playback(hwnd: HWND, generation: u64) {
        let event = PENDING_QQ_PLAYBACKS
            .lock()
            .ok()
            .and_then(|mut pending| {
                pending
                    .iter()
                    .position(|item| item.generation() == generation)
                    .map(|index| pending.remove(index))
            });
        if let Some(event) = event {
            if let Ok(mut guard) = APP_INSTANCE.lock() {
                if let Some(app) = guard.as_mut() {
                    match event {
                        QqPlaybackEvent::Started {
                            generation,
                            result_id,
                            audio,
                        } => {
                            app.state.apply_qq_playback_started(generation, &result_id, audio);
                        }
                        QqPlaybackEvent::Finished {
                            generation,
                            result_id,
                            result,
                        } => {
                            app.state.finish_qq_playback(generation, &result_id, result);
                        }
                    }
                }
            }
            InvalidateRect(hwnd, null(), 0);
        }
    }

    unsafe fn start_wy_playback(
        hwnd: HWND,
        generation: u64,
        track: crate::provider_wy::WySearchResult,
        cancelled: std::sync::Arc<AtomicBool>,
    ) -> Result<(), String> {
        let window_handle = hwnd as isize;
        thread::Builder::new()
            .name("wy-remote-playback".to_string())
            .spawn(move || {
                let mut last_error = "网易云结果没有可用音质档".to_string();
                let mut started = false;
                let mut result = Err(last_error.clone());
                for quality in &track.quality_ids {
                    if cancelled.load(Ordering::Acquire) {
                        return;
                    }
                    let resolved = crate::custom_sources::resolve_preferred_url(
                        "wy", &crate::custom_sources::lx_music_info(&track, "wy"), quality,
                        || match crate::credential_store::load_authst() {
                        Ok(credential) => crate::remote_audio::resolve_wy_url(
                            &track.id,
                            quality,
                            credential.as_ref().map(|value| value.as_str()).unwrap_or(""),
                        ),
                        Err(error) => Err(format!("无法读取安全保存的卡密：{error}")),
                        },
                    );
                    match resolved {
                        Ok(resolved) => {
                            let stream_result = crate::remote_audio::stream_audio(
                                &resolved,
                                &format!("wy-{generation}"),
                                &cancelled,
                                |audio| {
                                    if cancelled.load(Ordering::Acquire) {
                                        return Err("网易云播放请求已取消".to_string());
                                    }
                                    enqueue_wy_playback_event(
                                        window_handle as HWND,
                                        WyPlaybackEvent::Started {
                                            generation,
                                            result_id: track.id.clone(),
                                            audio,
                                        },
                                    )?;
                                    started = true;
                                    Ok(())
                                },
                            );
                            match stream_result {
                                Ok(()) => {
                                    result = Ok(());
                                    break;
                                }
                                Err(error) => {
                                    last_error = error.clone();
                                    result = Err(error);
                                    if started {
                                        break;
                                    }
                                }
                            }
                        }
                        Err(error) => {
                            last_error = error.clone();
                            result = Err(error);
                        }
                    }
                }
                if cancelled.load(Ordering::Acquire) {
                    return;
                }
                if result.is_err() && !started {
                    result = Err(last_error);
                }
                let _ = enqueue_wy_playback_event(
                    window_handle as HWND,
                    WyPlaybackEvent::Finished {
                        generation,
                        result_id: track.id,
                        result,
                    },
                );
            })
            .map(|_| ())
            .map_err(|error| format!("无法启动网易云在线播放：{error}"))
    }

    unsafe fn enqueue_wy_playback_event(
        hwnd: HWND,
        event: WyPlaybackEvent,
    ) -> Result<(), String> {
        let generation = event.generation();
        PENDING_WY_PLAYBACKS
            .lock()
            .map_err(|_| "网易云播放事件队列不可用".to_string())?
            .push(event);
        if PostMessageW(
            hwnd,
            WM_APP_WY_PLAYBACK_COMPLETE,
            generation as usize,
            0,
        ) == 0
        {
            if let Ok(mut pending) = PENDING_WY_PLAYBACKS.lock() {
                if let Some(index) = pending
                    .iter()
                    .rposition(|item| item.generation() == generation)
                {
                    pending.remove(index);
                }
            }
            return Err("网易云播放事件无法发送到窗口".to_string());
        }
        Ok(())
    }

    unsafe fn finish_wy_playback(hwnd: HWND, generation: u64) {
        let event = PENDING_WY_PLAYBACKS
            .lock()
            .ok()
            .and_then(|mut pending| {
                pending
                    .iter()
                    .position(|item| item.generation() == generation)
                    .map(|index| pending.remove(index))
            });
        if let Some(event) = event {
            if let Ok(mut guard) = APP_INSTANCE.lock() {
                if let Some(app) = guard.as_mut() {
                    match event {
                        WyPlaybackEvent::Started {
                            generation,
                            result_id,
                            audio,
                        } => {
                            app.state.apply_wy_playback_started(generation, &result_id, audio);
                        }
                        WyPlaybackEvent::Finished {
                            generation,
                            result_id,
                            result,
                        } => {
                            app.state.finish_wy_playback(generation, &result_id, result);
                        }
                    }
                }
            }
            InvalidateRect(hwnd, null(), 0);
        }
    }

    unsafe fn open_local_audio(hwnd: HWND) {
        let filter = to_wide(
            "音频文件 (*.mp3;*.flac;*.wav;*.ogg;*.m4a)\0*.mp3;*.flac;*.wav;*.ogg;*.m4a\0所有文件 (*.*)\0*.*\0",
        );
        let mut file_buffer = [0u16; 32_768];
        let mut dialog: OPENFILENAMEW = std::mem::zeroed();
        dialog.lStructSize = std::mem::size_of::<OPENFILENAMEW>() as u32;
        dialog.hwndOwner = hwnd;
        dialog.lpstrFilter = filter.as_ptr();
        dialog.lpstrFile = file_buffer.as_mut_ptr();
        dialog.nMaxFile = file_buffer.len() as u32;
        dialog.Flags = 0x0000_1000 | 0x0000_0800;
        if GetOpenFileNameW(&mut dialog) == 0 {
            return;
        }
        let end = file_buffer.iter().position(|unit| *unit == 0).unwrap_or(0);
        let path = String::from_utf16_lossy(&file_buffer[..end]);
        let result = APP_INSTANCE
            .lock()
            .ok()
            .and_then(|mut guard| {
                guard
                    .as_mut()
                    .map(|app| app.state.open_local_file(std::path::Path::new(&path)))
            })
            .unwrap_or_else(|| Err("原生播放器状态当前不可用".to_string()));
        match result {
            Ok(_) => {
                let _ = InvalidateRect(hwnd, null(), 0);
            }
            Err(error) => show_playback_error(hwnd, &error),
        }
    }

    unsafe fn handle_click(hwnd: HWND, x: i32, y: i32) {
        let mut rect: RECT = std::mem::zeroed();
        GetClientRect(hwnd, &mut rect);
        let win_width = rect.right;
        let win_height = rect.bottom;
        let search_click = (240..=520).contains(&x) && (10..=42).contains(&y);
        if !search_click {
            if let Ok(mut guard) = APP_INSTANCE.lock() {
                if let Some(app) = guard.as_mut() {
                    if app.state.search_focused {
                        app.state.set_search_focused(false);
                        InvalidateRect(hwnd, null(), 0);
                    }
                    app.state.authst_input_focused = false;
                }
            }
        }

        if (530..=620).contains(&x) && (10..=42).contains(&y) {
            open_local_audio(hwnd);
            return;
        }
        if (win_width - 175..=win_width - 50).contains(&x) && (152..=180).contains(&y) {
            let is_library = APP_INSTANCE
                .lock()
                .ok()
                .and_then(|guard| {
                    guard
                        .as_ref()
                        .map(|app| matches!(&app.state.current_route, AppRoute::Library))
                })
                .unwrap_or(false);
            if is_library {
                start_local_directory_scan(hwnd);
                return;
            }
        }

        if let Ok(mut guard) = APP_INSTANCE.lock() {
            if let Some(app) = guard.as_mut() {
                // If in mini player mode, handle mini player controls
                if app.state.window_mode == WindowDisplayMode::MiniPlayer {
                    // Restore button: x: win_width - 95 .. win_width - 10, y: 8 .. 36
                    if (win_width - 95..=win_width - 10).contains(&x) && (8..=36).contains(&y) {
                        app.state.toggle_window_mode();
                        InvalidateRect(hwnd, null(), 0);
                        return;
                    }
                    // Play/Pause button center in mini player: center_x = win_width - 110, center_y = 65
                    let btn_x = win_width - 110;
                    let btn_y = 65;
                    let dist = (x - btn_x) * (x - btn_x) + (y - btn_y) * (y - btn_y);
                    if dist <= 20 * 20 {
                        app.state.toggle_play_pause();
                        InvalidateRect(hwnd, null(), 0);
                        return;
                    }
                    // Next track button center: center_x = win_width - 50, center_y = 65
                    let next_x = win_width - 50;
                    let next_y = 65;
                    let dist_next = (x - next_x) * (x - next_x) + (y - next_y) * (y - next_y);
                    if dist_next <= 20 * 20 {
                        if let Err(error) = app.state.next_track() {
                            app.state.playback_error = Some(error);
                        }
                        InvalidateRect(hwnd, null(), 0);
                        return;
                    }
                    return;
                }

                if search_click {
                    app.state.navigate_to(AppRoute::Search);
                    app.state.set_search_focused(true);
                    SetFocus(hwnd);
                    if app.state.search_source_tab == SearchSourceTab::Kg {
                        KillTimer(hwnd, TIMER_ID_KG_SEARCH);
                        SetTimer(hwnd, TIMER_ID_KG_SEARCH, 50, None);
                    } else if app.state.search_source_tab == SearchSourceTab::Kw {
                        KillTimer(hwnd, TIMER_ID_KW_SEARCH);
                        SetTimer(hwnd, TIMER_ID_KW_SEARCH, 50, None);
                    } else if app.state.search_source_tab == SearchSourceTab::Qq {
                        KillTimer(hwnd, TIMER_ID_QQ_SEARCH);
                        SetTimer(hwnd, TIMER_ID_QQ_SEARCH, 50, None);
                    } else if app.state.search_source_tab == SearchSourceTab::Wy {
                        KillTimer(hwnd, TIMER_ID_WY_SEARCH);
                        SetTimer(hwnd, TIMER_ID_WY_SEARCH, 50, None);
                    }
                    InvalidateRect(hwnd, null(), 0);
                    return;
                }

                // Mini Player Toggle Pill in Toolbar (x: win_width - 560 .. win_width - 430, y: 12..40)
                if (win_width - 560..=win_width - 430).contains(&x) && (12..=40).contains(&y) {
                    app.state.toggle_window_mode();
                    InvalidateRect(hwnd, null(), 0);
                    return;
                }

                // Toolbar Desktop Lyric Pill toggle (x: win_width - 420 .. win_width - 280, y: 12..40)
                if (win_width - 420..=win_width - 280).contains(&x) && (12..=40).contains(&y) {
                    let active = app.state.toggle_desktop_lyric();
                    if active {
                        crate::desktop_lyric_window::win32::show_desktop_lyric_window();
                    } else {
                        crate::desktop_lyric_window::win32::hide_desktop_lyric_window();
                    }
                    InvalidateRect(hwnd, null(), 0);
                    return;
                }

                // 1. Sidebar items (x: 0..220)
                if x < 220 {
                    let nav_routes = [
                        AppRoute::Discover,
                        AppRoute::Search,
                        AppRoute::Library,
                        AppRoute::Trial,
                        AppRoute::Favorites,
                        AppRoute::Lyrics,
                        AppRoute::Settings,
                    ];
                    let start_y = 70;
                    let item_height = 42;
                    for (i, route) in nav_routes.into_iter().enumerate() {
                        let item_top = start_y + (i as i32) * item_height;
                        if y >= item_top && y < item_top + item_height {
                            let focus_search = matches!(&route, AppRoute::Search);
                            app.state.navigate_to(route);
                            if focus_search {
                                app.state.set_search_focused(true);
                                SetFocus(hwnd);
                            }
                            InvalidateRect(hwnd, null(), 0);
                            return;
                        }
                    }
                }

                // 2. Bottom PlayerBar (y: win_height - 80 .. win_height)
                if y >= win_height - 80 {
                    if (win_width - 112..=win_width - 52).contains(&x)
                        && (win_height - 70..=win_height - 42).contains(&y)
                    {
                        let volume = ((x - (win_width - 112)) as f32 / 60.0).clamp(0.0, 1.0);
                        app.state.set_volume(volume);
                        InvalidateRect(hwnd, null(), 0);
                        return;
                    }
                    if (win_width - 48..=win_width - 16).contains(&x)
                        && (win_height - 70..=win_height - 42).contains(&y)
                    {
                        app.state.toggle_mute();
                        InvalidateRect(hwnd, null(), 0);
                        return;
                    }

                    // Play/Pause button center: x = rect.right / 2, y = win_height - 52, radius = 22
                    let center_x = rect.right / 2;
                    let center_y = win_height - 52;

                    if (center_x - 88..=center_x - 30).contains(&x)
                        && (win_height - 72..=win_height - 32).contains(&y)
                    {
                        if let Err(error) = app.state.previous_track() {
                            app.state.playback_error = Some(error);
                        }
                        InvalidateRect(hwnd, null(), 0);
                        return;
                    }
                    if (center_x + 30..=center_x + 88).contains(&x)
                        && (win_height - 72..=win_height - 32).contains(&y)
                    {
                        if let Err(error) = app.state.next_track() {
                            app.state.playback_error = Some(error);
                        }
                        InvalidateRect(hwnd, null(), 0);
                        return;
                    }

                    let dist_sq = (x - center_x) * (x - center_x) + (y - center_y) * (y - center_y);
                    if dist_sq <= 22 * 22 {
                        app.state.toggle_play_pause();
                        InvalidateRect(hwnd, null(), 0);
                        return;
                    }

                    // Progress bar click: x from (center_x - 180) to (center_x + 180)
                    let bar_left = center_x - 180;
                    let bar_right = center_x + 180;
                    if (bar_left..=bar_right).contains(&x) && (win_height - 28..=win_height - 8).contains(&y) {
                        let duration = app.state.snapshot().duration_ms;
                        if let Some(target_ms) = PlayerBarView::compute_seek_position(
                            x - bar_left,
                            bar_right - bar_left,
                            duration,
                        ) {
                            app.state.seek_to(target_ms);
                        }
                        InvalidateRect(hwnd, null(), 0);
                        return;
                    }
                }

                // 3. Route-specific interactive clicks
                match &app.state.current_route {
                    AppRoute::Discover => {
                        // Heartbeat Pill in Hero card: x in (win_width - 240 .. win_width - 60), y in (85..125)
                        if (win_width - 240..=win_width - 60).contains(&x) && (85..=125).contains(&y) {
                            app.state.toggle_heartbeat();
                            InvalidateRect(hwnd, null(), 0);
                            return;
                        }
                        // Curated Playlists cards: y in (195..275)
                        if (195..=275).contains(&y) && x >= 240 {
                            let card_idx = ((x - 240) / 185) as usize;
                            let card_opt = app.state.recommend.curated_playlists.get(card_idx).cloned();
                            if let Some(card) = card_opt {
                                let pl_vm = crate::components::PlaylistDetailViewModel::new(
                                    card.id,
                                    card.title,
                                    card.creator,
                                    "坤音智能推荐歌单，精选优质无损音轨",
                                    vec![card.category],
                                    get_sample_tracks(),
                                );
                                app.state.open_playlist(pl_vm);
                                InvalidateRect(hwnd, null(), 0);
                                return;
                            }
                        }
                        // New Releases shelf click: y in (320..480), x >= 240
                        if y >= 320 && y < win_height - 90 && x >= 240 {
                            let rel_idx = ((y - 320) / 44) as usize;
                            if rel_idx < app.state.recommend.new_releases.len() {
                                let releases = app.state.recommend.new_releases.clone();
                                let tracks = releases
                                    .into_iter()
                                    .map(|release| crate::state::AppTrack {
                                        id: release.id,
                                        source: release.source,
                                        title: release.title,
                                        artist: release.artist,
                                        album: release.album,
                                        duration_ms: release.duration_ms,
                                        cover_url: None,
                                        file_path: None,
                                    })
                                    .collect::<Vec<_>>();
                                if let Err(error) = app.state.play_queue_at(tracks, rel_idx) {
                                    app.state.playback_error = Some(error);
                                }
                                InvalidateRect(hwnd, null(), 0);
                            }
                        }
                    }
                    AppRoute::Playlist(_) => {
                        // "▶ 全部播放" pill: x in (326..426), y in (155..183)
                        if (326..=426).contains(&x) && (155..=183).contains(&y) {
                            let songs = app
                                .state
                                .selected_playlist
                                .as_ref()
                                .map(|playlist| playlist.tracks.clone())
                                .unwrap_or_else(get_sample_tracks);
                            if !songs.is_empty() {
                                if let Err(error) = app.state.play_queue_at(songs, 0) {
                                    app.state.playback_error = Some(error);
                                }
                                InvalidateRect(hwnd, null(), 0);
                                return;
                            }
                        }
                        // "♡ 收藏歌单" pill: x in (436..536), y in (155..183)
                        if (436..=536).contains(&x) && (155..=183).contains(&y) {
                            if let Some(pl) = app.state.selected_playlist.as_mut() {
                                pl.toggle_favorite();
                                InvalidateRect(hwnd, null(), 0);
                                return;
                            }
                        }
                        // Song rows begin below the table header at y=223.
                        if x >= 230 && y >= 223 && y < win_height - 90 {
                            let row_y = y - 223;
                            let row_idx = (row_y / 48) as usize;
                            let songs = app
                                .state
                                .selected_playlist
                                .as_ref()
                                .map(|playlist| playlist.tracks.clone())
                                .unwrap_or_else(get_sample_tracks);
                            if row_y % 48 < 44 && row_idx < songs.len() {
                                if let Err(error) = app.state.play_queue_at(songs, row_idx) {
                                    app.state.playback_error = Some(error);
                                }
                                InvalidateRect(hwnd, null(), 0);
                            }
                        }
                    }
                    AppRoute::Settings => {
                        if (340..=390).contains(&y) && (win_width - 220..=win_width - 40).contains(&x) {
                            PostMessageW(hwnd, WM_APP_OPEN_SOURCE_MANAGER, 0, 0);
                            return;
                        }
                        if (452..=500).contains(&y)
                            && (260..=win_width - 240).contains(&x)
                        {
                            app.state.authst_input_focused = true;
                            app.state.set_search_focused(false);
                            SetFocus(hwnd);
                            InvalidateRect(hwnd, null(), 0);
                            return;
                        }
                        if (452..=500).contains(&y)
                            && (win_width - 220..=win_width - 40).contains(&x)
                        {
                            app.state.authst_input_focused = false;
                            let candidate = app.state.begin_authst_validation();
                            if let Some(candidate) = candidate {
                                if let Err(error) = start_authst_validation(hwnd, candidate) {
                                    app.state.finish_authst_validation(Err(error));
                                }
                            }
                            InvalidateRect(hwnd, null(), 0);
                            return;
                        }
                        if !app.state.authst_validating
                            && (510..=552).contains(&y)
                            && (win_width - 160..=win_width - 40).contains(&x)
                        {
                            app.state.clear_authst_input();
                            app.state.authst_validating = false;
                            app.state.finish_authst_clear(
                                crate::credential_store::clear_authst()
                                    .map_err(|error| error.to_string()),
                            );
                            InvalidateRect(hwnd, null(), 0);
                            return;
                        }
                        // EQ Preset selector pills: y in (110..145)
                        if (110..=145).contains(&y) {
                            if (240..=340).contains(&x) {
                                app.state.apply_eq_preset(EqPreset::Flat);
                                InvalidateRect(hwnd, null(), 0);
                            } else if (350..=450).contains(&x) {
                                app.state.apply_eq_preset(EqPreset::Acoustic);
                                InvalidateRect(hwnd, null(), 0);
                            } else if (460..=570).contains(&x) {
                                app.state.apply_eq_preset(EqPreset::BassBoost);
                                InvalidateRect(hwnd, null(), 0);
                            } else if (580..=680).contains(&x) {
                                app.state.apply_eq_preset(EqPreset::Vocal);
                                InvalidateRect(hwnd, null(), 0);
                            } else if (690..=800).contains(&x) {
                                app.state.apply_eq_preset(EqPreset::Electronic);
                                InvalidateRect(hwnd, null(), 0);
                            }
                        }
                    }
                    AppRoute::Search => {
                        // Search Source tabs: y in (105..138)
                        if (105..=138).contains(&y) {
                            if (240..=310).contains(&x) {
                                app.state.set_search_tab(SearchSourceTab::All);
                                InvalidateRect(hwnd, null(), 0);
                                return;
                            } else if (315..=390).contains(&x) {
                                app.state.set_search_tab(SearchSourceTab::Local);
                                InvalidateRect(hwnd, null(), 0);
                                return;
                            } else if (395..=470).contains(&x) {
                                app.state.set_search_tab(SearchSourceTab::Qq);
                                KillTimer(hwnd, TIMER_ID_KG_SEARCH);
                                KillTimer(hwnd, TIMER_ID_KW_SEARCH);
                                KillTimer(hwnd, TIMER_ID_WY_SEARCH);
                                KillTimer(hwnd, TIMER_ID_QQ_SEARCH);
                                SetTimer(hwnd, TIMER_ID_QQ_SEARCH, 50, None);
                                InvalidateRect(hwnd, null(), 0);
                                return;
                            } else if (475..=550).contains(&x) {
                                app.state.set_search_tab(SearchSourceTab::Wy);
                                KillTimer(hwnd, TIMER_ID_KG_SEARCH);
                                KillTimer(hwnd, TIMER_ID_KW_SEARCH);
                                KillTimer(hwnd, TIMER_ID_QQ_SEARCH);
                                KillTimer(hwnd, TIMER_ID_WY_SEARCH);
                                SetTimer(hwnd, TIMER_ID_WY_SEARCH, 50, None);
                                InvalidateRect(hwnd, null(), 0);
                                return;
                            } else if (555..=630).contains(&x) {
                                app.state.set_search_tab(SearchSourceTab::Kg);
                                KillTimer(hwnd, TIMER_ID_KW_SEARCH);
                                KillTimer(hwnd, TIMER_ID_KG_SEARCH);
                                KillTimer(hwnd, TIMER_ID_QQ_SEARCH);
                                KillTimer(hwnd, TIMER_ID_WY_SEARCH);
                                SetTimer(hwnd, TIMER_ID_KG_SEARCH, 50, None);
                                InvalidateRect(hwnd, null(), 0);
                                return;
                            } else if (635..=710).contains(&x) {
                                app.state.set_search_tab(SearchSourceTab::Kw);
                                KillTimer(hwnd, TIMER_ID_KG_SEARCH);
                                KillTimer(hwnd, TIMER_ID_KW_SEARCH);
                                KillTimer(hwnd, TIMER_ID_QQ_SEARCH);
                                KillTimer(hwnd, TIMER_ID_WY_SEARCH);
                                SetTimer(hwnd, TIMER_ID_KW_SEARCH, 50, None);
                                InvalidateRect(hwnd, null(), 0);
                                return;
                            }
                        }
                        if app.state.search_source_tab == SearchSourceTab::Kg {
                            if x >= 230 {
                                if let Some(row_idx) = app.state.search_row_index(y, win_height) {
                                    if let Some((generation, track, cancelled)) =
                                        app.state.begin_kg_playback(row_idx)
                                    {
                                        let result_id = track.id.clone();
                                        if let Err(error) = start_kg_playback(
                                            hwnd,
                                            generation,
                                            track,
                                            cancelled,
                                        ) {
                                            app.state.finish_kg_playback(
                                                generation,
                                                &result_id,
                                                Err(error),
                                            );
                                        }
                                    }
                                    InvalidateRect(hwnd, null(), 0);
                                }
                            }
                            return;
                        }
                        if app.state.search_source_tab == SearchSourceTab::Kw {
                            if x >= 230 {
                                if let Some(row_idx) = app.state.search_row_index(y, win_height) {
                                    if let Some((generation, track, cancelled)) =
                                        app.state.begin_kw_playback(row_idx)
                                    {
                                        let result_id = track.id.clone();
                                        if let Err(error) = start_kw_playback(
                                            hwnd,
                                            generation,
                                            track,
                                            cancelled,
                                        ) {
                                            app.state.finish_kw_playback(
                                                generation,
                                                &result_id,
                                                Err(error),
                                            );
                                        }
                                    }
                                    InvalidateRect(hwnd, null(), 0);
                                }
                            }
                            return;
                        }
                        if app.state.search_source_tab == SearchSourceTab::Qq {
                            if x >= 230 {
                                if let Some(row_idx) = app.state.search_row_index(y, win_height) {
                                    if let Some((generation, track, cancelled)) =
                                        app.state.begin_qq_playback(row_idx)
                                    {
                                        let result_id = track.id.clone();
                                        if let Err(error) = start_qq_playback(
                                            hwnd,
                                            generation,
                                            track,
                                            cancelled,
                                        ) {
                                            app.state.finish_qq_playback(
                                                generation,
                                                &result_id,
                                                Err(error),
                                            );
                                        }
                                    }
                                    InvalidateRect(hwnd, null(), 0);
                                }
                            }
                            return;
                        }
                        if app.state.search_source_tab == SearchSourceTab::Wy {
                            if x >= 230 {
                                if let Some(row_idx) = app.state.search_row_index(y, win_height) {
                                    if let Some((generation, track, cancelled)) =
                                        app.state.begin_wy_playback(row_idx)
                                    {
                                        let result_id = track.id.clone();
                                        if let Err(error) = start_wy_playback(
                                            hwnd,
                                            generation,
                                            track,
                                            cancelled,
                                        ) {
                                            app.state.finish_wy_playback(
                                                generation,
                                                &result_id,
                                                Err(error),
                                            );
                                        }
                                    }
                                    InvalidateRect(hwnd, null(), 0);
                                }
                            }
                            return;
                        }
                        // Results rows
                        if x >= 230 {
                            if let Some(row_idx) = app.state.search_row_index(y, win_height) {
                                let songs = app.state.filtered_search_results();
                                if let Err(error) = app.state.play_queue_at(songs, row_idx) {
                                    app.state.playback_error = Some(error);
                                }
                                InvalidateRect(hwnd, null(), 0);
                            }
                        }
                    }
                    AppRoute::Library => {
                        // Category Tabs: y in (108..138)
                        if (108..=138).contains(&y) {
                            if (240..=325).contains(&x) {
                                app.state.switch_library_tab(LibraryCategoryTab::Tracks);
                                InvalidateRect(hwnd, null(), 0);
                                return;
                            } else if (335..=420).contains(&x) {
                                app.state.switch_library_tab(LibraryCategoryTab::Albums);
                                InvalidateRect(hwnd, null(), 0);
                                return;
                            } else if (430..=515).contains(&x) {
                                app.state.switch_library_tab(LibraryCategoryTab::Artists);
                                InvalidateRect(hwnd, null(), 0);
                                return;
                            } else if (525..=620).contains(&x) {
                                app.state.switch_library_tab(LibraryCategoryTab::Folders);
                                InvalidateRect(hwnd, null(), 0);
                                return;
                            }
                        }
                        // Tracks row click (when in Tracks tab)
                        if app.state.library_model.current_tab == LibraryCategoryTab::Tracks
                            && x >= 230
                            && y >= 195 + 28
                            && y < win_height - 80
                        {
                            let row_y = y - (195 + 28);
                            let row_in_page = (row_y / 48) as usize;
                            let available_rows = (win_height - 80 - (195 + 28)).max(0) as usize;
                            let visible_rows = available_rows / 48;
                            if row_in_page < visible_rows && row_y % 48 < 44 {
                                let row_idx = app.state.library_offset + row_in_page;
                                let tracks = app.state.library_model.filtered_tracks();
                                if row_idx < tracks.len() {
                                    if let Err(error) = app.state.play_queue_at(tracks, row_idx) {
                                        app.state.playback_error = Some(error);
                                    }
                                    InvalidateRect(hwnd, null(), 0);
                                }
                            }
                        }
                    }
                    AppRoute::Favorites => {
                        // "▶ 播放全部" (x: 326..426, y: 155..183)
                        if (326..=426).contains(&x) && (155..=183).contains(&y) {
                            let favorites = app.state.favorites_model.filtered_tracks();
                            if !favorites.is_empty() {
                                if let Err(error) = app.state.play_queue_at(favorites, 0) {
                                    app.state.playback_error = Some(error);
                                }
                                InvalidateRect(hwnd, null(), 0);
                                return;
                            }
                        }
                        // "🔀 随机播放" (x: 436..536, y: 155..183)
                        if (436..=536).contains(&x) && (155..=183).contains(&y) {
                            let favorites = app.state.favorites_model.filtered_tracks();
                            if !favorites.is_empty() {
                                let last = favorites.len() - 1;
                                if let Err(error) = app.state.play_queue_at(favorites, last) {
                                    app.state.playback_error = Some(error);
                                }
                                InvalidateRect(hwnd, null(), 0);
                                return;
                            }
                        }
                        // Song rows begin below the table header at y=223.
                        if x >= 230 && y >= 223 && y < win_height - 90 {
                            let row_y = y - 223;
                            let row_idx = (row_y / 48) as usize;
                            let favs = app.state.favorites_model.filtered_tracks();
                            if row_y % 48 < 44 && row_idx < favs.len() {
                                if let Err(error) = app.state.play_queue_at(favs, row_idx) {
                                    app.state.playback_error = Some(error);
                                }
                                InvalidateRect(hwnd, null(), 0);
                            }
                        }
                    }
                    AppRoute::Trial => {
                        // "▶ 顺序播放" (x: 310..400, y: 155..183)
                        if (310..=400).contains(&x) && (155..=183).contains(&y) {
                            let queue = app.state.trial_model.queue.clone();
                            if !queue.is_empty() {
                                if let Err(error) = app.state.play_queue_at(queue, 0) {
                                    app.state.playback_error = Some(error);
                                }
                                InvalidateRect(hwnd, null(), 0);
                                return;
                            }
                        }
                        // "🗑 清空队列" (x: 410..500, y: 155..183)
                        if (410..=500).contains(&x) && (155..=183).contains(&y) {
                            app.state.clear_trial_queue();
                            InvalidateRect(hwnd, null(), 0);
                            return;
                        }
                        // Song rows begin below the table header at y=223.
                        if x >= 230 && y >= 223 && y < win_height - 90 {
                            let row_y = y - 223;
                            let row_idx = (row_y / 48) as usize;
                            let queue = app.state.trial_model.queue.clone();
                            if row_y % 48 < 44 && row_idx < queue.len() {
                                if let Err(error) = app.state.play_queue_at(queue, row_idx) {
                                    app.state.playback_error = Some(error);
                                }
                                InvalidateRect(hwnd, null(), 0);
                            }
                        }
                    }
                    _ => {
                        // Default song rows (x >= 230, y >= 110 .. win_height - 90)
                        if x >= 230 && y >= 110 && y < win_height - 90 {
                            let row_idx = (y - 110) / 48;
                            let songs = get_sample_tracks();
                            let row_idx = row_idx as usize;
                            if row_idx < songs.len() {
                                if let Err(error) = app.state.play_queue_at(songs, row_idx) {
                                    app.state.playback_error = Some(error);
                                }
                                InvalidateRect(hwnd, null(), 0);
                            }
                        }
                    }
                }
            }
        }
    }

    fn get_sample_tracks() -> Vec<crate::state::AppTrack> {
        vec![
            crate::state::AppTrack {
                id: 1,
                source: "local".to_string(),
                title: "晴天 (Acoustic Hi-Res)".to_string(),
                artist: "周杰伦".to_string(),
                album: "叶惠美".to_string(),
                duration_ms: 269_000,
                cover_url: None,
                file_path: None,
            },
            crate::state::AppTrack {
                id: 2,
                source: "local".to_string(),
                title: "起风了 (Live Master)".to_string(),
                artist: "买辣椒也用券".to_string(),
                album: "起风了".to_string(),
                duration_ms: 325_000,
                cover_url: None,
                file_path: None,
            },
            crate::state::AppTrack {
                id: 3,
                source: "local".to_string(),
                title: "海底 (24bit FLAC Studio)".to_string(),
                artist: "一支榴莲".to_string(),
                album: "独角兽".to_string(),
                duration_ms: 251_000,
                cover_url: None,
                file_path: None,
            },
            crate::state::AppTrack {
                id: 4,
                source: "local".to_string(),
                title: "慢冷 (Audiophile Edition)".to_string(),
                artist: "梁静茹".to_string(),
                album: "我好吗? 太阳如常升起".to_string(),
                duration_ms: 279_000,
                cover_url: None,
                file_path: None,
            },
            crate::state::AppTrack {
                id: 5,
                source: "local".to_string(),
                title: "如愿 (WASAPI Bit-Perfect)".to_string(),
                artist: "王菲".to_string(),
                album: "我和我的父辈 电影主题歌".to_string(),
                duration_ms: 298_000,
                cover_url: None,
                file_path: None,
            },
        ]
    }

    /// 8 个入参是这一帧列表绘制的完整输入（双缓冲 DC / 画布尺寸 / 三档字体 / 表头基线 / 音源状态），
    /// 打包成结构体只会在 2 个调用点重复组装，约束力不增反降。
    #[allow(clippy::too_many_arguments)]
    unsafe fn paint_sample_rows(
        mem_dc: HDC,
        width: i32,
        height: i32,
        font_small: HGDIOBJ,
        font_body: HGDIOBJ,
        font_body_bold: HGDIOBJ,
        col_y: i32,
        app: Option<&KunyinApp>,
    ) {
        // Table Column Headers
        SelectObject(mem_dc, font_small);
        SetTextColor(mem_dc, rgb(130, 130, 140));
        let mut c1 = RECT { left: 240, top: col_y, right: 270, bottom: col_y + 20 };
        let mut c2 = RECT { left: 270, top: col_y, right: 560, bottom: col_y + 20 };
        let mut c3 = RECT { left: 560, top: col_y, right: 740, bottom: col_y + 20 };
        let mut c4 = RECT { left: 740, top: col_y, right: 920, bottom: col_y + 20 };
        let mut c5 = RECT { left: width - 100, top: col_y, right: width - 40, bottom: col_y + 20 };

        DrawTextW(mem_dc, to_wide("#").as_ptr(), -1, &mut c1, DT_LEFT | DT_SINGLELINE);
        DrawTextW(mem_dc, to_wide("曲目标题").as_ptr(), -1, &mut c2, DT_LEFT | DT_SINGLELINE);
        DrawTextW(mem_dc, to_wide("歌手").as_ptr(), -1, &mut c3, DT_LEFT | DT_SINGLELINE);
        DrawTextW(mem_dc, to_wide("专辑").as_ptr(), -1, &mut c4, DT_LEFT | DT_SINGLELINE);
        DrawTextW(mem_dc, to_wide("时长").as_ptr(), -1, &mut c5, DT_RIGHT | DT_SINGLELINE);

        let (songs, start_index) = match app {
            Some(app) => match &app.state.current_route {
                AppRoute::Library => (
                    app.state.library_model.filtered_tracks(),
                    app.state.library_offset,
                ),
                AppRoute::Playlist(_) => (
                    app.state
                        .selected_playlist
                        .as_ref()
                        .map(|playlist| playlist.tracks.clone())
                        .unwrap_or_else(get_sample_tracks),
                    0,
                ),
                AppRoute::Search => (
                    app.state.filtered_search_results(),
                    app.state.search_offset_for_view(crate::state::AppState::search_visible_rows(height)),
                ),
                AppRoute::Favorites => (app.state.favorites_model.filtered_tracks(), 0),
                AppRoute::Trial => (app.state.trial_model.queue.clone(), 0),
                _ => (get_sample_tracks(), 0),
            },
            None => (get_sample_tracks(), 0),
        };
        let playing_title = app
            .and_then(|a| a.state.current_track.as_ref())
            .map(|t| t.title.as_str())
            .unwrap_or("");

        for (idx, song) in songs.iter().enumerate().skip(start_index) {
            let row_top = col_y + 28 + ((idx - start_index) as i32) * 48;
            if row_top + 48 > height - 80 {
                break;
            }

            let is_this_playing = song.title == playing_title;

            if is_this_playing {
                let row_bg = CreateSolidBrush(rgb(22, 38, 60));
                let r_rect = RECT {
                    left: 230,
                    top: row_top,
                    right: width - 20,
                    bottom: row_top + 44,
                };
                FillRect(mem_dc, &r_rect, row_bg);
                DeleteObject(row_bg);
            }

            SelectObject(mem_dc, font_body);
            SetTextColor(
                mem_dc,
                if is_this_playing {
                    rgb(10, 132, 255)
                } else {
                    rgb(120, 120, 130)
                },
            );
            let mut r_idx = RECT {
                left: 240,
                top: row_top,
                right: 265,
                bottom: row_top + 44,
            };
            DrawTextW(
                mem_dc,
                to_wide(&format!("{:02}", idx + 1)).as_ptr(),
                -1,
                &mut r_idx,
                DT_LEFT | DT_VCENTER | DT_SINGLELINE,
            );

            SelectObject(mem_dc, if is_this_playing { font_body_bold } else { font_body });
            SetTextColor(
                mem_dc,
                if is_this_playing {
                    rgb(10, 132, 255)
                } else {
                    rgb(245, 245, 247)
                },
            );
            let mut r_title = RECT {
                left: 270,
                top: row_top,
                right: 550,
                bottom: row_top + 44,
            };
            DrawTextW(
                mem_dc,
                to_wide(&song.title).as_ptr(),
                -1,
                &mut r_title,
                DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
            );

            SelectObject(mem_dc, font_body);
            SetTextColor(mem_dc, rgb(160, 160, 170));
            let mut r_art = RECT {
                left: 560,
                top: row_top,
                right: 730,
                bottom: row_top + 44,
            };
            DrawTextW(
                mem_dc,
                to_wide(&song.artist).as_ptr(),
                -1,
                &mut r_art,
                DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
            );

            let mut r_alb = RECT {
                left: 740,
                top: row_top,
                right: 910,
                bottom: row_top + 44,
            };
            DrawTextW(
                mem_dc,
                to_wide(&song.album).as_ptr(),
                -1,
                &mut r_alb,
                DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
            );

            let mut r_dur = RECT {
                left: width - 100,
                top: row_top,
                right: width - 40,
                bottom: row_top + 44,
            };
            DrawTextW(
                mem_dc,
                to_wide(&PlayerBarView::format_duration(song.duration_ms)).as_ptr(),
                -1,
                &mut r_dur,
                DT_RIGHT | DT_VCENTER | DT_SINGLELINE,
            );
        }
    }

    #[allow(clippy::too_many_arguments)]
    unsafe fn paint_kg_search_rows(
        mem_dc: HDC,
        width: i32,
        height: i32,
        font_small: HGDIOBJ,
        font_body: HGDIOBJ,
        font_body_bold: HGDIOBJ,
        col_y: i32,
        app: &KunyinApp,
    ) {
        SelectObject(mem_dc, font_small);
        SetTextColor(mem_dc, rgb(130, 130, 140));
        let mut c1 = RECT { left: 240, top: col_y, right: 270, bottom: col_y + 20 };
        let mut c2 = RECT { left: 270, top: col_y, right: 560, bottom: col_y + 20 };
        let mut c3 = RECT { left: 560, top: col_y, right: 740, bottom: col_y + 20 };
        let mut c4 = RECT { left: 740, top: col_y, right: 920, bottom: col_y + 20 };
        let mut c5 = RECT { left: width - 100, top: col_y, right: width - 40, bottom: col_y + 20 };
        DrawTextW(mem_dc, to_wide("#").as_ptr(), -1, &mut c1, DT_LEFT | DT_SINGLELINE);
        DrawTextW(mem_dc, to_wide("曲目标题").as_ptr(), -1, &mut c2, DT_LEFT | DT_SINGLELINE);
        DrawTextW(mem_dc, to_wide("歌手").as_ptr(), -1, &mut c3, DT_LEFT | DT_SINGLELINE);
        DrawTextW(mem_dc, to_wide("专辑 · 音质").as_ptr(), -1, &mut c4, DT_LEFT | DT_SINGLELINE);
        DrawTextW(mem_dc, to_wide("时长").as_ptr(), -1, &mut c5, DT_RIGHT | DT_SINGLELINE);

        SelectObject(mem_dc, font_small);
        SetTextColor(mem_dc, rgb(130, 130, 140));
        let total = format!("共 {} 首", app.state.kg_search_total);
        let mut total_rect = kg_search_total_rect(width);
        DrawTextW(
            mem_dc,
            to_wide(&total).as_ptr(),
            -1,
            &mut total_rect,
            DT_RIGHT | DT_SINGLELINE,
        );

        let start_index = app.state.search_offset_for_view(crate::state::AppState::search_visible_rows(height));
        for (idx, song) in app.state.kg_search_results.iter().enumerate().skip(start_index) {
            let row_top = col_y + 28 + (idx - start_index) as i32 * 48;
            if row_top + 48 > height - 80 {
                break;
            }
            SelectObject(mem_dc, font_body);
            SetTextColor(mem_dc, rgb(120, 120, 130));
            let mut index_rect = RECT { left: 240, top: row_top, right: 265, bottom: row_top + 44 };
            DrawTextW(mem_dc, to_wide(&format!("{:02}", idx + 1)).as_ptr(), -1, &mut index_rect, DT_LEFT | DT_VCENTER | DT_SINGLELINE);

            SelectObject(mem_dc, font_body_bold);
            SetTextColor(mem_dc, rgb(245, 245, 247));
            let mut title_rect = RECT { left: 270, top: row_top, right: 550, bottom: row_top + 44 };
            DrawTextW(mem_dc, to_wide(&song.title).as_ptr(), -1, &mut title_rect, DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);

            SelectObject(mem_dc, font_body);
            SetTextColor(mem_dc, rgb(160, 160, 170));
            let mut artist_rect = RECT { left: 560, top: row_top, right: 730, bottom: row_top + 44 };
            DrawTextW(mem_dc, to_wide(&song.artist).as_ptr(), -1, &mut artist_rect, DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
            let mut album_rect = RECT { left: 740, top: row_top, right: 920, bottom: row_top + 44 };
            let album_quality = if song.quality.is_empty() {
                song.album.clone()
            } else if song.album.is_empty() {
                song.quality.clone()
            } else {
                format!("{} · {}", song.album, song.quality)
            };
            DrawTextW(mem_dc, to_wide(&album_quality).as_ptr(), -1, &mut album_rect, DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
            let mut duration_rect = RECT { left: width - 100, top: row_top, right: width - 40, bottom: row_top + 44 };
            DrawTextW(mem_dc, to_wide(&PlayerBarView::format_duration(song.duration_ms)).as_ptr(), -1, &mut duration_rect, DT_RIGHT | DT_VCENTER | DT_SINGLELINE);
        }
    }

    #[allow(clippy::too_many_arguments)]
    unsafe fn paint_kw_search_rows(
        mem_dc: HDC,
        width: i32,
        height: i32,
        font_small: HGDIOBJ,
        font_body: HGDIOBJ,
        font_body_bold: HGDIOBJ,
        col_y: i32,
        app: &KunyinApp,
    ) {
        SelectObject(mem_dc, font_small);
        SetTextColor(mem_dc, rgb(130, 130, 140));
        let mut c1 = RECT { left: 240, top: col_y, right: 270, bottom: col_y + 20 };
        let mut c2 = RECT { left: 270, top: col_y, right: 560, bottom: col_y + 20 };
        let mut c3 = RECT { left: 560, top: col_y, right: 740, bottom: col_y + 20 };
        let mut c4 = RECT { left: 740, top: col_y, right: 920, bottom: col_y + 20 };
        let mut c5 = RECT { left: width - 100, top: col_y, right: width - 40, bottom: col_y + 20 };
        DrawTextW(mem_dc, to_wide("#").as_ptr(), -1, &mut c1, DT_LEFT | DT_SINGLELINE);
        DrawTextW(mem_dc, to_wide("曲目标题").as_ptr(), -1, &mut c2, DT_LEFT | DT_SINGLELINE);
        DrawTextW(mem_dc, to_wide("歌手").as_ptr(), -1, &mut c3, DT_LEFT | DT_SINGLELINE);
        DrawTextW(mem_dc, to_wide("专辑 · 音质").as_ptr(), -1, &mut c4, DT_LEFT | DT_SINGLELINE);
        DrawTextW(mem_dc, to_wide("时长").as_ptr(), -1, &mut c5, DT_RIGHT | DT_SINGLELINE);

        SelectObject(mem_dc, font_small);
        SetTextColor(mem_dc, rgb(130, 130, 140));
        let total = if app.state.kw_playback_loading {
            "正在获取播放地址…".to_string()
        } else if let Some(error) = app.state.kw_playback_error.as_deref() {
            error.to_string()
        } else {
            format!("共 {} 首", app.state.kw_search_total)
        };
        let mut total_rect = kg_search_total_rect(width);
        SetTextColor(
            mem_dc,
            if app.state.kw_playback_error.is_some() {
                rgb(255, 100, 92)
            } else {
                rgb(130, 130, 140)
            },
        );
        DrawTextW(mem_dc, to_wide(&total).as_ptr(), -1, &mut total_rect, DT_RIGHT | DT_SINGLELINE);

        let start_index = app.state.search_offset_for_view(crate::state::AppState::search_visible_rows(height));
        for (idx, song) in app.state.kw_search_results.iter().enumerate().skip(start_index) {
            let row_top = col_y + 28 + (idx - start_index) as i32 * 48;
            if row_top + 48 > height - 80 {
                break;
            }
            SelectObject(mem_dc, font_body);
            SetTextColor(mem_dc, rgb(120, 120, 130));
            let mut index_rect = RECT { left: 240, top: row_top, right: 265, bottom: row_top + 44 };
            DrawTextW(mem_dc, to_wide(&format!("{:02}", idx + 1)).as_ptr(), -1, &mut index_rect, DT_LEFT | DT_VCENTER | DT_SINGLELINE);

            SelectObject(mem_dc, font_body_bold);
            SetTextColor(mem_dc, rgb(245, 245, 247));
            let mut title_rect = RECT { left: 270, top: row_top, right: 550, bottom: row_top + 44 };
            DrawTextW(mem_dc, to_wide(&song.title).as_ptr(), -1, &mut title_rect, DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);

            SelectObject(mem_dc, font_body);
            SetTextColor(mem_dc, rgb(160, 160, 170));
            let mut artist_rect = RECT { left: 560, top: row_top, right: 730, bottom: row_top + 44 };
            DrawTextW(mem_dc, to_wide(&song.artist).as_ptr(), -1, &mut artist_rect, DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
            let mut album_rect = RECT { left: 740, top: row_top, right: 920, bottom: row_top + 44 };
            let album_quality = if song.quality.is_empty() {
                song.album.clone()
            } else if song.album.is_empty() {
                song.quality.clone()
            } else {
                format!("{} · {}", song.album, song.quality)
            };
            DrawTextW(mem_dc, to_wide(&album_quality).as_ptr(), -1, &mut album_rect, DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
            let mut duration_rect = RECT { left: width - 100, top: row_top, right: width - 40, bottom: row_top + 44 };
            DrawTextW(mem_dc, to_wide(&PlayerBarView::format_duration(song.duration_ms)).as_ptr(), -1, &mut duration_rect, DT_RIGHT | DT_VCENTER | DT_SINGLELINE);
        }
    }

    #[allow(clippy::too_many_arguments)]
    unsafe fn paint_qq_search_rows(
        mem_dc: HDC,
        width: i32,
        height: i32,
        font_small: HGDIOBJ,
        font_body: HGDIOBJ,
        font_body_bold: HGDIOBJ,
        col_y: i32,
        app: &KunyinApp,
    ) {
        SelectObject(mem_dc, font_small);
        SetTextColor(mem_dc, rgb(130, 130, 140));
        let mut c1 = RECT {
            left: 240,
            top: col_y,
            right: 270,
            bottom: col_y + 20,
        };
        let mut c2 = RECT {
            left: 270,
            top: col_y,
            right: 560,
            bottom: col_y + 20,
        };
        let mut c3 = RECT {
            left: 560,
            top: col_y,
            right: 740,
            bottom: col_y + 20,
        };
        let mut c4 = RECT {
            left: 740,
            top: col_y,
            right: 920,
            bottom: col_y + 20,
        };
        let mut c5 = RECT {
            left: width - 100,
            top: col_y,
            right: width - 40,
            bottom: col_y + 20,
        };
        DrawTextW(
            mem_dc,
            to_wide("#").as_ptr(),
            -1,
            &mut c1,
            DT_LEFT | DT_SINGLELINE,
        );
        DrawTextW(
            mem_dc,
            to_wide("曲目标题").as_ptr(),
            -1,
            &mut c2,
            DT_LEFT | DT_SINGLELINE,
        );
        DrawTextW(
            mem_dc,
            to_wide("歌手").as_ptr(),
            -1,
            &mut c3,
            DT_LEFT | DT_SINGLELINE,
        );
        DrawTextW(
            mem_dc,
            to_wide("专辑 · 音质").as_ptr(),
            -1,
            &mut c4,
            DT_LEFT | DT_SINGLELINE,
        );
        DrawTextW(
            mem_dc,
            to_wide("时长").as_ptr(),
            -1,
            &mut c5,
            DT_RIGHT | DT_SINGLELINE,
        );

        SelectObject(mem_dc, font_small);
        SetTextColor(mem_dc, rgb(130, 130, 140));
        // QQ 搜索响应不含 total，只能用本页条数。
        let total = if app.state.qq_playback_loading {
            "正在获取播放地址…".to_string()
        } else if let Some(error) = app.state.qq_playback_error.as_deref() {
            error.to_string()
        } else {
            format!("已找到 {} 首", app.state.qq_search_results.len())
        };
        let mut total_rect = kg_search_total_rect(width);
        SetTextColor(
            mem_dc,
            if app.state.qq_playback_error.is_some() {
                rgb(255, 100, 92)
            } else {
                rgb(130, 130, 140)
            },
        );
        DrawTextW(
            mem_dc,
            to_wide(&total).as_ptr(),
            -1,
            &mut total_rect,
            DT_RIGHT | DT_SINGLELINE,
        );

        let start_index = app.state.search_offset_for_view(crate::state::AppState::search_visible_rows(height));
        for (idx, song) in app.state.qq_search_results.iter().enumerate().skip(start_index) {
            let row_top = col_y + 28 + (idx - start_index) as i32 * 48;
            if row_top + 48 > height - 80 {
                break;
            }
            SelectObject(mem_dc, font_body);
            SetTextColor(mem_dc, rgb(120, 120, 130));
            let mut index_rect = RECT {
                left: 240,
                top: row_top,
                right: 265,
                bottom: row_top + 44,
            };
            DrawTextW(
                mem_dc,
                to_wide(&format!("{:02}", idx + 1)).as_ptr(),
                -1,
                &mut index_rect,
                DT_LEFT | DT_VCENTER | DT_SINGLELINE,
            );

            SelectObject(mem_dc, font_body_bold);
            SetTextColor(mem_dc, rgb(245, 245, 247));
            let mut title_rect = RECT {
                left: 270,
                top: row_top,
                right: 550,
                bottom: row_top + 44,
            };
            DrawTextW(
                mem_dc,
                to_wide(&song.title).as_ptr(),
                -1,
                &mut title_rect,
                DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
            );

            SelectObject(mem_dc, font_body);
            SetTextColor(mem_dc, rgb(160, 160, 170));
            let mut artist_rect = RECT {
                left: 560,
                top: row_top,
                right: 730,
                bottom: row_top + 44,
            };
            DrawTextW(
                mem_dc,
                to_wide(&song.artist).as_ptr(),
                -1,
                &mut artist_rect,
                DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
            );
            let mut album_rect = RECT {
                left: 740,
                top: row_top,
                right: 920,
                bottom: row_top + 44,
            };
            let album_quality = if song.quality.is_empty() {
                song.album.clone()
            } else if song.album.is_empty() {
                song.quality.clone()
            } else {
                format!("{} · {}", song.album, song.quality)
            };
            DrawTextW(
                mem_dc,
                to_wide(&album_quality).as_ptr(),
                -1,
                &mut album_rect,
                DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
            );
            let mut duration_rect = RECT {
                left: width - 100,
                top: row_top,
                right: width - 40,
                bottom: row_top + 44,
            };
            DrawTextW(
                mem_dc,
                to_wide(&PlayerBarView::format_duration(song.duration_ms)).as_ptr(),
                -1,
                &mut duration_rect,
                DT_RIGHT | DT_VCENTER | DT_SINGLELINE,
            );
        }
    }

    #[allow(clippy::too_many_arguments)]
    unsafe fn paint_wy_search_rows(
        mem_dc: HDC,
        width: i32,
        height: i32,
        font_small: HGDIOBJ,
        font_body: HGDIOBJ,
        font_body_bold: HGDIOBJ,
        col_y: i32,
        app: &KunyinApp,
    ) {
        SelectObject(mem_dc, font_small);
        SetTextColor(mem_dc, rgb(130, 130, 140));
        let mut c1 = RECT {
            left: 240,
            top: col_y,
            right: 270,
            bottom: col_y + 20,
        };
        let mut c2 = RECT {
            left: 270,
            top: col_y,
            right: 560,
            bottom: col_y + 20,
        };
        let mut c3 = RECT {
            left: 560,
            top: col_y,
            right: 740,
            bottom: col_y + 20,
        };
        let mut c4 = RECT {
            left: 740,
            top: col_y,
            right: 920,
            bottom: col_y + 20,
        };
        let mut c5 = RECT {
            left: width - 100,
            top: col_y,
            right: width - 40,
            bottom: col_y + 20,
        };
        DrawTextW(
            mem_dc,
            to_wide("#").as_ptr(),
            -1,
            &mut c1,
            DT_LEFT | DT_SINGLELINE,
        );
        DrawTextW(
            mem_dc,
            to_wide("曲目标题").as_ptr(),
            -1,
            &mut c2,
            DT_LEFT | DT_SINGLELINE,
        );
        DrawTextW(
            mem_dc,
            to_wide("歌手").as_ptr(),
            -1,
            &mut c3,
            DT_LEFT | DT_SINGLELINE,
        );
        DrawTextW(
            mem_dc,
            to_wide("专辑 · 音质").as_ptr(),
            -1,
            &mut c4,
            DT_LEFT | DT_SINGLELINE,
        );
        DrawTextW(
            mem_dc,
            to_wide("时长").as_ptr(),
            -1,
            &mut c5,
            DT_RIGHT | DT_SINGLELINE,
        );

        SelectObject(mem_dc, font_small);
        SetTextColor(mem_dc, rgb(130, 130, 140));
        let total = if app.state.wy_playback_loading {
            "正在获取播放地址…".to_string()
        } else if let Some(error) = app.state.wy_playback_error.as_deref() {
            error.to_string()
        } else {
            format!("共 {} 首", app.state.wy_search_total)
        };
        let mut total_rect = kg_search_total_rect(width);
        SetTextColor(
            mem_dc,
            if app.state.wy_playback_error.is_some() {
                rgb(255, 100, 92)
            } else {
                rgb(130, 130, 140)
            },
        );
        DrawTextW(
            mem_dc,
            to_wide(&total).as_ptr(),
            -1,
            &mut total_rect,
            DT_RIGHT | DT_SINGLELINE,
        );

        let start_index = app.state.search_offset_for_view(crate::state::AppState::search_visible_rows(height));
        for (idx, song) in app.state.wy_search_results.iter().enumerate().skip(start_index) {
            let row_top = col_y + 28 + (idx - start_index) as i32 * 48;
            if row_top + 48 > height - 80 {
                break;
            }
            SelectObject(mem_dc, font_body);
            SetTextColor(mem_dc, rgb(120, 120, 130));
            let mut index_rect = RECT {
                left: 240,
                top: row_top,
                right: 265,
                bottom: row_top + 44,
            };
            DrawTextW(
                mem_dc,
                to_wide(&format!("{:02}", idx + 1)).as_ptr(),
                -1,
                &mut index_rect,
                DT_LEFT | DT_VCENTER | DT_SINGLELINE,
            );

            SelectObject(mem_dc, font_body_bold);
            SetTextColor(mem_dc, rgb(245, 245, 247));
            let mut title_rect = RECT {
                left: 270,
                top: row_top,
                right: 550,
                bottom: row_top + 44,
            };
            DrawTextW(
                mem_dc,
                to_wide(&song.title).as_ptr(),
                -1,
                &mut title_rect,
                DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
            );

            SelectObject(mem_dc, font_body);
            SetTextColor(mem_dc, rgb(160, 160, 170));
            let mut artist_rect = RECT {
                left: 560,
                top: row_top,
                right: 730,
                bottom: row_top + 44,
            };
            DrawTextW(
                mem_dc,
                to_wide(&song.artist).as_ptr(),
                -1,
                &mut artist_rect,
                DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
            );
            let mut album_rect = RECT {
                left: 740,
                top: row_top,
                right: 920,
                bottom: row_top + 44,
            };
            let album_quality = if song.quality.is_empty() {
                song.album.clone()
            } else if song.album.is_empty() {
                song.quality.clone()
            } else {
                format!("{} · {}", song.album, song.quality)
            };
            DrawTextW(
                mem_dc,
                to_wide(&album_quality).as_ptr(),
                -1,
                &mut album_rect,
                DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
            );
            let mut duration_rect = RECT {
                left: width - 100,
                top: row_top,
                right: width - 40,
                bottom: row_top + 44,
            };
            DrawTextW(
                mem_dc,
                to_wide(&PlayerBarView::format_duration(song.duration_ms)).as_ptr(),
                -1,
                &mut duration_rect,
                DT_RIGHT | DT_VCENTER | DT_SINGLELINE,
            );
        }
    }

    unsafe fn paint_window(hwnd: HWND, hdc: HDC) {
        let mut rect: RECT = std::mem::zeroed();
        GetClientRect(hwnd, &mut rect);
        let width = rect.right;
        let height = rect.bottom;
        if width <= 0 || height <= 0 {
            return;
        }

        // Create Memory DC & Bitmap for double-buffering
        let mem_dc = CreateCompatibleDC(hdc);
        let mem_bitmap = CreateCompatibleBitmap(hdc, width, height);
        let old_bitmap = SelectObject(mem_dc, mem_bitmap);

        // Fonts
        let font_title = CreateFontW(
            -20, 0, 0, 0, 700, 0, 0, 0, 1, 0, 0, 5, 0,
            to_wide("Microsoft YaHei UI").as_ptr(),
        );
        let font_body = CreateFontW(
            -13, 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 5, 0,
            to_wide("Microsoft YaHei UI").as_ptr(),
        );
        let font_body_bold = CreateFontW(
            -13, 0, 0, 0, 600, 0, 0, 0, 1, 0, 0, 5, 0,
            to_wide("Microsoft YaHei UI").as_ptr(),
        );
        let font_small = CreateFontW(
            -11, 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 5, 0,
            to_wide("Microsoft YaHei UI").as_ptr(),
        );

        let guard = APP_INSTANCE.lock().ok();
        let app = guard.as_ref().and_then(|g| g.as_ref());

        // 1. Overall Background: Apple Dark #0F0F12
        let bg_brush = CreateSolidBrush(rgb(15, 15, 18));
        FillRect(mem_dc, &rect, bg_brush);
        DeleteObject(bg_brush);

        // 2. Sidebar (Width: 220px, Height: height - 80)
        let sidebar_rect = RECT {
            left: 0,
            top: 0,
            right: 220,
            bottom: height - 80,
        };
        let sidebar_brush = CreateSolidBrush(rgb(22, 22, 26));
        FillRect(mem_dc, &sidebar_rect, sidebar_brush);
        DeleteObject(sidebar_brush);

        // Sidebar 1px Right Divider
        let div_brush = CreateSolidBrush(rgb(38, 38, 44));
        let div_rect = RECT {
            left: 219,
            top: 0,
            right: 220,
            bottom: height - 80,
        };
        FillRect(mem_dc, &div_rect, div_brush);
        DeleteObject(div_brush);

        // Sidebar Title
        SelectObject(mem_dc, font_title);
        SetBkMode(mem_dc, TRANSPARENT as i32);
        SetTextColor(mem_dc, rgb(255, 255, 255));
        let title_text = to_wide("昆音 KUNYIN");
        let mut title_rect = RECT {
            left: 24,
            top: 20,
            right: 210,
            bottom: 50,
        };
        DrawTextW(
            mem_dc,
            title_text.as_ptr(),
            -1,
            &mut title_rect,
            DT_LEFT | DT_SINGLELINE | DT_NOPREFIX,
        );

        // Sidebar Navigation Items
        let current_route = app
            .map(|a| a.state.current_route.clone())
            .unwrap_or(AppRoute::Discover);
        let nav_items = [
            ("发现音乐", AppRoute::Discover),
            ("音乐搜索", AppRoute::Search),
            ("本地曲库", AppRoute::Library),
            ("试听列表", AppRoute::Trial),
            ("我的收藏", AppRoute::Favorites),
            ("歌词视窗", AppRoute::Lyrics),
            ("音频设置", AppRoute::Settings),
        ];

        let start_y = 70;
        let item_height = 42;
        for (i, (title, route)) in nav_items.into_iter().enumerate() {
            let item_top = start_y + (i as i32) * item_height;
            let is_active = route == current_route;

            if is_active {
                // Active Capsule selection pill
                let pill_brush = CreateSolidBrush(rgb(28, 54, 90));
                let pill_rect = RECT {
                    left: 14,
                    top: item_top + 3,
                    right: 206,
                    bottom: item_top + 35,
                };
                let rgn = RoundRect(
                    mem_dc,
                    pill_rect.left,
                    pill_rect.top,
                    pill_rect.right,
                    pill_rect.bottom,
                    14,
                    14,
                );
                let _ = rgn;
                FillRect(mem_dc, &pill_rect, pill_brush);
                DeleteObject(pill_brush);

                SelectObject(mem_dc, font_body_bold);
                SetTextColor(mem_dc, rgb(10, 132, 255)); // Apple Blue
            } else {
                SelectObject(mem_dc, font_body);
                SetTextColor(mem_dc, rgb(160, 160, 168)); // Muted Text
            }

            let mut text_rect = RECT {
                left: 28,
                top: item_top,
                right: 200,
                bottom: item_top + item_height,
            };
            let text_wide = to_wide(title);
            DrawTextW(
                mem_dc,
                text_wide.as_ptr(),
                -1,
                &mut text_rect,
                DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
            );
        }

        // 3. Top Toolbar (x: 220 .. width, height: 52)
        let toolbar_rect = RECT {
            left: 220,
            top: 0,
            right: width,
            bottom: 52,
        };
        let toolbar_brush = CreateSolidBrush(rgb(20, 20, 24));
        FillRect(mem_dc, &toolbar_rect, toolbar_brush);
        DeleteObject(toolbar_brush);

        // Toolbar bottom 1px divider
        let tb_div_brush = CreateSolidBrush(rgb(38, 38, 44));
        let tb_div_rect = RECT {
            left: 220,
            top: 51,
            right: width,
            bottom: 52,
        };
        FillRect(mem_dc, &tb_div_rect, tb_div_brush);
        DeleteObject(tb_div_brush);

        // Search Pill in Toolbar
        let search_brush = CreateSolidBrush(rgb(32, 32, 38));
        let search_rect = RECT {
            left: 240,
            top: 10,
            right: 520.min(width - 240),
            bottom: 42,
        };
        FillRect(mem_dc, &search_rect, search_brush);
        DeleteObject(search_brush);

        SelectObject(mem_dc, font_body);
        SetTextColor(mem_dc, rgb(120, 120, 130));
        let mut search_text_rect = RECT {
            left: 254,
            top: 10,
            right: 510.min(width - 240),
            bottom: 42,
        };
        let (search_text, search_color) = app
            .map(|app| {
                let query = app.state.search_query.as_str();
                let focused = app.state.search_focused;
                if query.is_empty() {
                    (
                        if focused {
                            "| 搜索已导入曲目...".to_string()
                        } else {
                            "搜索已导入曲目...".to_string()
                        },
                        rgb(120, 120, 130),
                    )
                } else {
                    (
                        format!("{query}{}", if focused { "|" } else { "" }),
                        rgb(235, 235, 240),
                    )
                }
            })
            .unwrap_or_else(|| ("搜索已导入曲目...".to_string(), rgb(120, 120, 130)));
        SetTextColor(mem_dc, search_color);
        DrawTextW(
            mem_dc,
            to_wide(&search_text).as_ptr(),
            -1,
            &mut search_text_rect,
            DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
        );

        let open_brush = CreateSolidBrush(rgb(32, 32, 38));
        let open_rect = RECT {
            left: 530,
            top: 12,
            right: 620,
            bottom: 40,
        };
        FillRect(mem_dc, &open_rect, open_brush);
        DeleteObject(open_brush);
        SelectObject(mem_dc, font_small);
        SetTextColor(mem_dc, rgb(160, 160, 170));
        let mut open_text_rect = open_rect;
        let open_text = to_wide("打开本地音频");
        DrawTextW(
            mem_dc,
            open_text.as_ptr(),
            -1,
            &mut open_text_rect,
            DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
        );

        // Mini Player Toggle Pill in Toolbar (x: width - 570 .. width - 430)
        let is_mini = app.map(|a| a.state.window_mode == WindowDisplayMode::MiniPlayer).unwrap_or(false);
        let mp_brush = CreateSolidBrush(if is_mini { rgb(28, 54, 90) } else { rgb(32, 32, 38) });
        let mp_rect = RECT {
            left: width - 570,
            top: 12,
            right: width - 430,
            bottom: 40,
        };
        FillRect(mem_dc, &mp_rect, mp_brush);
        DeleteObject(mp_brush);

        SelectObject(mem_dc, font_small);
        SetTextColor(mem_dc, if is_mini { rgb(10, 132, 255) } else { rgb(160, 160, 170) });
        let mut mp_text_rect = mp_rect;
        let mp_text = to_wide(if is_mini { "◲ 退出迷你模式" } else { "◱ 迷你小窗模式" });
        DrawTextW(
            mem_dc,
            mp_text.as_ptr(),
            -1,
            &mut mp_text_rect,
            DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
        );

        // Desktop Lyric Toggle Pill in Toolbar (x: width - 420 .. width - 280)
        let dl_active = app.map(|a| a.state.desktop_lyric_visible).unwrap_or(false);
        let dl_brush = CreateSolidBrush(if dl_active { rgb(28, 54, 90) } else { rgb(32, 32, 38) });
        let dl_rect = RECT {
            left: width - 420,
            top: 12,
            right: width - 280,
            bottom: 40,
        };
        FillRect(mem_dc, &dl_rect, dl_brush);
        DeleteObject(dl_brush);

        SelectObject(mem_dc, font_small);
        SetTextColor(mem_dc, if dl_active { rgb(10, 132, 255) } else { rgb(160, 160, 170) });
        let mut dl_text_rect = dl_rect;
        let dl_text = to_wide(if dl_active { "★ 桌面歌词: 开启" } else { "☆ 桌面歌词: 关闭" });
        DrawTextW(
            mem_dc,
            dl_text.as_ptr(),
            -1,
            &mut dl_text_rect,
            DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
        );

        // Engine Status Pill in Toolbar
        let badge_brush = CreateSolidBrush(rgb(22, 40, 32));
        let badge_rect = RECT {
            left: width - 260,
            top: 12,
            right: width - 20,
            bottom: 40,
        };
        FillRect(mem_dc, &badge_rect, badge_brush);
        DeleteObject(badge_brush);

        SelectObject(mem_dc, font_small);
        SetTextColor(mem_dc, rgb(52, 199, 89)); // Apple Green
        let mut badge_text_rect = badge_rect;
        let badge_text = to_wide("● WASAPI 独占直通 · 48kHz 24bit");
        DrawTextW(
            mem_dc,
            badge_text.as_ptr(),
            -1,
            &mut badge_text_rect,
            DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
        );

        // 4. Main View (x: 220 .. width, y: 52 .. height - 80)
        SelectObject(mem_dc, font_title);
        SetTextColor(mem_dc, rgb(255, 255, 255));
        let view_title = match current_route {
            AppRoute::Discover => "发现精选曲目 · 每日推荐",
            AppRoute::Search => "音乐搜索",
            AppRoute::Library => "本地无损曲库",
            AppRoute::Trial => "试听列表",
            AppRoute::Favorites => "我的收藏",
            AppRoute::Lyrics => "实时逐字歌词视窗",
            AppRoute::Settings => "音频引擎与 10 段图示均衡器",
            _ => "音乐精选列表",
        };
        let mut v_title_rect = RECT {
            left: 240,
            top: 68,
            right: width - 40,
            bottom: 100,
        };
        let v_title_wide = to_wide(view_title);
        DrawTextW(
            mem_dc,
            v_title_wide.as_ptr(),
            -1,
            &mut v_title_rect,
            DT_LEFT | DT_SINGLELINE | DT_NOPREFIX,
        );

        match &current_route {
            AppRoute::Lyrics => {
                let lines = app
                    .map(|app_ref| app_ref.state.lyrics_lines.clone())
                    .unwrap_or_default();

                let cur_pos = app.map(|a| a.state.snapshot().position_ms).unwrap_or(0);
                let model = crate::components::LyricViewModel::new(lines);
                let viewport = model.build_viewport(cur_pos, 7);

                let l_top = 130;
                let l_height = 56;
                if let Some(message) = model.empty_state_message() {
                    SelectObject(mem_dc, font_body);
                    SetTextColor(mem_dc, rgb(142, 142, 147));
                    let mut empty_rect = RECT {
                        left: 240,
                        top: l_top,
                        right: width - 40,
                        bottom: height - 80,
                    };
                    DrawTextW(
                        mem_dc,
                        to_wide(message).as_ptr(),
                        -1,
                        &mut empty_rect,
                        DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
                    );
                } else {
                    for (idx, item) in viewport.into_iter().enumerate() {
                        let row_y = l_top + (idx as i32) * l_height;
                        if row_y + l_height > height - 80 {
                            break;
                        }

                        if item.is_active {
                            SelectObject(mem_dc, font_title);
                            SetTextColor(mem_dc, rgb(232, 192, 131)); // Gold active accent #E8C083
                        } else {
                            SelectObject(mem_dc, font_body);
                            SetTextColor(mem_dc, rgb(142, 142, 147)); // Secondary muted
                        }

                        let mut r_line = RECT {
                            left: 240,
                            top: row_y,
                            right: width - 40,
                            bottom: row_y + l_height,
                        };
                        DrawTextW(
                            mem_dc,
                            to_wide(&item.text).as_ptr(),
                            -1,
                            &mut r_line,
                            DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
                        );
                    }
                }
            }
            AppRoute::Discover => {
                // 1. Hero Banner Card (每日推荐与心动模式)
                let hero_brush = CreateSolidBrush(rgb(26, 32, 46));
                let hero_rect = RECT {
                    left: 240,
                    top: 105,
                    right: width - 40,
                    bottom: 180,
                };
                FillRect(mem_dc, &hero_rect, hero_brush);
                DeleteObject(hero_brush);

                SelectObject(mem_dc, font_small);
                SetTextColor(mem_dc, rgb(232, 192, 131)); // Gold eyebrow
                let mut eb_rect = RECT { left: 256, top: 114, right: width - 260, bottom: 130 };
                DrawTextW(mem_dc, to_wide("FOR YOU · LOCAL ONLY").as_ptr(), -1, &mut eb_rect, DT_LEFT | DT_SINGLELINE);

                SelectObject(mem_dc, font_body_bold);
                SetTextColor(mem_dc, rgb(255, 255, 255));
                let mut h_title_rect = RECT { left: 256, top: 132, right: width - 260, bottom: 152 };
                DrawTextW(mem_dc, to_wide("每日精选与心动模式 · 隐私离线").as_ptr(), -1, &mut h_title_rect, DT_LEFT | DT_SINGLELINE);

                SelectObject(mem_dc, font_small);
                SetTextColor(mem_dc, rgb(150, 150, 160));
                let mut h_desc_rect = RECT { left: 256, top: 154, right: width - 260, bottom: 172 };
                DrawTextW(mem_dc, to_wide("基于本地曲库偏好与完成度生成，不上传任何收听数据").as_ptr(), -1, &mut h_desc_rect, DT_LEFT | DT_SINGLELINE);

                // Heartbeat pill button in Hero card
                let hb_active = app.map(|a| a.state.recommend.is_heartbeat_active).unwrap_or(false);
                let hb_brush = CreateSolidBrush(if hb_active { rgb(220, 38, 70) } else { rgb(40, 44, 58) });
                let hb_rect = RECT {
                    left: width - 240,
                    top: 120,
                    right: width - 60,
                    bottom: 160,
                };
                FillRect(mem_dc, &hb_rect, hb_brush);
                DeleteObject(hb_brush);

                SelectObject(mem_dc, font_small);
                SetTextColor(mem_dc, rgb(255, 255, 255));
                let mut hb_t_rect = hb_rect;
                let hb_label = to_wide(if hb_active { "♥ 心动模式: 开启" } else { "♡ 开启心动模式" });
                DrawTextW(mem_dc, hb_label.as_ptr(), -1, &mut hb_t_rect, DT_CENTER | DT_VCENTER | DT_SINGLELINE);

                // 2. Curated Playlists section title
                SelectObject(mem_dc, font_body_bold);
                SetTextColor(mem_dc, rgb(255, 255, 255));
                let mut pl_sec_rect = RECT { left: 240, top: 194, right: width - 40, bottom: 216 };
                DrawTextW(mem_dc, to_wide("推荐歌单 · 智能雷达").as_ptr(), -1, &mut pl_sec_rect, DT_LEFT | DT_SINGLELINE);

                // 4 Curated Cards Grid
                let default_rec = crate::components::RecommendViewModel::default_curated();
                let rec_ref = app.map(|a| &a.state.recommend).unwrap_or(&default_rec);
                for (i, card) in rec_ref.curated_playlists.iter().enumerate().take(4) {
                    let c_left = 240 + (i as i32) * 185;
                    let c_right = (c_left + 175).min(width - 40);
                    let c_brush = CreateSolidBrush(rgb(32, 34, 44));
                    let c_rect = RECT { left: c_left, top: 220, right: c_right, bottom: 284 };
                    FillRect(mem_dc, &c_rect, c_brush);
                    DeleteObject(c_brush);

                    SelectObject(mem_dc, font_body_bold);
                    SetTextColor(mem_dc, rgb(10, 132, 255));
                    let mut ic_rect = RECT { left: c_left + 10, top: 226, right: c_left + 35, bottom: 250 };
                    DrawTextW(mem_dc, to_wide("♫").as_ptr(), -1, &mut ic_rect, DT_LEFT | DT_SINGLELINE);

                    SelectObject(mem_dc, font_small);
                    SetTextColor(mem_dc, rgb(240, 240, 245));
                    let mut t_rect = RECT { left: c_left + 38, top: 228, right: c_right - 8, bottom: 250 };
                    DrawTextW(mem_dc, to_wide(&card.title).as_ptr(), -1, &mut t_rect, DT_LEFT | DT_SINGLELINE | DT_NOPREFIX);

                    SetTextColor(mem_dc, rgb(140, 140, 150));
                    let mut b_rect = RECT { left: c_left + 10, top: 254, right: c_right - 8, bottom: 278 };
                    let badge_str = format!("{} · {}", card.formatted_play_count(), card.category);
                    DrawTextW(mem_dc, to_wide(&badge_str).as_ptr(), -1, &mut b_rect, DT_LEFT | DT_SINGLELINE);
                }

                // 3. New Releases section title
                SelectObject(mem_dc, font_body_bold);
                SetTextColor(mem_dc, rgb(255, 255, 255));
                let mut nr_sec_rect = RECT { left: 240, top: 298, right: width - 40, bottom: 318 };
                DrawTextW(mem_dc, to_wide("新歌速递 · 多源首发").as_ptr(), -1, &mut nr_sec_rect, DT_LEFT | DT_SINGLELINE);

                // New release rows
                for (i, rel) in rec_ref.new_releases.iter().enumerate().take(3) {
                    let r_top = 324 + (i as i32) * 44;
                    let r_brush = CreateSolidBrush(rgb(25, 27, 34));
                    let row_rect = RECT { left: 240, top: r_top, right: width - 40, bottom: r_top + 40 };
                    FillRect(mem_dc, &row_rect, r_brush);
                    DeleteObject(r_brush);

                    SelectObject(mem_dc, font_body);
                    SetTextColor(mem_dc, rgb(255, 255, 255));
                    let mut title_r = RECT { left: 256, top: r_top + 8, right: 520, bottom: r_top + 32 };
                    DrawTextW(mem_dc, to_wide(&rel.title).as_ptr(), -1, &mut title_r, DT_LEFT | DT_SINGLELINE | DT_NOPREFIX);

                    SetTextColor(mem_dc, rgb(150, 150, 160));
                    let mut art_r = RECT { left: 530, top: r_top + 8, right: 700, bottom: r_top + 32 };
                    DrawTextW(mem_dc, to_wide(&rel.artist).as_ptr(), -1, &mut art_r, DT_LEFT | DT_SINGLELINE | DT_NOPREFIX);

                    // Badge (Hi-Res / FLAC / SQ)
                    let badge_b = CreateSolidBrush(rgb(20, 48, 36));
                    let badge_box = RECT { left: width - 130, top: r_top + 9, right: width - 60, bottom: r_top + 31 };
                    FillRect(mem_dc, &badge_box, badge_b);
                    DeleteObject(badge_b);

                    SelectObject(mem_dc, font_small);
                    SetTextColor(mem_dc, rgb(52, 199, 89)); // Green
                    let mut b_text_r = badge_box;
                    DrawTextW(mem_dc, to_wide(&rel.badge).as_ptr(), -1, &mut b_text_r, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
                }
            }
            AppRoute::Playlist(_) => {
                // Playlist Header
                let pl_ref = app.and_then(|a| a.state.selected_playlist.as_ref());
                let title = pl_ref.map(|p| p.title.as_str()).unwrap_or("华语流行黄金时代精选");
                let creator = pl_ref.map(|p| p.creator.as_str()).unwrap_or("昆音雷达");
                let count = pl_ref.map(|p| p.track_count()).unwrap_or(50);
                let dur = pl_ref.map(|p| p.formatted_total_duration()).unwrap_or_else(|| "45 分钟".to_string());
                let is_fav = pl_ref.map(|p| p.is_favorite).unwrap_or(false);

                // Squircle cover
                let cov_brush = CreateSolidBrush(rgb(35, 42, 58));
                let cov_rect = RECT { left: 240, top: 105, right: 310, bottom: 175 };
                FillRect(mem_dc, &cov_rect, cov_brush);
                DeleteObject(cov_brush);

                SelectObject(mem_dc, font_title);
                SetTextColor(mem_dc, rgb(10, 132, 255));
                let mut cov_t = cov_rect;
                DrawTextW(mem_dc, to_wide("♫").as_ptr(), -1, &mut cov_t, DT_CENTER | DT_VCENTER | DT_SINGLELINE);

                SelectObject(mem_dc, font_title);
                SetTextColor(mem_dc, rgb(255, 255, 255));
                let mut t_rect = RECT { left: 326, top: 105, right: width - 40, bottom: 131 };
                DrawTextW(mem_dc, to_wide(title).as_ptr(), -1, &mut t_rect, DT_LEFT | DT_SINGLELINE | DT_NOPREFIX);

                SelectObject(mem_dc, font_small);
                SetTextColor(mem_dc, rgb(150, 150, 160));
                let mut meta_rect = RECT { left: 326, top: 133, right: width - 40, bottom: 151 };
                let meta_str = format!("创建者: {} · {} 首曲目 · 总时长 {}", creator, count, dur);
                DrawTextW(mem_dc, to_wide(&meta_str).as_ptr(), -1, &mut meta_rect, DT_LEFT | DT_SINGLELINE);

                // Action pills: "▶ 全部播放" and "♡ 收藏歌单"
                let play_all_b = CreateSolidBrush(rgb(10, 132, 255));
                let play_all_r = RECT { left: 326, top: 155, right: 426, bottom: 183 };
                FillRect(mem_dc, &play_all_r, play_all_b);
                DeleteObject(play_all_b);

                SelectObject(mem_dc, font_small);
                SetTextColor(mem_dc, rgb(255, 255, 255));
                let mut pat_r = play_all_r;
                DrawTextW(mem_dc, to_wide("▶ 全部播放").as_ptr(), -1, &mut pat_r, DT_CENTER | DT_VCENTER | DT_SINGLELINE);

                let fav_b = CreateSolidBrush(if is_fav { rgb(220, 38, 70) } else { rgb(40, 44, 56) });
                let fav_r = RECT { left: 436, top: 155, right: 536, bottom: 183 };
                FillRect(mem_dc, &fav_r, fav_b);
                DeleteObject(fav_b);

                let mut fav_t_r = fav_r;
                let fav_label = to_wide(if is_fav { "♥ 已收藏" } else { "♡ 收藏歌单" });
                DrawTextW(mem_dc, fav_label.as_ptr(), -1, &mut fav_t_r, DT_CENTER | DT_VCENTER | DT_SINGLELINE);

                // Render Table rows
                paint_sample_rows(mem_dc, width, height, font_small, font_body, font_body_bold, 195, app);
            }
            AppRoute::Settings => {
                // EQ Preset selector pills (y: 110 .. 142)
                let cur_bands = app.map(|a| a.state.dsp.bands).unwrap_or([0.0; 10]);
                let presets = [
                    ("平直 (Flat)", 240, 335),
                    ("原声 (Acoustic)", 345, 450),
                    ("低音增强 (Bass)", 460, 570),
                    ("清澈人声 (Vocal)", 580, 685),
                    ("电子动感 (Electro)", 695, 810),
                ];
                for (p_name, l, r) in presets {
                    let is_active = (p_name.contains("Flat") && cur_bands == [0.0; 10])
                        || (p_name.contains("Bass") && cur_bands[0] > 4.0);
                    let b = CreateSolidBrush(if is_active { rgb(28, 54, 90) } else { rgb(32, 34, 44) });
                    let pill_r = RECT { left: l, top: 110, right: r, bottom: 140 };
                    FillRect(mem_dc, &pill_r, b);
                    DeleteObject(b);

                    SelectObject(mem_dc, font_small);
                    SetTextColor(mem_dc, if is_active { rgb(10, 132, 255) } else { rgb(180, 180, 190) });
                    let mut pt_r = pill_r;
                    DrawTextW(mem_dc, to_wide(p_name).as_ptr(), -1, &mut pt_r, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
                }

                // 10-Band Graphic Equalizer Visualizer Box (y: 152 .. 325)
                let eq_box_b = CreateSolidBrush(rgb(20, 22, 28));
                let eq_box_r = RECT { left: 240, top: 152, right: width - 40, bottom: 325 };
                FillRect(mem_dc, &eq_box_r, eq_box_b);
                DeleteObject(eq_box_b);

                // Center 0dB indicator line
                let zero_line_b = CreateSolidBrush(rgb(45, 48, 58));
                let zero_line_r = RECT { left: 250, top: 238, right: width - 50, bottom: 239 };
                FillRect(mem_dc, &zero_line_r, zero_line_b);
                DeleteObject(zero_line_b);

                // 10 frequency bars
                let eq_ref = app.map(|a| &a.state.eq_visualizer);
                let bands = eq_ref.map(|e| e.bands).unwrap_or([0.0; 10]);
                for (i, &gain) in bands.iter().enumerate() {
                    let step = ((width - 320) / 9).max(40);
                    let bar_x = 260 + (i as i32) * step;
                    // Gain slider track
                    let trk_b = CreateSolidBrush(rgb(35, 38, 48));
                    let trk_r = RECT { left: bar_x - 3, top: 170, right: bar_x + 3, bottom: 305 };
                    FillRect(mem_dc, &trk_r, trk_b);
                    DeleteObject(trk_b);

                    // Gain active point
                    let gain_y = 238 - ((gain / 12.0) * 58.0) as i32;
                    let dot_b = CreateSolidBrush(rgb(10, 132, 255));
                    let dot_r = RECT { left: bar_x - 8, top: gain_y - 6, right: bar_x + 8, bottom: gain_y + 6 };
                    FillRect(mem_dc, &dot_r, dot_b);
                    DeleteObject(dot_b);

                    // Frequency label
                    SelectObject(mem_dc, font_small);
                    SetTextColor(mem_dc, rgb(130, 130, 140));
                    let mut freq_r = RECT { left: bar_x - 22, top: 308, right: bar_x + 22, bottom: 322 };
                    DrawTextW(mem_dc, to_wide(FREQUENCIES[i]).as_ptr(), -1, &mut freq_r, DT_CENTER | DT_SINGLELINE);
                }

                // Output engine badge box
                let eng_b = CreateSolidBrush(rgb(22, 38, 30));
                let eng_r = RECT { left: 240, top: 340, right: width - 40, bottom: 390 };
                FillRect(mem_dc, &eng_r, eng_b);
                DeleteObject(eng_b);

                SelectObject(mem_dc, font_body_bold);
                SetTextColor(mem_dc, rgb(52, 199, 89));
                let mut eng_t = RECT { left: 260, top: 353, right: width - 240, bottom: 377 };
                DrawTextW(mem_dc, to_wide("本地解码 · 十段均衡器 · WASAPI 音频输出").as_ptr(), -1, &mut eng_t, DT_LEFT | DT_SINGLELINE);
                let source_brush = CreateSolidBrush(rgb(20, 104, 205));
                let source_rect = RECT { left: width - 220, top: 340, right: width - 40, bottom: 390 };
                FillRect(mem_dc, &source_rect, source_brush);
                DeleteObject(source_brush);
                SetTextColor(mem_dc, rgb(255, 255, 255));
                let mut source_label = source_rect;
                DrawTextW(mem_dc, to_wide("自定义音源管理").as_ptr(), -1, &mut source_label, DT_CENTER | DT_VCENTER | DT_SINGLELINE);

                let authst_title = CreateSolidBrush(rgb(24, 26, 32));
                let authst_box = RECT { left: 240, top: 410, right: width - 40, bottom: 565 };
                FillRect(mem_dc, &authst_box, authst_title);
                DeleteObject(authst_title);

                SelectObject(mem_dc, font_body_bold);
                SetTextColor(mem_dc, rgb(238, 238, 242));
                let mut authst_heading = RECT { left: 260, top: 423, right: width - 60, bottom: 444 };
                DrawTextW(mem_dc, to_wide("音源服务授权").as_ptr(), -1, &mut authst_heading, DT_LEFT | DT_SINGLELINE);

                let authst_field = CreateSolidBrush(if app.is_some_and(|app| app.state.authst_input_focused) {
                    rgb(39, 43, 54)
                } else {
                    rgb(31, 33, 40)
                });
                let field_rect = RECT { left: 260, top: 454, right: width - 240, bottom: 498 };
                FillRect(mem_dc, &field_rect, authst_field);
                DeleteObject(authst_field);

                SelectObject(mem_dc, font_body);
                let has_authst_input = app.is_some_and(|app| !app.state.authst_input.is_empty());
                let input_mask = app
                    .map(|app| {
                        if app.state.authst_input.is_empty() {
                            "输入卡密".to_string()
                        } else {
                            "•".repeat(app.state.authst_input.chars().count().min(64))
                        }
                    })
                    .unwrap_or_else(|| "输入卡密".to_string());
                SetTextColor(mem_dc, if !has_authst_input {
                    rgb(125, 128, 138)
                } else {
                    rgb(235, 235, 240)
                });
                let mut input_rect = RECT { left: 274, top: 462, right: width - 250, bottom: 490 };
                DrawTextW(mem_dc, to_wide(&input_mask).as_ptr(), -1, &mut input_rect, DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);

                let save_brush = CreateSolidBrush(if app.is_some_and(|app| app.state.authst_validating) {
                    rgb(58, 62, 74)
                } else {
                    rgb(20, 104, 205)
                });
                let save_rect = RECT { left: width - 220, top: 454, right: width - 40, bottom: 498 };
                FillRect(mem_dc, &save_rect, save_brush);
                DeleteObject(save_brush);
                SetTextColor(mem_dc, rgb(255, 255, 255));
                let mut save_label = save_rect;
                DrawTextW(mem_dc, to_wide(if app.is_some_and(|app| app.state.authst_validating) {
                    "正在验证…"
                } else {
                    "验证并保存"
                }).as_ptr(), -1, &mut save_label, DT_CENTER | DT_VCENTER | DT_SINGLELINE);

                let clear_brush = CreateSolidBrush(rgb(42, 44, 52));
                let clear_rect = RECT { left: width - 160, top: 510, right: width - 40, bottom: 548 };
                FillRect(mem_dc, &clear_rect, clear_brush);
                DeleteObject(clear_brush);
                SelectObject(mem_dc, font_small);
                SetTextColor(mem_dc, rgb(210, 210, 218));
                let mut clear_label = clear_rect;
                DrawTextW(mem_dc, to_wide("清除卡密").as_ptr(), -1, &mut clear_label, DT_CENTER | DT_VCENTER | DT_SINGLELINE);

                let authst_status = app
                    .and_then(|app| app.state.authst_status.as_deref())
                    .unwrap_or_else(|| {
                        if app.is_some_and(|app| app.state.authst_configured) {
                            "已配置加密保存的卡密"
                        } else {
                            "未配置卡密，部分音质可能不可用"
                        }
                    });
                let authst_status_color = match app.and_then(|app| app.state.authst_status.as_deref()) {
                    Some("卡密已验证并加密保存" | "已清除卡密") => rgb(132, 205, 154),
                    Some("正在验证卡密…") => rgb(222, 190, 110),
                    Some("请输入卡密") => rgb(145, 145, 155),
                    Some(_) => rgb(230, 126, 126),
                    None if app.is_some_and(|app| app.state.authst_configured) => rgb(132, 205, 154),
                    None => rgb(145, 145, 155),
                };
                SelectObject(mem_dc, font_small);
                SetTextColor(mem_dc, authst_status_color);
                let mut status_rect = RECT { left: 260, top: 514, right: width - 175, bottom: 548 };
                DrawTextW(mem_dc, to_wide(authst_status).as_ptr(), -1, &mut status_rect, DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
            }
            AppRoute::Search => {
                // Provider tabs are independent from the local library index.
                let cur_tab = app.map(|a| a.state.search_source_tab).unwrap_or(SearchSourceTab::All);
                let tabs = [
                    (SearchSourceTab::All, "全部来源", 240, 310),
                    (SearchSourceTab::Local, "本地曲库", 315, 390),
                    (SearchSourceTab::Qq, "QQ音乐", 395, 470),
                    (SearchSourceTab::Wy, "网易云", 475, 550),
                    (SearchSourceTab::Kg, "酷狗音乐", 555, 630),
                    (SearchSourceTab::Kw, "酷我音乐", 635, 710),
                ];
                for (tab, name, l, r) in tabs {
                    let is_sel = tab == cur_tab;
                    let tb_b = CreateSolidBrush(if is_sel { rgb(28, 54, 90) } else { rgb(32, 34, 44) });
                    let tb_r = RECT { left: l, top: 108, right: r, bottom: 138 };
                    FillRect(mem_dc, &tb_r, tb_b);
                    DeleteObject(tb_b);

                    SelectObject(mem_dc, font_small);
                    SetTextColor(mem_dc, if is_sel { rgb(10, 132, 255) } else { rgb(170, 170, 180) });
                    let mut tt_r = tb_r;
                    DrawTextW(mem_dc, to_wide(name).as_ptr(), -1, &mut tt_r, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
                }

                // Render result songs
                if cur_tab == SearchSourceTab::Kg {
                    if let Some(app) = app {
                        paint_kg_search_rows(mem_dc, width, height, font_small, font_body, font_body_bold, 148, app);
                    }
                } else if cur_tab == SearchSourceTab::Kw {
                    if let Some(app) = app {
                        paint_kw_search_rows(mem_dc, width, height, font_small, font_body, font_body_bold, 148, app);
                    }
                } else if cur_tab == SearchSourceTab::Qq {
                    if let Some(app) = app {
                        paint_qq_search_rows(mem_dc, width, height, font_small, font_body, font_body_bold, 148, app);
                    }
                } else if cur_tab == SearchSourceTab::Wy {
                    if let Some(app) = app {
                        paint_wy_search_rows(mem_dc, width, height, font_small, font_body, font_body_bold, 148, app);
                    }
                } else {
                    paint_sample_rows(mem_dc, width, height, font_small, font_body, font_body_bold, 148, app);
                }
                if let Some(message) = app.and_then(|app| app.state.search_empty_state()) {
                    SelectObject(mem_dc, font_body);
                    let color = if app.is_some_and(|app| {
                        if cur_tab == SearchSourceTab::Kg {
                            app.state.kg_search_error.is_some()
                        } else if cur_tab == SearchSourceTab::Kw {
                            app.state.kw_search_error.is_some()
                        } else if cur_tab == SearchSourceTab::Qq {
                            app.state.qq_search_error.is_some()
                        } else if cur_tab == SearchSourceTab::Wy {
                            app.state.wy_search_error.is_some()
                        } else {
                            app.state.search_error.is_some()
                        }
                    }) {
                        rgb(255, 100, 92)
                    } else {
                        rgb(145, 145, 155)
                    };
                    SetTextColor(mem_dc, color);
                    let mut message_rect = RECT {
                        left: 240,
                        top: 202,
                        right: width - 40,
                        bottom: 232,
                    };
                    DrawTextW(
                        mem_dc,
                        to_wide(&message).as_ptr(),
                        -1,
                        &mut message_rect,
                        DT_LEFT | DT_SINGLELINE | DT_NOPREFIX,
                    );
                }
            }
            AppRoute::Library => {
                // Category Tabs: [ 全部曲目, 专辑分类, 歌手分类, 本地文件夹 ]
                let cur_tab = app.map(|a| a.state.library_model.current_tab).unwrap_or(LibraryCategoryTab::Tracks);
                let tabs = [
                    (LibraryCategoryTab::Tracks, "全部曲目", 240, 325),
                    (LibraryCategoryTab::Albums, "专辑分类", 335, 420),
                    (LibraryCategoryTab::Artists, "歌手分类", 430, 515),
                    (LibraryCategoryTab::Folders, "本地文件夹", 525, 620),
                ];
                for (tab, name, l, r) in tabs {
                    let is_sel = tab == cur_tab;
                    let tb_b = CreateSolidBrush(if is_sel { rgb(28, 54, 90) } else { rgb(32, 34, 44) });
                    let tb_r = RECT { left: l, top: 108, right: r, bottom: 138 };
                    FillRect(mem_dc, &tb_r, tb_b);
                    DeleteObject(tb_b);

                    SelectObject(mem_dc, font_small);
                    SetTextColor(mem_dc, if is_sel { rgb(10, 132, 255) } else { rgb(170, 170, 180) });
                    let mut tt_r = tb_r;
                    DrawTextW(mem_dc, to_wide(name).as_ptr(), -1, &mut tt_r, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
                }

                // Stats Card (y: 146..186)
                let stats = app.map(|a| a.state.library_model.compute_stats()).unwrap_or(LibraryStats {
                    total_tracks: 4,
                    total_folders: 3,
                    lossless_percent: 100.0,
                    total_duration_ms: 1_200_000,
                });
                let stat_b = CreateSolidBrush(rgb(22, 26, 36));
                let stat_r = RECT { left: 240, top: 146, right: width - 40, bottom: 186 };
                FillRect(mem_dc, &stat_r, stat_b);
                DeleteObject(stat_b);

                SelectObject(mem_dc, font_small);
                SetTextColor(mem_dc, rgb(160, 160, 170));
                let mut st_t = RECT { left: 256, top: 156, right: width - 180, bottom: 178 };
                let scan_status = if DIRECTORY_SCAN_IN_PROGRESS.load(Ordering::Acquire) {
                    " · 正在扫描"
                } else {
                    ""
                };
                let st_msg = format!("本地曲库: {} 首 · 扫描目录: {} 个 · {} · 总时长 {}{}", stats.total_tracks, stats.total_folders, stats.formatted_lossless(), stats.formatted_duration(), scan_status);
                DrawTextW(mem_dc, to_wide(&st_msg).as_ptr(), -1, &mut st_t, DT_LEFT | DT_VCENTER | DT_SINGLELINE);

                // "+ 添加音乐目录" pill
                let add_b = CreateSolidBrush(rgb(28, 54, 90));
                let add_r = RECT { left: width - 175, top: 152, right: width - 50, bottom: 180 };
                FillRect(mem_dc, &add_r, add_b);
                DeleteObject(add_b);

                SelectObject(mem_dc, font_small);
                SetTextColor(mem_dc, rgb(10, 132, 255));
                let mut add_t = add_r;
                DrawTextW(mem_dc, to_wide("+ 添加音乐目录").as_ptr(), -1, &mut add_t, DT_CENTER | DT_VCENTER | DT_SINGLELINE);

                match cur_tab {
                    LibraryCategoryTab::Tracks => {
                        paint_sample_rows(mem_dc, width, height, font_small, font_body, font_body_bold, 195, app);
                    }
                    LibraryCategoryTab::Albums => {
                        let albums = app.map(|a| a.state.library_model.albums.clone()).unwrap_or_default();
                        for (idx, al) in albums.iter().enumerate().take(6) {
                            let card_y = 195 + (idx as i32) * 44;
                            let c_b = CreateSolidBrush(rgb(25, 28, 38));
                            let c_r = RECT { left: 240, top: card_y, right: width - 40, bottom: card_y + 38 };
                            FillRect(mem_dc, &c_r, c_b);
                            DeleteObject(c_b);

                            SelectObject(mem_dc, font_body_bold);
                            SetTextColor(mem_dc, rgb(255, 255, 255));
                            let mut al_t = RECT { left: 255, top: card_y + 8, right: 480, bottom: card_y + 30 };
                            DrawTextW(mem_dc, to_wide(&al.name).as_ptr(), -1, &mut al_t, DT_LEFT | DT_SINGLELINE);

                            SelectObject(mem_dc, font_small);
                            SetTextColor(mem_dc, rgb(140, 140, 150));
                            let mut ar_t = RECT { left: 490, top: card_y + 10, right: 700, bottom: card_y + 30 };
                            DrawTextW(mem_dc, to_wide(&al.artist).as_ptr(), -1, &mut ar_t, DT_LEFT | DT_SINGLELINE);

                            let mut tc_t = RECT { left: width - 150, top: card_y + 10, right: width - 50, bottom: card_y + 30 };
                            let tc_str = format!("{} 首曲目", al.track_count);
                            DrawTextW(mem_dc, to_wide(&tc_str).as_ptr(), -1, &mut tc_t, DT_RIGHT | DT_SINGLELINE);
                        }
                    }
                    LibraryCategoryTab::Artists => {
                        let artists = app.map(|a| a.state.library_model.artists.clone()).unwrap_or_default();
                        for (idx, ar) in artists.iter().enumerate().take(6) {
                            let card_y = 195 + (idx as i32) * 44;
                            let c_b = CreateSolidBrush(rgb(25, 28, 38));
                            let c_r = RECT { left: 240, top: card_y, right: width - 40, bottom: card_y + 38 };
                            FillRect(mem_dc, &c_r, c_b);
                            DeleteObject(c_b);

                            SelectObject(mem_dc, font_body_bold);
                            SetTextColor(mem_dc, rgb(255, 255, 255));
                            let mut ar_t = RECT { left: 255, top: card_y + 8, right: 480, bottom: card_y + 30 };
                            DrawTextW(mem_dc, to_wide(&ar.name).as_ptr(), -1, &mut ar_t, DT_LEFT | DT_SINGLELINE);

                            SelectObject(mem_dc, font_small);
                            SetTextColor(mem_dc, rgb(140, 140, 150));
                            let mut tc_t = RECT { left: width - 200, top: card_y + 10, right: width - 50, bottom: card_y + 30 };
                            let tc_str = format!("{} 张专辑 · {} 首曲目", ar.album_count, ar.track_count);
                            DrawTextW(mem_dc, to_wide(&tc_str).as_ptr(), -1, &mut tc_t, DT_RIGHT | DT_SINGLELINE);
                        }
                    }
                    LibraryCategoryTab::Folders => {
                        let folders = app.map(|a| a.state.library_model.folders.clone()).unwrap_or_default();
                        for (idx, f) in folders.iter().enumerate().take(6) {
                            let card_y = 195 + (idx as i32) * 44;
                            let c_b = CreateSolidBrush(rgb(25, 28, 38));
                            let c_r = RECT { left: 240, top: card_y, right: width - 40, bottom: card_y + 38 };
                            FillRect(mem_dc, &c_r, c_b);
                            DeleteObject(c_b);

                            SelectObject(mem_dc, font_body);
                            SetTextColor(mem_dc, rgb(200, 200, 210));
                            let mut f_t = RECT { left: 255, top: card_y + 8, right: width - 150, bottom: card_y + 30 };
                            let f_str = format!("📁 {}", f.path);
                            DrawTextW(mem_dc, to_wide(&f_str).as_ptr(), -1, &mut f_t, DT_LEFT | DT_SINGLELINE);

                            SelectObject(mem_dc, font_small);
                            SetTextColor(mem_dc, rgb(140, 140, 150));
                            let mut tc_t = RECT { left: width - 150, top: card_y + 10, right: width - 50, bottom: card_y + 30 };
                            let tc_str = format!("{} 首曲目", f.track_count);
                            DrawTextW(mem_dc, to_wide(&tc_str).as_ptr(), -1, &mut tc_t, DT_RIGHT | DT_SINGLELINE);
                        }
                    }
                }
            }
            AppRoute::Favorites => {
                // Heart Hero Banner (left: 240, top: 105, right: width - 40, bottom: 175)
                let cov_b = CreateSolidBrush(rgb(42, 24, 32));
                let cov_r = RECT { left: 240, top: 105, right: 310, bottom: 175 };
                FillRect(mem_dc, &cov_r, cov_b);
                DeleteObject(cov_b);

                SelectObject(mem_dc, font_title);
                SetTextColor(mem_dc, rgb(255, 45, 85)); // Apple Rose Red
                let mut cov_t = cov_r;
                DrawTextW(mem_dc, to_wide("♥").as_ptr(), -1, &mut cov_t, DT_CENTER | DT_VCENTER | DT_SINGLELINE);

                SelectObject(mem_dc, font_title);
                SetTextColor(mem_dc, rgb(255, 255, 255));
                let mut t_rect = RECT { left: 326, top: 105, right: width - 40, bottom: 131 };
                DrawTextW(mem_dc, to_wide("我的珍藏音乐").as_ptr(), -1, &mut t_rect, DT_LEFT | DT_SINGLELINE | DT_NOPREFIX);

                let fav_count = app.map(|a| a.state.favorites_model.total_count()).unwrap_or(3);
                let fav_dur = app.map(|a| a.state.favorites_model.formatted_duration()).unwrap_or_else(|| "12 分钟".to_string());
                SelectObject(mem_dc, font_small);
                SetTextColor(mem_dc, rgb(150, 150, 160));
                let mut meta_rect = RECT { left: 326, top: 133, right: width - 40, bottom: 151 };
                let meta_str = format!("精选歌曲 · {} 首珍藏 · 总时长 {} · WASAPI 独占硬件输出", fav_count, fav_dur);
                DrawTextW(mem_dc, to_wide(&meta_str).as_ptr(), -1, &mut meta_rect, DT_LEFT | DT_SINGLELINE);

                // Actions: [ ▶ 播放全部 ] and [ 🔀 随机播放 ]
                let play_b = CreateSolidBrush(rgb(10, 132, 255));
                let play_r = RECT { left: 326, top: 155, right: 426, bottom: 183 };
                FillRect(mem_dc, &play_r, play_b);
                DeleteObject(play_b);

                SelectObject(mem_dc, font_small);
                SetTextColor(mem_dc, rgb(255, 255, 255));
                let mut pat_r = play_r;
                DrawTextW(mem_dc, to_wide("▶ 播放全部").as_ptr(), -1, &mut pat_r, DT_CENTER | DT_VCENTER | DT_SINGLELINE);

                let shuf_b = CreateSolidBrush(rgb(40, 44, 56));
                let shuf_r = RECT { left: 436, top: 155, right: 536, bottom: 183 };
                FillRect(mem_dc, &shuf_r, shuf_b);
                DeleteObject(shuf_b);

                let mut shuf_t_r = shuf_r;
                DrawTextW(mem_dc, to_wide("🔀 随机播放").as_ptr(), -1, &mut shuf_t_r, DT_CENTER | DT_VCENTER | DT_SINGLELINE);

                paint_sample_rows(mem_dc, width, height, font_small, font_body, font_body_bold, 195, app);
            }
            AppRoute::Trial => {
                // Queue Card (y: 105..165)
                let q_b = CreateSolidBrush(rgb(26, 32, 44));
                let q_r = RECT { left: 240, top: 105, right: 295, bottom: 160 };
                FillRect(mem_dc, &q_r, q_b);
                DeleteObject(q_b);

                SelectObject(mem_dc, font_title);
                SetTextColor(mem_dc, rgb(10, 132, 255));
                let mut q_t = q_r;
                DrawTextW(mem_dc, to_wide("⏱").as_ptr(), -1, &mut q_t, DT_CENTER | DT_VCENTER | DT_SINGLELINE);

                SelectObject(mem_dc, font_title);
                SetTextColor(mem_dc, rgb(255, 255, 255));
                let mut t_rect = RECT { left: 310, top: 105, right: width - 40, bottom: 131 };
                DrawTextW(mem_dc, to_wide("试听列表与临时队列").as_ptr(), -1, &mut t_rect, DT_LEFT | DT_SINGLELINE | DT_NOPREFIX);

                let q_count = app.map(|a| a.state.trial_model.count()).unwrap_or(2);
                let q_dur = app.map(|a| a.state.trial_model.formatted_duration()).unwrap_or_else(|| "8 分钟".to_string());
                SelectObject(mem_dc, font_small);
                SetTextColor(mem_dc, rgb(150, 150, 160));
                let mut meta_rect = RECT { left: 310, top: 133, right: width - 40, bottom: 151 };
                let meta_str = format!("临时试听队列 · {} 首曲目 · 时长 {} · 先进先出自动去重", q_count, q_dur);
                DrawTextW(mem_dc, to_wide(&meta_str).as_ptr(), -1, &mut meta_rect, DT_LEFT | DT_SINGLELINE);

                // Actions: [ ▶ 顺序播放 ] and [ 🗑 清空队列 ]
                let play_b = CreateSolidBrush(rgb(10, 132, 255));
                let play_r = RECT { left: 310, top: 155, right: 400, bottom: 183 };
                FillRect(mem_dc, &play_r, play_b);
                DeleteObject(play_b);

                SelectObject(mem_dc, font_small);
                SetTextColor(mem_dc, rgb(255, 255, 255));
                let mut pat_r = play_r;
                DrawTextW(mem_dc, to_wide("▶ 顺序播放").as_ptr(), -1, &mut pat_r, DT_CENTER | DT_VCENTER | DT_SINGLELINE);

                let clr_b = CreateSolidBrush(rgb(50, 28, 34));
                let clr_r = RECT { left: 410, top: 155, right: 500, bottom: 183 };
                FillRect(mem_dc, &clr_r, clr_b);
                DeleteObject(clr_b);

                let mut clr_t_r = clr_r;
                DrawTextW(mem_dc, to_wide("🗑 清空队列").as_ptr(), -1, &mut clr_t_r, DT_CENTER | DT_VCENTER | DT_SINGLELINE);

                paint_sample_rows(mem_dc, width, height, font_small, font_body, font_body_bold, 195, app);
            }
        }

        // 5. Bottom PlayerBar (Height: 80px)
        let player_bar_rect = RECT {
            left: 0,
            top: height - 80,
            right: width,
            bottom: height,
        };
        let p_brush = CreateSolidBrush(rgb(24, 24, 28));
        FillRect(mem_dc, &player_bar_rect, p_brush);
        DeleteObject(p_brush);

        // PlayerBar top 1px border highlight
        let pb_div_brush = CreateSolidBrush(rgb(48, 48, 56));
        let pb_div_rect = RECT {
            left: 0,
            top: height - 80,
            right: width,
            bottom: height - 79,
        };
        FillRect(mem_dc, &pb_div_rect, pb_div_brush);
        DeleteObject(pb_div_brush);

        // Album Art Cover Squircle (52 x 52)
        let cover_rect = RECT {
            left: 18,
            top: height - 66,
            right: 70,
            bottom: height - 14,
        };
        let cover_brush = CreateSolidBrush(rgb(38, 42, 54));
        FillRect(mem_dc, &cover_rect, cover_brush);
        DeleteObject(cover_brush);

        SelectObject(mem_dc, font_title);
        SetTextColor(mem_dc, rgb(10, 132, 255));
        let mut note_rect = cover_rect;
        DrawTextW(mem_dc, to_wide("♫").as_ptr(), -1, &mut note_rect, DT_CENTER | DT_VCENTER | DT_SINGLELINE);

        // Currently Playing Track Details
        let curr_track = app.and_then(|a| a.state.current_track.as_ref());
        let current_title = curr_track.map(|t| t.title.as_str()).unwrap_or("昆音 - 原生极光引擎就绪");
        let current_artist = curr_track.map(|t| t.artist.as_str()).unwrap_or("Symphonia + WASAPI");

        SelectObject(mem_dc, font_body_bold);
        SetTextColor(mem_dc, rgb(255, 255, 255));
        let mut t_name_rect = RECT {
            left: 82,
            top: height - 60,
            right: 320,
            bottom: height - 40,
        };
        DrawTextW(mem_dc, to_wide(current_title).as_ptr(), -1, &mut t_name_rect, DT_LEFT | DT_SINGLELINE | DT_NOPREFIX);

        SelectObject(mem_dc, font_small);
        let playback_error = app.and_then(|app| {
            app.state
                .kg_playback_error
                .as_deref()
                .or(app.state.kw_playback_error.as_deref())
                .or(app.state.qq_playback_error.as_deref())
                .or(app.state.wy_playback_error.as_deref())
                .or(app.state.playback_error.as_deref())
        });
        SetTextColor(
            mem_dc,
            if playback_error.is_some() {
                rgb(255, 69, 58)
            } else {
                rgb(140, 140, 150)
            },
        );
        let mut a_name_rect = RECT {
            left: 82,
            top: height - 38,
            right: 320,
            bottom: height - 20,
        };
        let artist_or_error = playback_error
            .map(|error| format!("播放错误: {}", error.chars().take(24).collect::<String>()))
            .or_else(|| {
                app.and_then(|app| {
                    if app.state.kg_playback_loading {
                        Some("正在解析并缓存酷狗音频")
                    } else if app.state.kw_playback_loading {
                        Some("正在解析酷我音频")
                    } else if app.state.qq_playback_loading {
                        Some("正在解析 QQ 音乐音频")
                    } else if app.state.wy_playback_loading {
                        Some("正在解析网易云音频")
                    } else {
                        None
                    }
                })
                .map(str::to_string)
            })
            .unwrap_or_else(|| current_artist.to_string());
        DrawTextW(mem_dc, to_wide(&artist_or_error).as_ptr(), -1, &mut a_name_rect, DT_LEFT | DT_SINGLELINE | DT_NOPREFIX);

        // Playback Controls (Center)
        let center_x = width / 2;
        let is_playing = app
            .map(|a| a.state.snapshot().status == aurora_player::PlaybackStatus::Playing)
            .unwrap_or(false);

        // Previous button (◀◀)
        SelectObject(mem_dc, font_body);
        SetTextColor(mem_dc, rgb(200, 200, 210));
        let mut prev_rect = RECT {
            left: center_x - 70,
            top: height - 68,
            right: center_x - 38,
            bottom: height - 36,
        };
        DrawTextW(mem_dc, to_wide("◀◀").as_ptr(), -1, &mut prev_rect, DT_CENTER | DT_VCENTER | DT_SINGLELINE);

        // 44pt Play/Pause tactile circular button (Apple HIG 44px)
        let play_btn_brush = CreateSolidBrush(rgb(10, 132, 255)); // Apple Blue
        let btn_rect = RECT {
            left: center_x - 22,
            top: height - 74,
            right: center_x + 22,
            bottom: height - 30,
        };
        FillRect(mem_dc, &btn_rect, play_btn_brush);
        DeleteObject(play_btn_brush);

        SelectObject(mem_dc, font_title);
        SetTextColor(mem_dc, rgb(255, 255, 255));
        let mut p_icon_rect = btn_rect;
        let icon_str = if is_playing { "❚❚" } else { "▶" };
        DrawTextW(mem_dc, to_wide(icon_str).as_ptr(), -1, &mut p_icon_rect, DT_CENTER | DT_VCENTER | DT_SINGLELINE);

        // Next button (▶▶)
        SelectObject(mem_dc, font_body);
        SetTextColor(mem_dc, rgb(200, 200, 210));
        let mut next_rect = RECT {
            left: center_x + 38,
            top: height - 68,
            right: center_x + 70,
            bottom: height - 36,
        };
        DrawTextW(mem_dc, to_wide("▶▶").as_ptr(), -1, &mut next_rect, DT_CENTER | DT_VCENTER | DT_SINGLELINE);

        // Progress Bar & Time
        let snap = app.map(|a| a.state.snapshot()).unwrap_or_default();
        let pos_ms = snap.position_ms;
        let dur_ms = snap.duration_ms;
        let progress_frac = PlayerBarView::compute_progress_fraction(pos_ms, dur_ms);

        // Time strings
        SelectObject(mem_dc, font_small);
        SetTextColor(mem_dc, rgb(140, 140, 150));
        let mut pos_text_rect = RECT {
            left: center_x - 230,
            top: height - 25,
            right: center_x - 190,
            bottom: height - 9,
        };
        DrawTextW(
            mem_dc,
            to_wide(&PlayerBarView::format_duration(pos_ms)).as_ptr(),
            -1,
            &mut pos_text_rect,
            DT_RIGHT | DT_SINGLELINE,
        );

        let mut dur_text_rect = RECT {
            left: center_x + 190,
            top: height - 25,
            right: center_x + 230,
            bottom: height - 9,
        };
        DrawTextW(
            mem_dc,
            to_wide(&PlayerBarView::format_duration(dur_ms)).as_ptr(),
            -1,
            &mut dur_text_rect,
            DT_LEFT | DT_SINGLELINE,
        );

        // Progress track (background bar)
        let bar_left = center_x - 180;
        let bar_right = center_x + 180;
        let bar_y = height - 17;
        let bar_bg = CreateSolidBrush(rgb(50, 50, 60));
        let bar_full_rect = RECT {
            left: bar_left,
            top: bar_y,
            right: bar_right,
            bottom: bar_y + 4,
        };
        FillRect(mem_dc, &bar_full_rect, bar_bg);
        DeleteObject(bar_bg);

        // Progress fill (Apple Blue active bar)
        let fill_right = bar_left + ((bar_right - bar_left) as f32 * progress_frac) as i32;
        let bar_fill = CreateSolidBrush(rgb(10, 132, 255));
        let bar_filled_rect = RECT {
            left: bar_left,
            top: bar_y,
            right: fill_right,
            bottom: bar_y + 4,
        };
        FillRect(mem_dc, &bar_filled_rect, bar_fill);
        DeleteObject(bar_fill);

        // Right volume slider and mute control
        SelectObject(mem_dc, font_small);
        SetTextColor(mem_dc, rgb(160, 160, 170));
        let volume = app.map(|a| a.state.volume).unwrap_or(0.85);
        let muted = app.map(|a| a.state.muted).unwrap_or(false);
        let mut vol_label_rect = RECT {
            left: width - 160,
            top: height - 70,
            right: width - 116,
            bottom: height - 42,
        };
        DrawTextW(
            mem_dc,
            to_wide(&format!("{}%", (volume * 100.0).round() as u32)).as_ptr(),
            -1,
            &mut vol_label_rect,
            DT_RIGHT | DT_VCENTER | DT_SINGLELINE,
        );
        let slider_bg = CreateSolidBrush(rgb(60, 60, 68));
        let slider_rect = RECT {
            left: width - 110,
            top: height - 59,
            right: width - 52,
            bottom: height - 53,
        };
        FillRect(mem_dc, &slider_rect, slider_bg);
        DeleteObject(slider_bg);
        let slider_fill = CreateSolidBrush(rgb(10, 132, 255));
        let filled_rect = RECT {
            right: slider_rect.left + ((slider_rect.right - slider_rect.left) as f32 * volume) as i32,
            ..slider_rect
        };
        FillRect(mem_dc, &filled_rect, slider_fill);
        DeleteObject(slider_fill);
        let mut mute_rect = RECT {
            left: width - 48,
            top: height - 70,
            right: width - 16,
            bottom: height - 42,
        };
        DrawTextW(
            mem_dc,
            to_wide(if muted { "静音" } else { "声音" }).as_ptr(),
            -1,
            &mut mute_rect,
            DT_CENTER | DT_VCENTER | DT_SINGLELINE,
        );

        // Transfer Double-Buffered content to screen
        BitBlt(hdc, 0, 0, width, height, mem_dc, 0, 0, SRCCOPY);

        // Clean up GDI objects
        SelectObject(mem_dc, old_bitmap);
        DeleteObject(mem_bitmap);
        DeleteDC(mem_dc);
        DeleteObject(font_title);
        DeleteObject(font_body);
        DeleteObject(font_body_bold);
        DeleteObject(font_small);
    }

    pub fn run_desktop_window(app: KunyinApp) -> Result<(), String> {
        let instance = unsafe { GetModuleHandleW(null_mut()) };
        let class_name = to_wide("KunyinNeoNativeWindowClass");

        let wc = WNDCLASSW {
            style: CS_HREDRAW | CS_VREDRAW,
            lpfnWndProc: Some(wnd_proc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: instance,
            hIcon: null_mut(),
            hCursor: unsafe { LoadCursorW(null_mut(), IDC_ARROW) },
            hbrBackground: 0 as HBRUSH,
            lpszMenuName: null(),
            lpszClassName: class_name.as_ptr(),
        };

        unsafe {
            RegisterClassW(&wc);
        }

        // Store App state globally for window procedure
        if let Ok(mut guard) = APP_INSTANCE.lock() {
            *guard = Some(app);
        }

        let title = to_wide("昆音 (Kunyin Neo) - Apple Design 原生版");
        let hwnd = unsafe {
            CreateWindowExW(
                WS_EX_APPWINDOW,
                class_name.as_ptr(),
                title.as_ptr(),
                WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                CW_USEDEFAULT,
                CW_USEDEFAULT,
                1120,
                720,
                null_mut(),
                null_mut(),
                instance,
                null_mut(),
            )
        };

        if hwnd.is_null() {
            return Err("Failed to create Win32 native window".to_string());
        }

        // Set playback timeline refresh timer (every 100ms)
        unsafe {
            SetTimer(hwnd, TIMER_ID_PLAYBACK, 100, None);
            ShowWindow(hwnd, SW_SHOW);
            UpdateWindow(hwnd);
            crate::desktop_lyric_window::win32::init_desktop_lyric_window(
                crate::desktop_lyric_window::DesktopLyricWindowConfig::default(),
            );
        }

        // Standard Windows Message Pump
        let mut msg: MSG = unsafe { std::mem::zeroed() };
        unsafe {
            while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
                if crate::source_window::translate(&msg) { continue; }
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }

        Ok(())
    }

    #[cfg(test)]
    mod kg_search_layout_tests {
        use super::kg_search_total_rect;

        #[test]
        fn total_count_sits_after_tabs_and_above_table_headers() {
            let rect = kg_search_total_rect(1120);
            assert!(rect.left >= 710);
            assert!(rect.right > rect.left);
            assert!(rect.bottom <= 138);
            assert!(rect.bottom < 148);
        }
    }
}

#[cfg(not(windows))]
pub mod win32 {
    use crate::KunyinApp;
    pub fn run_desktop_window(_app: KunyinApp) -> Result<(), String> {
        Err("Desktop window only supported on Windows host".to_string())
    }
}
