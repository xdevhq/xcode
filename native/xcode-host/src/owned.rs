//! Signalling every process a terminal's shell started, on Linux. Membership is the shell's
//! terminal session, re-checked by start time so a reused pid is never signalled.

use std::collections::BTreeSet;
use std::fs;
use std::io;
use std::path::Path;
use std::thread;
use std::time::{Duration, Instant};

use crate::protocol::{OwnedError, Signal};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Identity {
    pub pid: u32,
    pub group: i64,
    pub session: i64,
    pub start: String,
    pub state: String,
}

const DRAIN_DEADLINE: Duration = Duration::from_secs(2);

pub fn parse_stat(pid: u32, stat: &str) -> Option<Identity> {
    let rest = stat.get(stat.rfind(')')? + 2..)?;
    let fields = rest.split(' ').collect::<Vec<_>>();
    Some(Identity {
        pid,
        state: (*fields.first()?).to_owned(),
        group: fields.get(2)?.parse().ok()?,
        session: fields.get(3)?.parse().ok()?,
        start: (*fields.get(19)?).to_owned(),
    })
}

fn read(proc_root: &Path, pid: u32) -> Result<Option<Identity>, OwnedError> {
    match fs::read_to_string(proc_root.join(pid.to_string()).join("stat")) {
        Ok(stat) => parse_stat(pid, &stat)
            .map(Some)
            .ok_or(OwnedError::InspectionFailed),
        Err(error)
            if error.kind() == io::ErrorKind::NotFound || error.raw_os_error() == Some(3) =>
        {
            Ok(None)
        }
        Err(_) => Err(OwnedError::InspectionFailed),
    }
}

/// The shell's identity once it leads its own session and group; None means unsupported.
pub fn capture(pid: u32) -> Option<Identity> {
    capture_in(Path::new("/proc"), pid)
}

fn capture_in(proc_root: &Path, pid: u32) -> Option<Identity> {
    let initial = read(proc_root, pid).ok()??;
    for _ in 0..20 {
        let current = read(proc_root, pid).ok()??;
        if current.start != initial.start {
            return None;
        }
        if current.session == i64::from(pid) && current.group == i64::from(pid) {
            return Some(current);
        }
        thread::sleep(Duration::from_millis(10));
    }
    None
}

pub struct Drain<'a> {
    pub proc_root: &'a Path,
    pub leader: &'a Identity,
}

impl Drain<'_> {
    fn assert_leader(&self) -> Result<(), OwnedError> {
        if let Some(current) = read(self.proc_root, self.leader.pid)? {
            if current.start != self.leader.start || current.session != self.leader.session {
                return Err(OwnedError::OwnershipChanged);
            }
        }
        Ok(())
    }

    fn census(&self) -> Result<(Vec<Identity>, bool), OwnedError> {
        self.assert_leader()?;
        let mut members = Vec::new();
        let mut complete = true;
        let entries = fs::read_dir(self.proc_root).map_err(|_| OwnedError::InspectionFailed)?;
        for entry in entries.flatten() {
            let Some(pid) = entry
                .file_name()
                .to_str()
                .filter(|name| !name.starts_with('0'))
                .and_then(|name| name.parse::<u32>().ok())
            else {
                continue;
            };
            match read(self.proc_root, pid)? {
                None => complete = false,
                Some(member) if member.session == self.leader.session => members.push(member),
                Some(_) => {}
            }
        }
        self.assert_leader()?;
        Ok((members, complete))
    }

    pub fn signal(
        &self,
        signal: Signal,
        kill: &dyn Fn(i64, Signal) -> io::Result<()>,
    ) -> Result<(), OwnedError> {
        let (members, _) = self.census()?;
        let mut groups = members
            .iter()
            .map(|member| member.group)
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect::<Vec<_>>();
        // The leader's group goes last, after its jobs.
        groups.sort_by_key(|group| (*group == self.leader.group, *group));
        for group in groups {
            if group <= 1 {
                return Err(OwnedError::OwnershipChanged);
            }
            let mut owned = false;
            for member in members.iter().filter(|member| member.group == group) {
                let Some(current) = read(self.proc_root, member.pid)? else {
                    continue;
                };
                if current.start != member.start
                    || current.session != self.leader.session
                    || current.group != group
                {
                    return Err(OwnedError::OwnershipChanged);
                }
                if current.state != "Z" && current.state != "X" {
                    owned = true;
                }
            }
            if !owned {
                continue;
            }
            self.assert_leader()?;
            if let Err(error) = kill(group, signal) {
                if error.raw_os_error() != Some(3) {
                    return Err(OwnedError::SignalFailed);
                }
            }
        }
        Ok(())
    }

    /// Two matching complete censuses with no live member prove the session is empty.
    pub fn await_exit(&self) -> Result<(), OwnedError> {
        let deadline = Instant::now() + DRAIN_DEADLINE;
        let mut previous_empty: Option<Vec<String>> = None;
        loop {
            let (members, complete) = self.census()?;
            let live = members
                .iter()
                .any(|member| member.state != "Z" && member.state != "X");
            if complete && !live {
                let mut identities = members
                    .iter()
                    .map(|member| format!("{}:{}", member.pid, member.start))
                    .collect::<Vec<_>>();
                identities.sort();
                if previous_empty.as_ref() == Some(&identities) {
                    return Ok(());
                }
                previous_empty = Some(identities);
            } else {
                previous_empty = None;
            }
            if Instant::now() >= deadline {
                return Err(OwnedError::Deadline);
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}

pub fn kill_group(group: i64, signal: Signal) -> io::Result<()> {
    // SAFETY: kill has no memory effects.
    if unsafe {
        libc::kill(
            -(group as libc::pid_t),
            crate::pty_unix::signal_number(signal),
        )
    } == -1
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn stat(pid: u32, state: &str, group: i64, session: i64, start: &str) -> String {
        let mut fields = vec!["0"; 20];
        fields[0] = state;
        let group = group.to_string();
        let session = session.to_string();
        fields[2] = &group;
        fields[3] = &session;
        fields[19] = start;
        format!("{pid} (sh (x) y) {}", fields.join(" "))
    }

    fn fake_proc(entries: &[(u32, String)]) -> tempdir::TempDir {
        let dir = tempdir::TempDir::new();
        for (pid, stat) in entries {
            fs::create_dir_all(dir.path().join(pid.to_string())).unwrap();
            fs::write(dir.path().join(pid.to_string()).join("stat"), stat).unwrap();
        }
        dir
    }

    mod tempdir {
        pub struct TempDir(std::path::PathBuf);
        impl TempDir {
            pub fn new() -> Self {
                let mut bytes = [0u8; 8];
                getrandom::fill(&mut bytes).unwrap();
                let path = std::env::temp_dir().join(format!(
                    "xcode-host-proc-{}",
                    bytes
                        .iter()
                        .map(|byte| format!("{byte:02x}"))
                        .collect::<String>()
                ));
                std::fs::create_dir_all(&path).unwrap();
                Self(path)
            }
            pub fn path(&self) -> &std::path::Path {
                &self.0
            }
        }
        impl Drop for TempDir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
    }

    #[test]
    fn parses_names_with_spaces_and_parentheses() {
        let identity = parse_stat(42, &stat(42, "S", 40, 41, "123")).unwrap();
        assert_eq!(identity.group, 40);
        assert_eq!(identity.session, 41);
        assert_eq!(identity.start, "123");
        assert_eq!(identity.state, "S");
    }

    #[test]
    fn captures_only_a_session_leader() {
        let dir = fake_proc(&[
            (10, stat(10, "S", 10, 10, "5")),
            (11, stat(11, "S", 10, 10, "6")),
        ]);
        assert!(capture_in(dir.path(), 10).is_some());
        assert!(capture_in(dir.path(), 11).is_none());
        assert!(capture_in(dir.path(), 12).is_none());
    }

    #[test]
    fn signals_job_groups_before_the_leader_and_skips_zombies() {
        let dir = fake_proc(&[
            (10, stat(10, "S", 10, 10, "5")),
            (20, stat(20, "S", 20, 10, "6")),
            (30, stat(30, "Z", 30, 10, "7")),
            (40, stat(40, "S", 40, 99, "8")),
        ]);
        let leader = capture_in(dir.path(), 10).unwrap();
        let signalled = RefCell::new(Vec::new());
        Drain {
            proc_root: dir.path(),
            leader: &leader,
        }
        .signal(Signal::Term, &|group, _| {
            signalled.borrow_mut().push(group);
            Ok(())
        })
        .unwrap();
        assert_eq!(signalled.into_inner(), vec![20, 10]);
    }

    #[test]
    fn refuses_when_the_leader_was_replaced() {
        let dir = fake_proc(&[(10, stat(10, "S", 10, 10, "5"))]);
        let leader = capture_in(dir.path(), 10).unwrap();
        fs::write(dir.path().join("10/stat"), stat(10, "S", 10, 10, "9")).unwrap();
        let drain = Drain {
            proc_root: dir.path(),
            leader: &leader,
        };
        assert_eq!(
            drain.signal(Signal::Term, &|_, _| Ok(())),
            Err(OwnedError::OwnershipChanged)
        );
    }

    #[test]
    fn exit_needs_two_matching_empty_censuses() {
        let dir = fake_proc(&[(30, stat(30, "Z", 30, 10, "7"))]);
        let leader = Identity {
            pid: 10,
            group: 10,
            session: 10,
            start: "5".into(),
            state: "S".into(),
        };
        let drain = Drain {
            proc_root: dir.path(),
            leader: &leader,
        };
        assert_eq!(drain.await_exit(), Ok(()));
        fs::write(dir.path().join("30/stat"), stat(30, "S", 30, 10, "7")).unwrap();
        assert_eq!(drain.await_exit(), Err(OwnedError::Deadline));
    }
}
