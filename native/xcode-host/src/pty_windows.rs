//! ConPTY through portable-pty; a kill ends the whole process tree.

use std::io::{self, Read};
use std::sync::Mutex;

use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
use windows::Win32::Foundation::{CloseHandle, HLOCAL, LocalFree};
use windows::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows::Win32::Security::{
    GetTokenInformation, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
    TokenUser,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_TERMINATE, TerminateProcess,
};
use windows::core::{PCWSTR, PWSTR};

use crate::clear_rewrite::InitialClearRewriter;
use crate::protocol::Signal;
use crate::pty::SpawnOptions;
use crate::session::{PtyControl, Started};

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    }
}

struct Control {
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    pid: u32,
}

/// The process and every descendant, children first.
fn kill_tree(root: u32) {
    let mut pairs = Vec::new();
    // SAFETY: the snapshot handle is closed below; entries are read into a sized struct.
    unsafe {
        if let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) {
            let mut entry = PROCESSENTRY32W {
                dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            let mut next = Process32FirstW(snapshot, &mut entry);
            while next.is_ok() {
                pairs.push((entry.th32ProcessID, entry.th32ParentProcessID));
                next = Process32NextW(snapshot, &mut entry);
            }
            let _ = CloseHandle(snapshot);
        }
    }
    let mut order = vec![root];
    let mut index = 0;
    while index < order.len() {
        let parent = order[index];
        order.extend(
            pairs
                .iter()
                .filter(|(pid, ppid)| *ppid == parent && *pid != parent && *pid != 0)
                .map(|(pid, _)| *pid),
        );
        index += 1;
    }
    for pid in order.into_iter().rev() {
        // SAFETY: the handle is closed after use.
        unsafe {
            if let Ok(handle) = OpenProcess(PROCESS_TERMINATE, false, pid) {
                let _ = TerminateProcess(handle, 1);
                let _ = CloseHandle(handle);
            }
        }
    }
}

impl PtyControl for Control {
    fn resize(&self, cols: u16, rows: u16) -> io::Result<()> {
        let master = self
            .master
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match master.as_ref() {
            Some(master) => master.resize(size(cols, rows)).map_err(io::Error::other),
            None => Ok(()),
        }
    }

    fn signal(&self, _signal: Signal) -> io::Result<()> {
        kill_tree(self.pid);
        Ok(())
    }

    fn foreground_pgid(&self) -> Option<u32> {
        None
    }

    fn exited(&self) {
        // Closing the pseudoconsole ends the reader once ConPTY has flushed.
        self.master
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
    }
}

struct RewritingReader {
    inner: Box<dyn Read + Send>,
    rewriter: InitialClearRewriter,
    ready: Vec<u8>,
}

impl Read for RewritingReader {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let mut chunk = vec![0u8; buffer.len().max(1)];
        while self.ready.is_empty() {
            let read = self.inner.read(&mut chunk)?;
            self.ready = if read == 0 {
                let rest = self.rewriter.flush();
                if rest.is_empty() {
                    return Ok(0);
                }
                rest
            } else {
                self.rewriter.push(&chunk[..read])
            };
        }
        let length = self.ready.len().min(buffer.len());
        buffer[..length].copy_from_slice(&self.ready[..length]);
        self.ready.drain(..length);
        Ok(length)
    }
}

pub fn spawn(options: SpawnOptions) -> io::Result<Started> {
    let pair = native_pty_system()
        .openpty(size(options.cols, options.rows))
        .map_err(io::Error::other)?;
    let mut command = CommandBuilder::new(options.shell);
    command.args(options.args);
    command.cwd(options.cwd);
    command.env_clear();
    for (key, value) in options.env {
        command.env(key, value);
    }
    if !options
        .env
        .keys()
        .any(|key| key.eq_ignore_ascii_case("TERM"))
    {
        command.env("TERM", "xterm-256color");
    }
    let mut child = pair
        .slave
        .spawn_command(command)
        .map_err(io::Error::other)?;
    drop(pair.slave);
    let pid = child
        .process_id()
        .ok_or_else(|| io::Error::other("ConPTY started a process without a pid"))?;
    let reader = pair.master.try_clone_reader().map_err(io::Error::other)?;
    let writer = pair.master.take_writer().map_err(io::Error::other)?;
    Ok(Started {
        pid,
        reader: Box::new(RewritingReader {
            inner: reader,
            rewriter: InitialClearRewriter::default(),
            ready: Vec::new(),
        }),
        writer,
        control: Box::new(Control {
            master: Mutex::new(Some(pair.master)),
            pid,
        }),
        wait: Box::new(move || match child.wait() {
            Ok(status) => (status.exit_code() as i32, None),
            Err(_) => (1, None),
        }),
    })
}

/// A security descriptor that admits only the current user, for the helper's named pipe.
pub struct UserOnlySecurity {
    descriptor: PSECURITY_DESCRIPTOR,
    attributes: SECURITY_ATTRIBUTES,
}

impl UserOnlySecurity {
    pub fn new() -> io::Result<Self> {
        let sid = current_user_sid()?;
        let sddl = format!("D:P(A;;GA;;;{sid})\0")
            .encode_utf16()
            .collect::<Vec<_>>();
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        // SAFETY: the SDDL string is NUL-terminated; the descriptor is freed in Drop.
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                PCWSTR(sddl.as_ptr()),
                SDDL_REVISION_1,
                &mut descriptor,
                None,
            )
        }
        .map_err(io::Error::other)?;
        Ok(Self {
            descriptor,
            attributes: SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: descriptor.0,
                bInheritHandle: false.into(),
            },
        })
    }

    pub fn attributes(&self) -> *mut std::ffi::c_void {
        (&self.attributes as *const SECURITY_ATTRIBUTES)
            .cast_mut()
            .cast()
    }
}

impl Drop for UserOnlySecurity {
    fn drop(&mut self) {
        // SAFETY: allocated by ConvertStringSecurityDescriptorToSecurityDescriptorW.
        unsafe {
            let _ = LocalFree(Some(HLOCAL(self.descriptor.0)));
        }
    }
}

fn current_user_sid() -> io::Result<String> {
    // SAFETY: buffers are sized by the first GetTokenInformation call; handles are closed.
    unsafe {
        let mut token = Default::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).map_err(io::Error::other)?;
        let mut needed = 0u32;
        let _ = GetTokenInformation(token, TokenUser, None, 0, &mut needed);
        let mut buffer = vec![0u8; needed as usize];
        let read = GetTokenInformation(
            token,
            TokenUser,
            Some(buffer.as_mut_ptr().cast()),
            needed,
            &mut needed,
        );
        let _ = CloseHandle(token);
        read.map_err(io::Error::other)?;
        let user = &*(buffer.as_ptr() as *const TOKEN_USER);
        let mut text = PWSTR::null();
        ConvertSidToStringSidW(user.User.Sid, &mut text).map_err(io::Error::other)?;
        let sid = text.to_string().map_err(io::Error::other);
        let _ = LocalFree(Some(HLOCAL(text.0.cast())));
        sid
    }
}
