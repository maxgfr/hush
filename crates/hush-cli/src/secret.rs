//! Asking for a passphrase, without showing it when a person types it.

use anyhow::Result;
use std::io::Write;

pub fn read(prompt: &str) -> Result<String> {
    eprint!("{prompt}: ");
    std::io::stderr().flush()?;
    #[cfg(unix)]
    if let Some(hidden) = terminal::Hidden::start() {
        return hidden.read();
    }
    let mut s = String::new();
    std::io::stdin().read_line(&mut s)?;
    Ok(s.trim_end_matches(['\r', '\n']).to_string())
}

#[cfg(unix)]
mod terminal {
    use anyhow::{Context, Result};
    use rustix::termios::{LocalModes, OptionalActions, SpecialCodeIndex, Termios, isatty, tcgetattr, tcsetattr};
    use std::io::Read;

    /// A terminal that shows nothing of what is typed. It is as it was once this is dropped.
    ///
    /// The terminal then does not turn Ctrl-C into a signal, which would end us before that, so keys
    /// come one by one and we edit the line ourselves.
    pub struct Hidden {
        before: Termios,
    }

    impl Hidden {
        /// `None`: the input is no terminal.
        pub fn start() -> Option<Self> {
            let stdin = std::io::stdin();
            if !isatty(&stdin) {
                return None;
            }
            let before = tcgetattr(&stdin).ok()?;
            let mut hidden = before.clone();
            hidden
                .local_modes
                .remove(LocalModes::ECHO | LocalModes::ICANON | LocalModes::ISIG);
            hidden.special_codes[SpecialCodeIndex::VMIN] = 1;
            hidden.special_codes[SpecialCodeIndex::VTIME] = 0;
            tcsetattr(&stdin, OptionalActions::Now, &hidden).ok()?;
            Some(Self { before })
        }

        pub fn read(self) -> Result<String> {
            let mut line = Vec::new();
            let mut key = [0];
            let end = loop {
                match std::io::stdin().read(&mut key) {
                    Ok(0) => break End::Line,
                    Ok(_) => {
                        if let Some(end) = typed(&mut line, key[0]) {
                            break end;
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                    Err(e) => return Err(e.into()),
                }
            };
            drop(self);
            eprintln!();
            if end == End::Interrupt {
                std::process::exit(130);
            }
            String::from_utf8(line).context("what was typed is not text")
        }
    }

    impl Drop for Hidden {
        fn drop(&mut self) {
            let _ = tcsetattr(std::io::stdin(), OptionalActions::Now, &self.before);
        }
    }

    #[derive(Debug, PartialEq, Eq)]
    enum End {
        Line,
        Interrupt,
    }

    /// One more key of the line, as a terminal edits it.
    fn typed(line: &mut Vec<u8>, key: u8) -> Option<End> {
        match key {
            b'\r' | b'\n' => return Some(End::Line),
            0x03 => return Some(End::Interrupt),
            // Ctrl-D ends the input when nothing is typed.
            0x04 => return line.is_empty().then_some(End::Line),
            // A character can be several bytes: the last ones start with the bits 10.
            0x08 | 0x7f => while line.pop().is_some_and(|b| b & 0xc0 == 0x80) {},
            // Ctrl-U
            0x15 => line.clear(),
            0x00..0x20 => {}
            _ => line.push(key),
        }
        None
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn a_line_is_edited_without_being_seen() {
            let read = |keys: &str| {
                let mut line = Vec::new();
                let end = keys.bytes().find_map(|k| typed(&mut line, k));
                (String::from_utf8(line).unwrap(), end)
            };
            assert_eq!(read("pass word\r"), ("pass word".into(), Some(End::Line)));
            assert_eq!(read("wrong\x15caf\u{e9}\u{1f98a}\x7f\x7fe\n").0, "cafe");
            assert_eq!(read("\x7fa\x1b\n").0, "a");
            assert_eq!(read("a\x04b\n").0, "ab");
            assert_eq!(read("\x04"), (String::new(), Some(End::Line)));
            assert_eq!(read("abc\x03").1, Some(End::Interrupt));
            assert_eq!(read("abc").1, None);
        }
    }
}
