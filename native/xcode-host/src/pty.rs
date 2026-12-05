//! Spawning a shell on a PTY, as a `Started` session for this platform.

use std::collections::BTreeMap;
use std::io;

use crate::session::Started;

pub struct SpawnOptions<'a> {
    pub shell: &'a str,
    pub args: &'a [String],
    pub cwd: &'a str,
    pub cols: u16,
    pub rows: u16,
    pub env: &'a BTreeMap<String, String>,
}

#[cfg(unix)]
pub fn spawn(options: SpawnOptions) -> io::Result<Started> {
    use crate::protocol::Signal;
    use crate::pty_unix::{self, Pty};
    use crate::session::PtyControl;
    use std::os::fd::{AsRawFd, OwnedFd};

    struct Control {
        master: OwnedFd,
        pid: u32,
    }

    impl PtyControl for Control {
        fn resize(&self, cols: u16, rows: u16) -> io::Result<()> {
            let size = libc::winsize {
                ws_row: rows,
                ws_col: cols,
                ws_xpixel: 0,
                ws_ypixel: 0,
            };
            // SAFETY: TIOCSWINSZ reads one winsize from the pointer.
            #[allow(clippy::useless_conversion)]
            if unsafe { libc::ioctl(self.master.as_raw_fd(), libc::TIOCSWINSZ.into(), &size) } == -1
            {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }

        fn signal(&self, signal: Signal) -> io::Result<()> {
            pty_unix::signal(self.pid, signal)
        }

        fn foreground_pgid(&self) -> Option<u32> {
            // SAFETY: tcgetpgrp only reads the terminal's foreground group.
            let group = unsafe { libc::tcgetpgrp(self.master.as_raw_fd()) };
            (group > 0).then_some(group as u32)
        }
    }

    let pty = Pty::spawn(pty_unix::SpawnOptions {
        shell: options.shell,
        args: options.args,
        cwd: options.cwd,
        cols: options.cols,
        rows: options.rows,
        env: options.env,
    })?;
    let pid = pty.pid();
    let reader = pty.reader()?;
    let writer = pty.writer()?;
    let (mut child, master) = pty.into_child();
    Ok(Started {
        pid,
        reader: Box::new(reader),
        writer: Box::new(writer),
        control: Box::new(Control { master, pid }),
        wait: Box::new(move || match child.wait() {
            Ok(status) => pty_unix::exit_of(status),
            Err(_) => (1, None),
        }),
    })
}

#[cfg(windows)]
pub fn spawn(options: SpawnOptions) -> io::Result<Started> {
    crate::pty_windows::spawn(options)
}
