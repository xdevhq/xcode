use std::collections::BTreeMap;
use std::fs::File;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Child, Command, Stdio};

use crate::protocol::Signal;

pub struct Pty {
    master: OwnedFd,
    child: Child,
}

pub struct SpawnOptions<'a> {
    pub shell: &'a str,
    pub args: &'a [String],
    pub cwd: &'a str,
    pub cols: u16,
    pub rows: u16,
    pub env: &'a BTreeMap<String, String>,
}

fn winsize(cols: u16, rows: u16) -> libc::winsize {
    libc::winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    }
}

fn cloexec(fd: libc::c_int) -> io::Result<()> {
    // SAFETY: fd is a descriptor this process owns.
    if unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } == -1 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

impl Pty {
    pub fn spawn(options: SpawnOptions) -> io::Result<Self> {
        let mut master: libc::c_int = -1;
        let mut slave: libc::c_int = -1;
        let mut size = winsize(options.cols, options.rows);
        // SAFETY: openpty writes two descriptors; name and termios may be null.
        let opened = unsafe {
            libc::openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut size,
            )
        };
        if opened != 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: openpty succeeded, so both descriptors are open and owned here.
        let master = unsafe { OwnedFd::from_raw_fd(master) };
        let slave = unsafe { OwnedFd::from_raw_fd(slave) };
        cloexec(master.as_raw_fd())?;
        cloexec(slave.as_raw_fd())?;

        let mut command = Command::new(options.shell);
        command
            .args(options.args)
            .env_clear()
            .envs(options.env)
            // Shells and prompts rely on these being set.
            .env("PWD", options.cwd)
            .env("TERM", "xterm-256color")
            .current_dir(options.cwd)
            .stdin(Stdio::from(slave.try_clone()?))
            .stdout(Stdio::from(slave.try_clone()?))
            .stderr(Stdio::from(slave));
        // SAFETY: only async-signal-safe calls between fork and exec.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(io::Error::last_os_error());
                }
                #[allow(clippy::useless_conversion)]
                if libc::ioctl(0, libc::TIOCSCTTY.into(), 0) == -1 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = command.spawn()?;
        Ok(Self { master, child })
    }

    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    pub fn reader(&self) -> io::Result<File> {
        Ok(File::from(self.master.try_clone()?))
    }

    pub fn writer(&self) -> io::Result<File> {
        Ok(File::from(self.master.try_clone()?))
    }

    #[cfg(test)]
    pub fn resize(&self, cols: u16, rows: u16) -> io::Result<()> {
        let size = winsize(cols, rows);
        // SAFETY: TIOCSWINSZ reads one winsize from the pointer.
        #[allow(clippy::useless_conversion)]
        if unsafe { libc::ioctl(self.master.as_raw_fd(), libc::TIOCSWINSZ.into(), &size) } == -1 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    #[cfg(test)]
    pub fn foreground_pgid(&self) -> Option<u32> {
        // SAFETY: tcgetpgrp only reads the terminal's foreground group.
        let group = unsafe { libc::tcgetpgrp(self.master.as_raw_fd()) };
        (group > 0).then_some(group as u32)
    }

    pub fn into_child(self) -> (Child, OwnedFd) {
        (self.child, self.master)
    }
}

pub fn signal_number(signal: Signal) -> libc::c_int {
    match signal {
        Signal::Hup => libc::SIGHUP,
        Signal::Int => libc::SIGINT,
        Signal::Term => libc::SIGTERM,
        Signal::Kill => libc::SIGKILL,
    }
}

/// Signals the shell itself, not its process group.
pub fn signal(pid: u32, signal: Signal) -> io::Result<()> {
    // SAFETY: kill has no memory effects.
    if unsafe { libc::kill(pid as libc::pid_t, signal_number(signal)) } == -1 {
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(libc::ESRCH) {
            return Err(error);
        }
    }
    Ok(())
}

/// A signalled exit reports code 0 with the signal number, as terminals always have here.
pub fn exit_of(status: std::process::ExitStatus) -> (i32, Option<i32>) {
    match status.signal() {
        Some(signal) => (0, Some(signal)),
        None => (status.code().unwrap_or(0), None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    fn env() -> BTreeMap<String, String> {
        BTreeMap::from([("PATH".into(), "/usr/bin:/bin".into())])
    }

    #[test]
    fn runs_a_shell_with_only_the_given_environment() {
        // SAFETY: tests in this crate do not read this variable concurrently.
        unsafe { std::env::set_var("XCODEAPP_HOST_TOKEN", "secret") };
        let pty = Pty::spawn(SpawnOptions {
            shell: "/bin/sh",
            args: &[
                "-c".into(),
                "echo \"[$PWD|$TERM|${XCODEAPP_HOST_TOKEN-unset}]\"".into(),
            ],
            cwd: "/",
            cols: 80,
            rows: 24,
            env: &env(),
        })
        .unwrap();
        let mut reader = pty.reader().unwrap();
        let (mut child, _master) = pty.into_child();
        let status = child.wait().unwrap();
        let mut output = Vec::new();
        let mut buffer = [0u8; 4096];
        while let Ok(read) = reader.read(&mut buffer) {
            if read == 0 {
                break;
            }
            output.extend_from_slice(&buffer[..read]);
        }
        let text = String::from_utf8_lossy(&output);
        assert!(text.contains("[/|xterm-256color|unset]"), "{text}");
        assert_eq!(exit_of(status), (0, None));
    }

    #[test]
    fn reports_a_missing_shell_as_a_spawn_error() {
        let error = Pty::spawn(SpawnOptions {
            shell: "/nonexistent/shell",
            args: &[],
            cwd: "/",
            cols: 80,
            rows: 24,
            env: &env(),
        })
        .err()
        .unwrap();
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
    }

    #[test]
    fn makes_the_shell_lead_its_session_and_reports_signals() {
        let pty = Pty::spawn(SpawnOptions {
            shell: "/bin/sh",
            args: &[],
            cwd: "/",
            cols: 80,
            rows: 24,
            env: &env(),
        })
        .unwrap();
        let pid = pty.pid();
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert_eq!(pty.foreground_pgid(), Some(pid));
        pty.resize(100, 30).unwrap();
        let mut writer = pty.writer().unwrap();
        writer.write_all(b"true\n").unwrap();
        signal(pid, Signal::Kill).unwrap();
        let (mut child, _master) = pty.into_child();
        assert_eq!(exit_of(child.wait().unwrap()), (0, Some(libc::SIGKILL)));
    }
}
