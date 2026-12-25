#![cfg(target_os = "windows")]

use std::mem::size_of;
use std::sync::mpsc;
use std::thread::{self, JoinHandle};

use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::{
    GetRawInputData, HRAWINPUT, RAWINPUT, RAWINPUTDEVICE, RAWINPUTHEADER, RID_INPUT,
    RIDEV_INPUTSINK, RIDEV_REMOVE, RIM_TYPEMOUSE, RegisterRawInputDevices,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW, HWND_MESSAGE,
    MSG, PostMessageW, PostQuitMessage, RI_MOUSE_LEFT_BUTTON_DOWN, RI_MOUSE_MIDDLE_BUTTON_DOWN,
    RI_MOUSE_RIGHT_BUTTON_DOWN, RegisterClassW, TranslateMessage, UnregisterClassW, WM_APP,
    WM_CLOSE, WM_DESTROY, WM_INPUT, WNDCLASSW,
};
use windows::core::PCWSTR;

use crate::protocol::RecorderEvent;

const HID_USAGE_PAGE_GENERIC: u16 = 0x01;
const HID_USAGE_GENERIC_MOUSE: u16 = 0x02;
const WM_APP_SET_PAUSED: u32 = WM_APP + 1;

/// 基于 Windows Raw Input (RIDEV_INPUTSINK) 的异步只读鼠标点击监听器：
/// - 完全异步投递，绝不安装 WH_MOUSE_LL 同步钩子，绝不阻塞 CAD 等软件的鼠标消息队列
/// - 不调用 GetAsyncKeyState，绝不清空系统全局按键 LSB 状态位
/// - 暂停时立即 RIDEV_REMOVE 注销监听，实现暂停期间 0 消息投递与 0 CPU 占用
pub struct MouseClickMonitor {
    hwnd: isize,
    handle: Option<JoinHandle<()>>,
}

impl MouseClickMonitor {
    pub fn start() -> Result<Self, String> {
        let (init_tx, init_rx) = mpsc::channel::<Result<isize, String>>();

        let handle = thread::Builder::new()
            .name("raw-input-mouse".to_string())
            .spawn(move || {
                run_message_loop(init_tx);
            })
            .map_err(|e| format!("Failed to spawn raw-input-mouse thread: {e}"))?;

        match init_rx.recv() {
            Ok(Ok(hwnd)) => Ok(Self {
                hwnd,
                handle: Some(handle),
            }),
            Ok(Err(e)) => {
                let _ = handle.join();
                Err(e)
            }
            Err(_) => {
                let _ = handle.join();
                Err("raw-input-mouse thread exited unexpectedly during init".to_string())
            }
        }
    }

    pub fn set_paused(&self, paused: bool) {
        if self.hwnd != 0 {
            let hwnd = HWND(self.hwnd as *mut core::ffi::c_void);
            unsafe {
                let _ = PostMessageW(
                    Some(hwnd),
                    WM_APP_SET_PAUSED,
                    WPARAM(usize::from(paused)),
                    LPARAM(0),
                );
            }
        }
    }

    pub fn stop(&mut self) {
        if self.hwnd != 0 {
            let hwnd = HWND(self.hwnd as *mut core::ffi::c_void);
            unsafe {
                let _ = PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
            }
            self.hwnd = 0;
        }
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

impl Drop for MouseClickMonitor {
    fn drop(&mut self) {
        self.stop();
    }
}

fn register_mouse_raw_input(hwnd: HWND, enable: bool) -> Result<(), String> {
    let rid = RAWINPUTDEVICE {
        usUsagePage: HID_USAGE_PAGE_GENERIC,
        usUsage: HID_USAGE_GENERIC_MOUSE,
        dwFlags: if enable {
            RIDEV_INPUTSINK
        } else {
            RIDEV_REMOVE
        },
        hwndTarget: if enable { hwnd } else { HWND::default() },
    };

    unsafe {
        RegisterRawInputDevices(&[rid], size_of::<RAWINPUTDEVICE>() as u32)
            .map_err(|e| format!("RegisterRawInputDevices(enable={enable}) failed: {e}"))
    }
}

fn run_message_loop(init_tx: mpsc::Sender<Result<isize, String>>) {
    let class_name: Vec<u16> = "OpenScreenRawMouseMonitor\0".encode_utf16().collect();
    let hinstance = unsafe { GetModuleHandleW(None).unwrap_or_default() };

    let wc = WNDCLASSW {
        lpfnWndProc: Some(wnd_proc),
        hInstance: hinstance.into(),
        lpszClassName: PCWSTR(class_name.as_ptr()),
        ..Default::default()
    };

    unsafe {
        // 忽略重复注册错误，同一进程内后续录制直接复用窗口类
        let _ = RegisterClassW(&wc);
    }

    let hwnd = match unsafe {
        CreateWindowExW(
            Default::default(),
            PCWSTR(class_name.as_ptr()),
            PCWSTR::null(),
            Default::default(),
            0,
            0,
            0,
            0,
            Some(HWND_MESSAGE),
            None,
            Some(hinstance.into()),
            None,
        )
    } {
        Ok(h) if !h.0.is_null() => h,
        Ok(_) => {
            let _ = init_tx.send(Err("CreateWindowExW returned null HWND".to_string()));
            return;
        }
        Err(e) => {
            let _ = init_tx.send(Err(format!("CreateWindowExW failed: {e}")));
            return;
        }
    };

    if let Err(e) = register_mouse_raw_input(hwnd, true) {
        unsafe {
            let _ = DestroyWindow(hwnd);
        }
        let _ = init_tx.send(Err(e));
        return;
    }

    let _ = init_tx.send(Ok(hwnd.0 as isize));

    let mut msg = MSG::default();
    unsafe {
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        let _ = UnregisterClassW(PCWSTR(class_name.as_ptr()), Some(hinstance.into()));
    }
}

unsafe extern "system" fn wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_INPUT => {
            let mut raw = RAWINPUT::default();
            let mut size = size_of::<RAWINPUT>() as u32;
            let header_size = size_of::<RAWINPUTHEADER>() as u32;

            let copied = unsafe {
                GetRawInputData(
                    HRAWINPUT(lparam.0 as *mut core::ffi::c_void),
                    RID_INPUT,
                    Some(&mut raw as *mut RAWINPUT as *mut core::ffi::c_void),
                    &mut size,
                    header_size,
                )
            };

            if copied != u32::MAX && raw.header.dwType == RIM_TYPEMOUSE.0 {
                let button_flags = unsafe { raw.data.mouse.Anonymous.Anonymous.usButtonFlags };
                let flags_u32 = u32::from(button_flags);
                if (flags_u32 & RI_MOUSE_LEFT_BUTTON_DOWN) != 0 {
                    crate::emit(&RecorderEvent::MouseClick { button: "left" });
                }
                if (flags_u32 & RI_MOUSE_RIGHT_BUTTON_DOWN) != 0 {
                    crate::emit(&RecorderEvent::MouseClick { button: "right" });
                }
                if (flags_u32 & RI_MOUSE_MIDDLE_BUTTON_DOWN) != 0 {
                    crate::emit(&RecorderEvent::MouseClick { button: "middle" });
                }
            }
            LRESULT(0)
        }
        WM_APP_SET_PAUSED => {
            let paused = wparam.0 != 0;
            let _ = register_mouse_raw_input(hwnd, !paused);
            LRESULT(0)
        }
        WM_CLOSE => {
            let _ = register_mouse_raw_input(hwnd, false);
            unsafe {
                let _ = DestroyWindow(hwnd);
            }
            LRESULT(0)
        }
        WM_DESTROY => {
            unsafe {
                PostQuitMessage(0);
            }
            LRESULT(0)
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}
