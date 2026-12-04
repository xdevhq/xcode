//! ConPTY starts every PTY with `CSI 2 J`, which erases the viewport in place instead of
//! scrolling it into scrollback and so wipes restored history. The first one becomes `CSI 22 J`,
//! which keeps those rows in Ghostty's scrollback and does nothing on an empty screen.

const MAX_PENDING: usize = 256;

#[derive(Default)]
pub struct InitialClearRewriter {
    done: bool,
    pending: Vec<u8>,
}

enum Leading {
    Sequence(usize),
    Incomplete,
    Other,
}

/// `ESC [ params final` or `ESC ] text (BEL | ESC \)` at the start of `input`.
fn leading(input: &[u8]) -> Leading {
    if input.first() != Some(&0x1b) {
        return Leading::Other;
    }
    match input.get(1) {
        None => Leading::Incomplete,
        Some(b'[') => {
            for (index, &byte) in input.iter().enumerate().skip(2) {
                match byte {
                    0x20..=0x3f => {}
                    0x40..=0x7e => return Leading::Sequence(index + 1),
                    _ => return Leading::Other,
                }
            }
            Leading::Incomplete
        }
        Some(b']') => {
            let mut index = 2;
            while index < input.len() {
                match input[index] {
                    0x07 => return Leading::Sequence(index + 1),
                    0x1b => {
                        return match input.get(index + 1) {
                            Some(b'\\') => Leading::Sequence(index + 2),
                            None => Leading::Incomplete,
                            Some(_) => Leading::Other,
                        };
                    }
                    _ => index += 1,
                }
            }
            Leading::Incomplete
        }
        Some(_) => Leading::Other,
    }
}

fn enters_alternate_screen(sequence: &[u8]) -> bool {
    sequence.starts_with(b"\x1b[?")
        && sequence.ends_with(b"h")
        && sequence[3..sequence.len() - 1]
            .split(|&byte| byte == b';')
            .any(|mode| matches!(mode, b"47" | b"1047" | b"1049"))
}

impl InitialClearRewriter {
    pub fn push(&mut self, chunk: &[u8]) -> Vec<u8> {
        if self.done {
            return chunk.to_vec();
        }
        let mut input = std::mem::take(&mut self.pending);
        input.extend_from_slice(chunk);
        let mut index = 0;
        while index < input.len() {
            let rest = &input[index..];
            match leading(rest) {
                Leading::Sequence(length) => {
                    let sequence = &rest[..length];
                    if sequence == b"\x1b[2J" {
                        self.done = true;
                        let mut output = input[..index].to_vec();
                        output.extend_from_slice(b"\x1b[22J");
                        output.extend_from_slice(&input[index + length..]);
                        return output;
                    }
                    if enters_alternate_screen(sequence) {
                        self.done = true;
                        return input;
                    }
                    index += length;
                }
                Leading::Incomplete if rest.len() <= MAX_PENDING => {
                    self.pending = rest.to_vec();
                    input.truncate(index);
                    return input;
                }
                _ => {
                    self.done = true;
                    return input;
                }
            }
        }
        input
    }

    pub fn flush(&mut self) -> Vec<u8> {
        self.done = true;
        std::mem::take(&mut self.pending)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewrites_the_first_clear_after_startup_sequences() {
        let mut rewriter = InitialClearRewriter::default();
        assert_eq!(
            rewriter.push(b"\x1b[?25l\x1b]0;pwsh\x07\x1b[2Jhello\x1b[2J"),
            b"\x1b[?25l\x1b]0;pwsh\x07\x1b[22Jhello\x1b[2J"
        );
        assert_eq!(rewriter.push(b"\x1b[2J"), b"\x1b[2J");
    }

    #[test]
    fn holds_a_split_sequence() {
        let mut rewriter = InitialClearRewriter::default();
        assert_eq!(rewriter.push(b"\x1b[2"), b"");
        assert_eq!(rewriter.push(b"J!"), b"\x1b[22J!");
    }

    #[test]
    fn stops_at_text_or_the_alternate_screen() {
        let mut rewriter = InitialClearRewriter::default();
        assert_eq!(rewriter.push(b"PS> \x1b[2J"), b"PS> \x1b[2J");
        let mut rewriter = InitialClearRewriter::default();
        assert_eq!(rewriter.push(b"\x1b[?1049h\x1b[2J"), b"\x1b[?1049h\x1b[2J");
        let mut rewriter = InitialClearRewriter::default();
        assert_eq!(rewriter.push(b"\x1b["), b"");
        assert_eq!(rewriter.flush(), b"\x1b[");
    }
}
