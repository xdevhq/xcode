//! `xcode-host`: owns X Code's terminals and measures its processes.
//!
//! With no arguments it is the server's child and speaks the protocol over stdin and stdout.
//! `xcode-host serve --listen <address>` runs it separately, so terminals outlive the server.

#[cfg_attr(not(windows), allow(dead_code))]
mod clear_rewrite;
mod connection;
mod monitor;
#[cfg(target_os = "linux")]
mod owned;
mod protocol;
mod pty;
#[cfg(unix)]
mod pty_unix;
#[cfg(windows)]
mod pty_windows;
mod session;
mod transport;

use std::process::ExitCode;
use std::sync::Arc;

use session::Registry;

pub const TOKEN_ENV: &str = "XCODEAPP_HOST_TOKEN";

pub fn random_hex(bytes: usize) -> String {
    let mut buffer = vec![0u8; bytes];
    getrandom::fill(&mut buffer).expect("the OS random source is available");
    buffer.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn usage() -> ExitCode {
    eprintln!("usage: xcode-host [serve --listen <ws+unix:///path.sock | ws+pipe://./pipe/name>]");
    ExitCode::from(2)
}

fn main() -> ExitCode {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("a tokio runtime starts");
    let registry = Arc::new(Registry::new(random_hex(16)));
    match args
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .as_slice()
    {
        [] => {
            let Some(token) = std::env::var(TOKEN_ENV)
                .ok()
                .filter(|token| !token.is_empty())
            else {
                eprintln!("xcode-host: {TOKEN_ENV} is required in child mode");
                return ExitCode::from(2);
            };
            // SAFETY: no other thread runs yet.
            unsafe { std::env::remove_var(TOKEN_ENV) };
            runtime.block_on(transport::serve_stdio(registry.clone(), token));
            // The server is gone: its terminals go with it.
            registry.end_all();
            ExitCode::SUCCESS
        }
        ["--version"] => {
            println!("xcode-host {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        ["serve", "--listen", address] => {
            let listen = match transport::Address::parse(address) {
                Ok(listen) => listen,
                Err(message) => {
                    eprintln!("xcode-host: {message}");
                    return ExitCode::from(2);
                }
            };
            match runtime.block_on(transport::serve_listener(registry.clone(), listen)) {
                Ok(()) => {
                    registry.end_all();
                    ExitCode::SUCCESS
                }
                Err(error) => {
                    eprintln!("xcode-host: {error}");
                    ExitCode::FAILURE
                }
            }
        }
        _ => usage(),
    }
}
