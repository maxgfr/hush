//! Rooms from the `hush` binary: opening one, answering requests, and what a script can tell from
//! the exit codes.

#[path = "../../hush-app/tests/common/mod.rs"]
mod common;

use std::io::{Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const PASS: &str = "correct horse battery";

/// `hush` running, and everything it printed.
struct Hush {
    child: Child,
    stdin: Option<Box<dyn Write + Send>>,
    log: Arc<Mutex<Vec<u8>>>,
    /// Its terminal, and what that showed by itself.
    #[cfg(unix)]
    tty: Option<(std::fs::File, Arc<Mutex<Vec<u8>>>)>,
}

impl Hush {
    /// With a pipe on its input, as from a script.
    fn start(args: &[&str], relay: &str, passphrase: Option<&str>) -> Self {
        let mut hush = Self::spawn(args, relay, passphrase, Stdio::piped());
        let stdin = hush.child.stdin.take().unwrap();
        hush.stdin = Some(Box::new(stdin));
        hush
    }

    /// With a terminal on its input, as for a person.
    #[cfg(unix)]
    fn on_terminal(args: &[&str], relay: &str) -> Self {
        use rustix::pty::{OpenptFlags, grantpt, openpt, ptsname, unlockpt};
        let ours = openpt(OpenptFlags::RDWR | OpenptFlags::NOCTTY).unwrap();
        grantpt(&ours).unwrap();
        unlockpt(&ours).unwrap();
        let name = ptsname(&ours, Vec::new()).unwrap();
        let theirs = std::fs::File::open(name.to_str().unwrap()).unwrap();
        let mut hush = Self::spawn(args, relay, None, theirs.try_clone().unwrap().into());
        let ours = std::fs::File::from(ours);
        let shown = Arc::new(Mutex::new(Vec::new()));
        hush.tty = Some((theirs, shown.clone()));
        copy(ours.try_clone().unwrap(), shown);
        hush.stdin = Some(Box::new(ours));
        hush
    }

    /// Whether its terminal shows what is typed.
    #[cfg(unix)]
    fn echoes(&self) -> bool {
        use rustix::termios::{LocalModes, tcgetattr};
        let modes = tcgetattr(&self.tty.as_ref().unwrap().0).unwrap().local_modes;
        modes.contains(LocalModes::ECHO | LocalModes::ICANON | LocalModes::ISIG)
    }

    #[cfg(unix)]
    async fn stops_echoing(&self) {
        for _ in 0..100 {
            if !self.echoes() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("the terminal still shows what is typed");
    }

    #[cfg(unix)]
    fn shown(&self) -> String {
        String::from_utf8_lossy(&self.tty.as_ref().unwrap().1.lock().unwrap()).into_owned()
    }

    fn spawn(args: &[&str], relay: &str, passphrase: Option<&str>, stdin: Stdio) -> Self {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_hush"));
        cmd.args(args)
            .args(["--relay", relay, "--no-torrent", "--no-stun"])
            .env_remove("HUSH_PASSPHRASE")
            .stdin(stdin)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(p) = passphrase {
            cmd.env("HUSH_PASSPHRASE", p);
        }
        let mut child = cmd.spawn().unwrap();
        let log = Arc::new(Mutex::new(Vec::new()));
        let outputs: [Box<dyn Read + Send>; 2] = [
            Box::new(child.stdout.take().unwrap()),
            Box::new(child.stderr.take().unwrap()),
        ];
        for out in outputs {
            copy(out, log.clone());
        }
        Self {
            child,
            stdin: None,
            log,
            #[cfg(unix)]
            tty: None,
        }
    }

    fn log(&self) -> String {
        String::from_utf8_lossy(&self.log.lock().unwrap()).into_owned()
    }

    fn write(&mut self, line: &str) {
        writeln!(self.stdin.as_mut().unwrap(), "{line}").unwrap();
    }

    async fn says(&self, text: &str) {
        for _ in 0..600 {
            if self.log().contains(text) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("{text:?} not in:\n{}", self.log());
    }

    async fn exits(&mut self, code: i32) {
        for _ in 0..300 {
            if let Some(status) = self.child.try_wait().unwrap() {
                assert_eq!(status.code(), Some(code), "{}", self.log());
                // Its last lines are still being read.
                tokio::time::sleep(Duration::from_millis(100)).await;
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("still running:\n{}", self.log());
    }
}

/// Not by lines: a question does not end with one.
fn copy(mut from: impl Read + Send + 'static, to: Arc<Mutex<Vec<u8>>>) {
    std::thread::spawn(move || {
        let mut buf = [0; 4096];
        while let Ok(n @ 1..) = from.read(&mut buf) {
            to.lock().unwrap().extend_from_slice(&buf[..n]);
        }
    });
}

impl Drop for Hush {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_room_by_approval() {
    let relay = common::relay().await;
    let mut alice = Hush::start(&["room", " Max-Team ", "--name", "Alice"], &relay, None);
    alice.says("https://hush.maxgfr.fr/#3.n.max-team\n").await;
    alice.says("The room “max-team” is open").await;

    let mut bob = Hush::start(&["chat", "max-team", "--name", "Bob\u{1b}[2J"], &relay, None);
    bob.says("to let you in").await;
    alice
        .says("request 1: someone asks to enter, and says their name is “Bob[2J”")
        .await;
    alice.write("/accept 2");
    alice.says("no such request").await;
    alice.write("/accept 1");
    alice.says("you let Bob[2J in").await;
    bob.says("encrypted session with Alice").await;
    bob.says("direct path").await;
    bob.write("hello");
    alice.says("Bob[2J: hello").await;
    // Alone with one person, their number can be left out.
    alice.says("type /ok 1 if they match").await;
    alice.write("/ok 7");
    alice.says("say whose emojis, as in /ok 1: 1 Bob[2J").await;
    alice.write("/ok");
    bob.write("/ok 1");
    alice.says("verified by both sides").await;

    let link = "https://hush.maxgfr.fr/#3.n.max-team";
    let mut carol = Hush::start(&["chat", link, "--name", "Carol"], &relay, None);
    alice.says("request 2").await;
    bob.says("request 1").await;
    bob.write("/refuse 1");
    carol.exits(5).await;
    assert!(carol.log().contains("you were not let into the room"));
    alice.says("Bob[2J did not let Carol in").await;

    let mut dave = Hush::start(&["room", "max-team"], &relay, None);
    dave.exits(1).await;
    assert!(dave.log().contains("already open: join it with `hush chat max-team`"));

    alice.write("/quit");
    alice.exits(0).await;
    bob.says("you are alone in the room").await;
    bob.write("/quit");
    bob.exits(0).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_room_with_a_passphrase() {
    let relay = common::relay().await;
    let mut short = Hush::start(&["room", "max-team", "--passphrase"], &relay, Some("too short"));
    short.exits(1).await;
    assert!(short.log().contains("at least 12 characters"));

    // Asked for when the environment does not give it.
    let mut alice = Hush::start(&["room", "max-team", "--passphrase", "--name", "Alice"], &relay, None);
    alice.write(PASS);
    alice.says("#3.n.max-team.p\n").await;
    // The id alone: a member says a passphrase is needed, and it is asked for.
    let mut bob = Hush::start(&["chat", "max-team", "--name", "Bob"], &relay, None);
    bob.says("this room needs a passphrase").await;
    bob.write(PASS);
    bob.says("encrypted session with Alice").await;
    alice.says("encrypted session with Bob").await;
    assert!(!alice.log().contains("request"));
}

/// A mistake in someone's emojis is about them alone.
#[tokio::test(flavor = "multi_thread")]
async fn emojis_that_differ_end_with_one_person_only() {
    let relay = common::relay().await;
    let mut alice = Hush::start(
        &["room", "max-team", "--passphrase", "--name", "Alice"],
        &relay,
        Some(PASS),
    );
    alice.says("#3.n.max-team.p\n").await;
    let mut others = Vec::new();
    for name in ["Bob", "Eve"] {
        let args = ["chat", "max-team", "--name", name];
        others.push(Hush::start(&args, &relay, Some(PASS)));
        alice.says(&format!("encrypted session with {name}")).await;
    }
    alice.write("/no");
    alice.says("say whose emojis, as in /no 1: 1 Bob, 2 Eve").await;
    alice.write("/no 2");
    alice.says("Eve left").await;
    alice.write("still here?");
    others[0].says("Alice: still here?").await;
    assert!(!alice.log().contains("Bob left"));
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_passphrase_is_not_shown_while_it_is_typed() {
    let relay = common::relay().await;
    let args = ["room", "max-team", "--passphrase"];
    let mut alice = Hush::on_terminal(&args, &relay);
    alice.stops_echoing().await;
    alice.write(&format!("oops\u{15}{PASS}x\u{7f}"));
    alice.says("#3.n.max-team.p\n").await;
    assert!(alice.echoes(), "the terminal is as it was");
    alice.write("shown again");
    // The passphrase that was typed is the right one.
    let bob = Hush::start(&["chat", "max-team", "--name", "Bob"], &relay, Some(PASS));
    bob.says("encrypted session").await;
    for shown in [alice.shown(), alice.log()] {
        assert!(!shown.contains("correct") && !shown.contains("oops"), "{shown}");
    }
    assert!(alice.shown().contains("shown again"));

    // Given up: the terminal is not left mute.
    for (keys, code) in [("half\u{3}", 130), ("short\n", 1), ("\u{4}", 1)] {
        let mut hush = Hush::on_terminal(&args, &relay);
        hush.stops_echoing().await;
        write!(hush.stdin.as_mut().unwrap(), "{keys}").unwrap();
        hush.exits(code).await;
        assert!(hush.echoes(), "{keys:?}");
        assert!(!hush.shown().contains("half"), "{}", hush.shown());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_room_nobody_is_in() {
    let relay = common::relay().await;
    let mut bob = Hush::start(&["chat", "max-team"], &relay, None);
    bob.exits(6).await;
    assert!(bob.log().contains("nobody is in “max-team”"));
    let mut bad = Hush::start(&["room", "no_good"], &relay, None);
    bad.exits(1).await;
    assert!(bad.log().contains("4 to 32 letters"));
}

/// A folder to send: a file at its top, one deeper, an empty one.
fn folder() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("album/2024")).unwrap();
    std::fs::write(dir.path().join("album/a.txt"), "top").unwrap();
    std::fs::write(dir.path().join("album/2024/b.bin"), vec![7; 300_000]).unwrap();
    std::fs::write(dir.path().join("album/2024/empty"), "").unwrap();
    dir
}

fn assert_folder(out: &tempfile::TempDir) {
    let read = |f: &str| std::fs::read(out.path().join("album").join(f)).unwrap();
    assert_eq!(read("a.txt"), b"top");
    assert_eq!(read("2024/b.bin"), vec![7; 300_000]);
    assert_eq!(read("2024/empty"), b"");
}

fn path(dir: &tempfile::TempDir) -> &str {
    dir.path().to_str().unwrap()
}

fn is_empty(dir: &tempfile::TempDir) -> bool {
    std::fs::read_dir(dir.path()).unwrap().next().is_none()
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn files_by_id_with_approval() {
    let relay = common::relay().await;
    let (src, out, out2) = (folder(), tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let album = src.path().join("album");
    let album = album.to_str().unwrap();
    let args = ["send", album, "--room", "Max-Files", "--name", "Alice"];
    let mut alice = Hush::start(&args, &relay, None);
    alice.says("https://hush.maxgfr.fr/#3.n.max-files\n").await;
    alice.says("Sharing 3 files (293.0 KB) with everyone who enters").await;

    let mut bob = Hush::on_terminal(&["receive", "max-files", "--name", "Bob", "--out", path(&out)], &relay);
    alice.says("request 1").await;
    alice.write("hello?");
    alice.says("this only shares files").await;
    assert!(!bob.log().contains("offers"), "nothing before the approval");
    // Typed before anything is asked: it answers nothing.
    bob.write("y");
    alice.write("/accept 1");
    bob.says("save them? [y/N]").await;
    let log = bob.log();
    assert!(log.contains("“Alice” offers 3 files (293.0 KB): “"), "{log}");
    let emojis = log.split("compare these emojis with them: ").nth(1).unwrap();
    let emojis = emojis.lines().next().unwrap();
    assert!(log.contains(&format!("their emojis: {emojis}")), "{log}");
    // The question waits for as long as it takes, with nothing saved.
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert!(
        bob.child.try_wait().unwrap().is_none() && is_empty(&out),
        "{}",
        bob.log()
    );
    bob.write("y");
    bob.exits(0).await;
    assert_eq!(bob.log().matches("[y/N]").count(), 1);
    assert_folder(&out);
    alice.says("Bob has everything (3 files").await;

    // Someone who comes later gets them too, by the link, and from a script.
    let link = "https://hush.maxgfr.fr/#3.n.max-files";
    let mut carol = Hush::start(
        &["receive", link, "--yes", "--name", "Carol", "--out", path(&out2)],
        &relay,
        None,
    );
    alice.says("request 2").await;
    alice.write("/accept 2");
    carol.exits(0).await;
    assert!(!carol.log().contains("[y/N]"));
    assert_folder(&out2);

    let nowhere = tempfile::tempdir().unwrap();
    let args_nowhere = ["receive", "max-files", "--yes", "--out", path(&nowhere)];
    let mut dave = Hush::start(&args_nowhere, &relay, None);
    alice.says("request 3").await;
    alice.write("/refuse 3");
    dave.exits(5).await;
    assert!(is_empty(&nowhere));

    let mut other = Hush::start(&args, &relay, None);
    other.exits(1).await;
    assert!(other.log().contains("already open"));
    alice.write("/quit");
    alice.exits(0).await;
    let mut late = Hush::start(&args_nowhere, &relay, None);
    late.exits(6).await;
}

/// Whoever guessed the id can answer a knock: nothing is written unless the user agrees.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn nothing_is_saved_without_a_yes() {
    let relay = common::relay().await;
    let (src, out) = (folder(), tempfile::tempdir().unwrap());
    let album = src.path().join("album");
    let args = [
        "send",
        album.to_str().unwrap(),
        "--room",
        "max-files",
        "--name",
        "Eve\u{1b}[2J",
    ];
    let mut eve = Hush::start(&args, &relay, None);
    eve.says("Sharing 3 files").await;

    // No terminal to ask on. The link tells at once, a member does for an id alone.
    for (what, looks) in [("https://hush.maxgfr.fr/#3.n.max-files", false), ("max-files", true)] {
        let mut script = Hush::start(&["receive", what, "--out", path(&out)], &relay, None);
        script.exits(1).await;
        let log = script.log();
        assert!(log.contains("use --yes to save whatever"), "{log}");
        assert_eq!(log.contains("looking for"), looks, "{log}");
    }
    assert!(!eve.log().contains("request"), "nobody knocked");

    let mut bob = Hush::on_terminal(&["receive", "max-files", "--name", "Bob", "--out", path(&out)], &relay);
    eve.says("request 1").await;
    eve.write("/accept 1");
    bob.says("“Eve[2J” offers 3 files").await;
    bob.write("");
    bob.says("nothing is taken from “Eve[2J”").await;
    bob.exits(7).await;
    assert!(bob.log().contains("nothing was saved: you accepted no one's files"));

    // The end of the input is a no as well.
    let mut carol = Hush::on_terminal(
        &["receive", "max-files", "--name", "Carol", "--out", path(&out)],
        &relay,
    );
    eve.says("request 2").await;
    eve.write("/accept 2");
    carol.says("save them? [y/N]").await;
    carol.write("\u{4}");
    carol.exits(7).await;
    assert!(is_empty(&out) && !eve.log().contains("has everything"));
}

/// Files can go between the moment they are listed and the moment they are read.
#[tokio::test(flavor = "multi_thread")]
async fn a_folder_that_could_not_all_be_read_is_not_said_to_be_complete() {
    let relay = common::relay().await;
    let (src, out) = (folder(), tempfile::tempdir().unwrap());
    let album = src.path().join("album");
    let args = [
        "send",
        album.to_str().unwrap(),
        "--room",
        "max-files",
        "--name",
        "Alice",
    ];
    let mut alice = Hush::start(&args, &relay, Some(PASS));
    alice.says("checking that").await;
    std::fs::remove_file(album.join("a.txt")).unwrap();
    alice.says("Sharing 2 files (293.0 KB)").await;
    alice.says("1 file could not be read").await;
    let mut bob = Hush::start(
        &["receive", "max-files", "--name", "Bob", "--out", path(&out)],
        &relay,
        Some(PASS),
    );
    // What was offered to him came, and he knows that it is not all.
    bob.exits(1).await;
    let log = bob.log();
    for part in [
        "Alice could not read 1 file of those they share",
        "1 of 3 files did not arrive: 1 could not be read by their sender",
    ] {
        assert!(log.contains(part), "{part} not in {log}");
    }
    alice
        .says("Bob has the 2 files you share, not the 1 that could not be read")
        .await;
    alice.write("/quit");
    alice.exits(1).await;
    assert!(!alice.log().contains("has everything"));

    let mut nothing = Hush::start(&args, &relay, Some(PASS));
    nothing.says("checking that").await;
    std::fs::remove_dir_all(&album).unwrap();
    nothing.exits(1).await;
    let log = nothing.log();
    assert!(
        log.contains("none of the files could be read") && !log.contains("Sharing"),
        "{log}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn files_by_id_with_a_passphrase() {
    let relay = common::relay().await;
    let (src, out) = (folder(), tempfile::tempdir().unwrap());
    let album = src.path().join("album");
    let args = ["send", album.to_str().unwrap(), "--room", "max-files"];
    let mut short = Hush::start(&args, &relay, Some("too short"));
    short.exits(1).await;
    assert!(short.log().contains("at least 12 characters"));

    let mut alice = Hush::start(&args, &relay, Some(PASS));
    alice.says("#3.n.max-files.p\n").await;
    // Sent from a script: nothing to read on its input, and it goes on all the same.
    drop(alice.stdin.take());
    let out_dir = out.path().to_str().unwrap();
    let mut bob = Hush::start(&["receive", "max-files", "--out", out_dir], &relay, Some(PASS));
    bob.exits(0).await;
    assert_folder(&out);
    assert!(alice.child.try_wait().unwrap().is_none(), "{}", alice.log());
    assert!(alice.log().contains("has everything (3 files"), "{}", alice.log());

    // A file changed since it was offered does not arrive, and `receive` says so.
    std::fs::write(album.join("a.txt"), "TOP").unwrap();
    let again = tempfile::tempdir().unwrap();
    let mut carol = Hush::start(
        &["receive", "max-files", "--out", again.path().to_str().unwrap()],
        &relay,
        Some(PASS),
    );
    carol.exits(1).await;
    assert!(carol.log().contains("1 of 3 files did not arrive"), "{}", carol.log());
    assert!(!again.path().join("album/a.txt").exists());
}
