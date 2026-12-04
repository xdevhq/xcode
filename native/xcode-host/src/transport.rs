//! Where connections come from: the server's pipes in child mode, or a private local socket.

use std::io;
use std::path::PathBuf;
use std::sync::Arc;

use crate::session::Registry;
use crate::{connection, random_hex};

pub async fn serve_stdio(registry: Arc<Registry>, token: String) {
    let stream = tokio::io::join(tokio::io::stdin(), tokio::io::stdout());
    connection::serve(stream, registry, &token).await;
}

#[derive(Debug, PartialEq, Eq)]
pub enum Address {
    Unix(PathBuf),
    Pipe(String),
}

impl Address {
    pub fn parse(address: &str) -> Result<Self, String> {
        if let Some(path) = address.strip_prefix("ws+unix://") {
            if !path.starts_with('/') {
                return Err(format!("{address}: the socket path must be absolute"));
            }
            if path.contains(':') {
                return Err(format!("{address}: the socket path cannot contain ':'"));
            }
            return Ok(Self::Unix(PathBuf::from(path)));
        }
        if let Some(name) = address.strip_prefix("ws+pipe://./pipe/") {
            if name.is_empty() || name.contains(['/', '\\', ':']) {
                return Err(format!("{address}: invalid pipe name"));
            }
            return Ok(Self::Pipe(format!(r"\\.\pipe\{name}")));
        }
        Err(format!(
            "{address}: expected ws+unix:///absolute/path.sock or ws+pipe://./pipe/<name>"
        ))
    }
}

#[cfg(unix)]
pub fn token_path(socket: &std::path::Path) -> PathBuf {
    let mut path = socket.as_os_str().to_owned();
    path.push(".token");
    PathBuf::from(path)
}

/// A folder only this user can change, so nobody else can replace the socket or read the token.
#[cfg(unix)]
pub fn check_private_folder(socket: &std::path::Path) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;
    let folder = socket
        .parent()
        .ok_or_else(|| format!("{}: no parent folder", socket.display()))?;
    let metadata =
        std::fs::metadata(folder).map_err(|error| format!("{}: {error}", folder.display()))?;
    // SAFETY: getuid cannot fail.
    let uid = unsafe { libc::getuid() };
    if metadata.uid() != uid {
        return Err(format!("{}: not owned by this user", folder.display()));
    }
    if metadata.mode() & 0o022 != 0 {
        return Err(format!("{}: writable by other users", folder.display()));
    }
    Ok(())
}

#[cfg(unix)]
fn write_private(path: &std::path::Path, contents: &str) -> io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let _ = std::fs::remove_file(path);
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(contents.as_bytes())
}

#[cfg(unix)]
pub async fn serve_listener(registry: Arc<Registry>, address: Address) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    use tokio::net::{UnixListener, UnixStream};
    use tokio::signal::unix::{SignalKind, signal};

    let Address::Unix(socket) = address else {
        return Err(io::Error::other("named pipes exist only on Windows"));
    };
    check_private_folder(&socket).map_err(io::Error::other)?;
    if socket.exists() {
        if UnixStream::connect(&socket).await.is_ok() {
            return Err(io::Error::other(format!(
                "{}: another helper is already listening",
                socket.display()
            )));
        }
        std::fs::remove_file(&socket)?;
    }
    let listener = UnixListener::bind(&socket)?;
    std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600))?;
    let token = random_hex(32);
    let token_file = token_path(&socket);
    write_private(&token_file, &token)?;
    let token: Arc<str> = token.into();
    // Readiness for whoever started the helper: the socket and token are in place.
    println!("listening ws+unix://{}", socket.display());

    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let result = loop {
        tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok((stream, _)) => {
                    let registry = registry.clone();
                    let token = token.clone();
                    tokio::spawn(async move { connection::serve(stream, registry, &token).await });
                }
                Err(error) => break Err(error),
            },
            _ = terminate.recv() => break Ok(()),
            _ = interrupt.recv() => break Ok(()),
        }
    };
    let _ = std::fs::remove_file(&socket);
    let _ = std::fs::remove_file(&token_file);
    result
}

#[cfg(windows)]
pub fn pipe_token_path(pipe: &str) -> io::Result<PathBuf> {
    let base = std::env::var_os("LOCALAPPDATA")
        .ok_or_else(|| io::Error::other("LOCALAPPDATA is not set"))?;
    let name = pipe.rsplit('\\').next().unwrap_or(pipe);
    Ok(PathBuf::from(base)
        .join("xcode")
        .join("host")
        .join(format!("{name}.token")))
}

#[cfg(windows)]
pub async fn serve_listener(registry: Arc<Registry>, address: Address) -> io::Result<()> {
    use tokio::net::windows::named_pipe::ServerOptions;

    let Address::Pipe(pipe) = address else {
        return Err(io::Error::other("unix sockets are not used on Windows"));
    };
    let security = crate::pty_windows::UserOnlySecurity::new()?;
    let create = |first: bool| {
        let mut options = ServerOptions::new();
        options
            .first_pipe_instance(first)
            .reject_remote_clients(true);
        // SAFETY: the attributes outlive the call and describe a valid security descriptor.
        unsafe { options.create_with_security_attributes_raw(&pipe, security.attributes()) }
    };
    let mut server = create(true)?;
    let token = random_hex(32);
    let token_file = pipe_token_path(&pipe)?;
    if let Some(folder) = token_file.parent() {
        std::fs::create_dir_all(folder)?;
    }
    std::fs::write(&token_file, &token)?;
    let token: Arc<str> = token.into();
    println!("listening {pipe}");
    let result = loop {
        tokio::select! {
            connected = server.connect() => {
                if let Err(error) = connected {
                    break Err(error);
                }
                let stream = std::mem::replace(&mut server, create(false)?);
                let registry = registry.clone();
                let token = token.clone();
                tokio::spawn(async move { connection::serve(stream, registry, &token).await });
            }
            _ = tokio::signal::ctrl_c() => break Ok(()),
        }
    };
    let _ = std::fs::remove_file(&token_file);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_socket_and_pipe_addresses() {
        assert_eq!(
            Address::parse("ws+unix:///run/user/1/xcode/host.sock"),
            Ok(Address::Unix("/run/user/1/xcode/host.sock".into()))
        );
        assert_eq!(
            Address::parse("ws+pipe://./pipe/xcode-host"),
            Ok(Address::Pipe(r"\\.\pipe\xcode-host".into()))
        );
        assert!(Address::parse("ws+unix://relative.sock").is_err());
        assert!(Address::parse("ws+unix:///a:b.sock").is_err());
        assert!(Address::parse("ws://127.0.0.1:80").is_err());
        assert!(Address::parse("ws+pipe://./pipe/").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_folders_other_users_can_write() {
        use std::os::unix::fs::PermissionsExt;
        let folder = std::env::temp_dir().join(format!("xcode-host-folder-{}", random_hex(4)));
        std::fs::create_dir(&folder).unwrap();
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(check_private_folder(&folder.join("host.sock")).is_ok());
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o777)).unwrap();
        assert!(check_private_folder(&folder.join("host.sock")).is_err());
        std::fs::remove_dir(&folder).unwrap();
        assert!(check_private_folder(&folder.join("host.sock")).is_err());
    }
}
