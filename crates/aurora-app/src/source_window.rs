//! Native, keyboard-accessible custom-source manager. No WebView or Node runtime.

#[cfg(windows)]
mod win32 {
    use crate::custom_sources::{SourceKind, SourceRegistry};
    use std::path::PathBuf;
    use std::ptr::{null, null_mut};
    use std::sync::atomic::{AtomicIsize, Ordering};
    use std::sync::{Arc, Mutex};
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::Graphics::Gdi::{GetStockObject, COLOR_WINDOW, DEFAULT_GUI_FONT};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::Controls::Dialogs::{GetOpenFileNameW, OPENFILENAMEW};
    use windows_sys::Win32::UI::Controls::EM_SETLIMITTEXT;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::EnableWindow;
    use windows_sys::Win32::UI::WindowsAndMessaging::*;

    const IMPORT_FILE: u16 = 101;
    const IMPORT_LINK: u16 = 102;
    const ADD_HTTP: u16 = 103;
    const ACTIVATE: u16 = 104;
    const DISABLE: u16 = 105;
    const REMOVE: u16 = 106;
    const BUILTIN: u16 = 107;
    const COMPLETE: u32 = WM_APP + 315;
    static MANAGER_WINDOW: AtomicIsize = AtomicIsize::new(0);

    type Completion = Result<(SourceRegistry, String), String>;
    struct Manager {
        registry: SourceRegistry,
        path: PathBuf,
        list: HWND,
        current: HWND,
        status: HWND,
        link: HWND,
        name: HWND,
        endpoint: HWND,
        buttons: Vec<HWND>,
        busy: bool,
        readable: bool,
        pending: Arc<Mutex<Option<Completion>>>,
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    unsafe fn text(hwnd: HWND) -> String {
        let len = GetWindowTextLengthW(hwnd).max(0) as usize;
        let mut buffer = vec![0u16; len.min(4096) + 1];
        let count = GetWindowTextW(hwnd, buffer.as_mut_ptr(), buffer.len() as i32).max(0) as usize;
        String::from_utf16_lossy(&buffer[..count])
    }

    unsafe fn label(hwnd: HWND, value: &str) {
        SetWindowTextW(hwnd, wide(value).as_ptr());
    }

    unsafe fn child(
        parent: HWND,
        class: &str,
        caption: &str,
        style: u32,
        id: u16,
        bounds: [i32; 4],
    ) -> HWND {
        let [x, y, width, height] = bounds;
        let hwnd = CreateWindowExW(
            0,
            wide(class).as_ptr(),
            wide(caption).as_ptr(),
            WS_CHILD | WS_VISIBLE | style,
            x,
            y,
            width,
            height,
            parent,
            id as _,
            GetModuleHandleW(null()),
            null(),
        );
        SendMessageW(
            hwnd,
            WM_SETFONT,
            GetStockObject(DEFAULT_GUI_FONT) as usize,
            1,
        );
        hwnd
    }

    unsafe fn selected(manager: &Manager) -> Result<String, String> {
        let index = SendMessageW(manager.list, LB_GETCURSEL, 0, 0);
        if index < 0 {
            return Err("请先在列表中选择一个音源".into());
        }
        manager
            .registry
            .items
            .get(index as usize)
            .map(|s| s.id.clone())
            .ok_or_else(|| "请选择一个有效音源".into())
    }

    unsafe fn refresh(manager: &Manager) {
        let selected = selected(manager).ok();
        SendMessageW(manager.list, LB_RESETCONTENT, 0, 0);
        for (index, source) in manager.registry.items.iter().enumerate() {
            let state = if manager.registry.active_id.as_ref() == Some(&source.id) {
                "当前"
            } else if source.enabled {
                "可用"
            } else {
                "停用"
            };
            let kind = match source.kind {
                SourceKind::Http { .. } => "HTTP",
                SourceKind::Lx { .. } => "LX JS",
            };
            let item = format!(
                "[{state}] {}  v{}  ({kind} · {})",
                source.name,
                source.version,
                source.sources.join(" / ")
            );
            SendMessageW(manager.list, LB_ADDSTRING, 0, wide(&item).as_ptr() as isize);
            if selected.as_deref() == Some(&source.id) {
                SendMessageW(manager.list, LB_SETCURSEL, index, 0);
            }
        }
        let current = manager
            .registry
            .active_id
            .as_ref()
            .and_then(|id| manager.registry.items.iter().find(|s| &s.id == id))
            .map(|s| s.name.as_str())
            .unwrap_or("内建音源");
        label(
            manager.current,
            &format!("当前音源：{current}    切换在下次解析时生效，正在播放的歌曲继续播放。"),
        );
    }

    unsafe fn start_job(
        hwnd: HWND,
        manager: &mut Manager,
        job: impl FnOnce(SourceRegistry, PathBuf) -> Completion + Send + 'static,
    ) {
        if manager.busy {
            return;
        }
        manager.busy = true;
        for &button in &manager.buttons {
            EnableWindow(button, 0);
        }
        label(manager.status, "正在处理音源，请稍候…");
        let registry = manager.registry.clone();
        let path = manager.path.clone();
        let pending = Arc::clone(&manager.pending);
        let handle = hwnd as isize;
        let spawn = std::thread::Builder::new()
            .name("custom-source-manager".into())
            .spawn(move || {
                let result = job(registry, path);
                if let Ok(mut slot) = pending.lock() {
                    *slot = Some(result);
                }
                unsafe {
                    PostMessageW(handle as HWND, COMPLETE, 0, 0);
                }
            });
        if spawn.is_err() {
            manager.busy = false;
            for &button in &manager.buttons {
                EnableWindow(button, i32::from(manager.readable));
            }
            label(manager.status, "无法启动音源处理线程，请重试");
        }
    }

    unsafe fn pick_source_file(hwnd: HWND) -> Option<PathBuf> {
        let mut buffer = vec![0u16; 32768];
        let filter=wide("音源文件 (*.js;*.json)\0*.js;*.json\0LX 音源 (*.js)\0*.js\0HTTP 音源 (*.json)\0*.json\0");
        let title = wide("导入自定义音源（导入后需要手动选择启用）");
        let mut ofn: OPENFILENAMEW = std::mem::zeroed();
        ofn.lStructSize = std::mem::size_of::<OPENFILENAMEW>() as u32;
        ofn.hwndOwner = hwnd;
        ofn.lpstrFilter = filter.as_ptr();
        ofn.lpstrFile = buffer.as_mut_ptr();
        ofn.nMaxFile = buffer.len() as u32;
        ofn.lpstrTitle = title.as_ptr();
        ofn.Flags = 0x00001000 | 0x00000800 | 0x00000008; // FILEMUSTEXIST / PATHMUSTEXIST / NOCHANGEDIR
        if GetOpenFileNameW(&mut ofn) == 0 {
            return None;
        }
        let len = buffer.iter().position(|c| *c == 0).unwrap_or(buffer.len());
        Some(PathBuf::from(String::from_utf16_lossy(&buffer[..len])))
    }

    unsafe extern "system" fn procedure(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        let pointer = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut Manager;
        if msg == WM_CLOSE {
            if !pointer.is_null() && (*pointer).busy {
                label((*pointer).status, "音源操作尚未完成，请稍候再关闭窗口。");
                return 0;
            }
            DestroyWindow(hwnd);
            return 0;
        }
        if msg == WM_DESTROY {
            MANAGER_WINDOW
                .compare_exchange(hwnd as isize, 0, Ordering::AcqRel, Ordering::Acquire)
                .ok();
            if !pointer.is_null() {
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
                drop(Box::from_raw(pointer));
            }
            return 0;
        }
        if pointer.is_null() {
            return DefWindowProcW(hwnd, msg, wparam, lparam);
        }
        let manager = &mut *pointer;
        if msg == COMPLETE {
            let result = manager
                .pending
                .lock()
                .ok()
                .and_then(|mut pending| pending.take());
            if let Some(result) = result {
                manager.busy = false;
                match result {
                    Ok((registry, message)) => {
                        manager.registry = registry;
                        manager.readable = true;
                        refresh(manager);
                        label(manager.status, &message);
                    }
                    Err(error) => label(manager.status, &error),
                }
                for &button in &manager.buttons {
                    EnableWindow(button, i32::from(manager.readable));
                }
            }
            return 0;
        }
        if msg == WM_COMMAND && !manager.busy && manager.readable {
            let command = (wparam & 0xffff) as u16;
            match command {
                IMPORT_FILE => {
                    if let Some(file) = pick_source_file(hwnd) {
                        start_job(hwnd, manager, move |mut r, path| {
                            r.import_path(&file)?;
                            r.save(&path)?;
                            Ok((
                                r,
                                "已导入，默认停用；选中后点击“选择并启用”参与播放解析。".into(),
                            ))
                        });
                    }
                }
                IMPORT_LINK => {
                    let address = text(manager.link);
                    start_job(hwnd, manager, move |mut r, path| {
                        let (bytes, is_script) =
                            crate::custom_sources::fetch_source_file(&address)?;
                        r.import_bytes(&bytes, is_script)?;
                        r.save(&path)?;
                        Ok((r, "已从链接导入，默认停用；请选择并启用。".into()))
                    });
                }
                ADD_HTTP => {
                    let name = text(manager.name);
                    let endpoint = text(manager.endpoint);
                    start_job(hwnd, manager, move |mut r, path| {
                        r.add_http(&name, &endpoint)?;
                        r.save(&path)?;
                        Ok((r, "已添加 HTTP 音源，默认停用；请选择并启用。".into()))
                    });
                }
                ACTIVATE | DISABLE | REMOVE => match selected(manager) {
                    Ok(id) => start_job(hwnd, manager, move |mut r, path| {
                        let message = match command {
                            ACTIVATE => {
                                r.activate(&id)?;
                                "已切换音源。仅解析新的播放请求，不中断当前歌曲。"
                            }
                            DISABLE => {
                                r.disable(&id)?;
                                "已停用音源；若它是当前音源，已恢复内建音源。"
                            }
                            _ => {
                                r.remove(&id)?;
                                "已从应用移除音源；原始导入文件保留。"
                            }
                        };
                        r.save(&path)?;
                        Ok((r, message.into()))
                    }),
                    Err(error) => label(manager.status, &error),
                },
                BUILTIN => start_job(hwnd, manager, move |mut r, path| {
                    r.active_id = None;
                    r.save(&path)?;
                    Ok((r, "已恢复内建音源。".into()))
                }),
                _ => {}
            }
            return 0;
        }
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    /// Open (or foreground) the source manager window.
    ///
    /// # Safety
    /// `owner` must be a valid HWND, or null, and this must run on the thread
    /// that owns the Win32 message queue (the main UI thread).
    pub unsafe fn open(owner: HWND) -> Result<(), String> {
        let previous = MANAGER_WINDOW.load(Ordering::Acquire) as HWND;
        if !previous.is_null() && IsWindow(previous) != 0 {
            SetForegroundWindow(previous);
            return Ok(());
        }
        let class = wide("KunyinCustomSourceManager");
        let instance = GetModuleHandleW(null());
        let mut wc: WNDCLASSW = std::mem::zeroed();
        wc.lpfnWndProc = Some(procedure);
        wc.hInstance = instance;
        wc.lpszClassName = class.as_ptr();
        wc.hCursor = LoadCursorW(null_mut(), IDC_ARROW);
        wc.hbrBackground = (COLOR_WINDOW + 1) as _;
        RegisterClassW(&wc);
        let hwnd = CreateWindowExW(
            WS_EX_CONTROLPARENT,
            class.as_ptr(),
            wide("自定义音源 · KUNYIN Neo").as_ptr(),
            WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            820,
            685,
            owner,
            null_mut(),
            instance,
            null(),
        );
        if hwnd.is_null() {
            return Err("无法打开音源管理窗口".into());
        }
        MANAGER_WINDOW.store(hwnd as isize, Ordering::Release);
        child(hwnd, "STATIC", "自定义音源", 0, 0, [20, 16, 760, 26]);
        let current = child(hwnd, "STATIC", "正在读取音源设置…", 0, 0, [20, 48, 760, 24]);
        let list = child(
            hwnd,
            "LISTBOX",
            "",
            WS_BORDER | WS_VSCROLL | WS_TABSTOP | LBS_NOTIFY as u32,
            201,
            [20, 80, 760, 172],
        );
        let mut buttons = Vec::new();
        for (caption, id, x, width) in [
            ("选择并启用(&S)", ACTIVATE, 20, 150),
            ("停用(&D)", DISABLE, 180, 100),
            ("移除(&R)", REMOVE, 290, 100),
            ("使用内建音源(&B)", BUILTIN, 400, 170),
            ("导入文件(&I)…", IMPORT_FILE, 590, 190),
        ] {
            buttons.push(child(
                hwnd, "BUTTON", caption, WS_TABSTOP, id, [x, 264, width, 34],
            ));
        }
        child(
            hwnd,
            "STATIC",
            "从 HTTPS 直链导入 .js / .json 文件（不跟随重定向）",
            0,
            0,
            [20, 312, 760, 22],
        );
        let link = child(
            hwnd,
            "EDIT",
            "",
            WS_BORDER | WS_TABSTOP | ES_AUTOHSCROLL as u32,
            202,
            [20, 340, 590, 30],
        );
        buttons.push(child(
            hwnd,
            "BUTTON",
            "从链接导入(&L)",
            WS_TABSTOP,
            IMPORT_LINK,
            [620, 340, 160, 30],
        ));
        child(
            hwnd,
            "STATIC",
            "添加自有 HTTP 解析接口（POST JSON，平台 kg / kw / qq / wy）",
            0,
            0,
            [20, 388, 760, 22],
        );
        child(hwnd, "STATIC", "名称", 0, 0, [20, 422, 55, 24]);
        let name = child(
            hwnd,
            "EDIT",
            "",
            WS_BORDER | WS_TABSTOP | ES_AUTOHSCROLL as u32,
            203,
            [78, 418, 190, 30],
        );
        child(hwnd, "STATIC", "HTTPS 接口", 0, 0, [282, 422, 90, 24]);
        let endpoint = child(
            hwnd,
            "EDIT",
            "",
            WS_BORDER | WS_TABSTOP | ES_AUTOHSCROLL as u32,
            204,
            [375, 418, 405, 30],
        );
        buttons.push(child(
            hwnd,
            "BUTTON",
            "添加 HTTP 音源(&H)",
            WS_TABSTOP,
            ADD_HTTP,
            [590, 460, 190, 32],
        ));
        child(hwnd,"STATIC","LX 兼容子集：musicUrl / Promise / lx.request；复杂脚本可能需要未实现的 API。\r\n脚本在受限 QuickJS 中运行，无本地文件与进程访问；仅启用你信任的音源。",0,0,[20,502,760,44]);
        let status = child(hwnd, "STATIC", "", 0, 0, [20, 560, 760, 62]);
        for edit in [link, name, endpoint] {
            SendMessageW(edit, EM_SETLIMITTEXT, 4096, 0);
        }
        let path = match SourceRegistry::default_path() {
            Ok(path) => path,
            Err(error) => {
                DestroyWindow(hwnd);
                return Err(error);
            }
        };
        let manager = Box::new(Manager {
            registry: SourceRegistry::empty(),
            path,
            list,
            current,
            status,
            link,
            name,
            endpoint,
            buttons,
            busy: false,
            readable: false,
            pending: Arc::new(Mutex::new(None)),
        });
        let pointer = Box::into_raw(manager);
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, pointer as isize);
        start_job(hwnd, &mut *pointer, |_, path| {
            let registry = SourceRegistry::load(&path)?;
            let message = if registry.items.is_empty() {
                "还没有自定义音源。导入文件或填写自有接口后，手动选择并启用。"
            } else {
                "选中列表中的音源可启用、停用或移除。"
            };
            Ok((registry, message.into()))
        });
        ShowWindow(hwnd, SW_SHOW);
        SetForegroundWindow(hwnd);
        Ok(())
    }

    /// Let the dialog manager route keyboard input to the open manager, if any.
    ///
    /// # Safety
    /// `message` must point to a valid Win32 `MSG` for the duration of the call.
    pub unsafe fn translate(message: &MSG) -> bool {
        let hwnd = MANAGER_WINDOW.load(Ordering::Acquire) as HWND;
        !hwnd.is_null() && IsDialogMessageW(hwnd, message as *const MSG) != 0
    }
}

#[cfg(windows)]
pub use win32::{open, translate};
