//! What `hush receive` takes in a room, and whom it asks about first.

use crate::{count, human};
use anyhow::{Result, bail};
use std::collections::{HashMap, HashSet, VecDeque};
use std::time::Duration;
use tokio::time::Instant;

/// Members of a room say when they offered all they share. Of one who never said anything about it, how
/// long nothing more has to come before that is taken for the end.
const QUIET: Duration = Duration::from_secs(3);
/// Our last words (that the files arrived) have this long to leave.
const LINGER: Duration = Duration::from_secs(1);
/// A folder is many offers: how long after the last one its question comes, and how long at most.
const GATHER: Duration = Duration::from_millis(800);
const GATHER_MAX: Duration = Duration::from_secs(4);
/// After a question is gone unanswered, how long before the next one: an answer on its way must not
/// go to someone else.
const SETTLE: Duration = Duration::from_secs(2);
/// Files named in a question.
const NAMED: usize = 5;

/// Whether files are saved as they are offered.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Consent {
    /// The passphrase proves who can be there, or `--yes`.
    #[default]
    Given,
    /// Each person's files wait for a yes.
    Ask,
    /// There is nobody left to answer.
    Refused,
}

/// In a room entered by approval, whoever guessed the id can pass for a member: nothing is saved
/// unless the user says so.
pub fn consent(by_approval: bool, yes: bool, terminal: bool) -> Result<Consent> {
    match (by_approval && !yes, terminal) {
        (false, _) => Ok(Consent::Given),
        (true, true) => Ok(Consent::Ask),
        (true, false) => bail!(
            "in a room entered by approval, `hush receive` asks before it saves files, and there is no terminal to answer from: use --yes to save whatever anyone there offers"
        ),
    }
}

/// Files were offered, and none was wanted.
#[derive(Debug)]
pub struct NothingTaken;

impl std::fmt::Display for NothingTaken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("nothing was saved: you accepted no one's files")
    }
}

impl std::error::Error for NothingTaken {}

/// Someone in the room who offers files.
#[derive(Default)]
struct Person {
    name: String,
    /// The emojis to compare with them.
    emojis: String,
    answer: Option<bool>,
    /// What they offer until they are answered for: id, name, size.
    offers: Vec<(String, String, u64)>,
    /// When the first and the last of these came.
    since: Option<(Instant, Instant)>,
    /// Whether they have more files to offer, once they said it.
    more: Option<bool>,
    /// How many of their files they could not read.
    missing: usize,
    /// When there was a way for them to say it, or when they last offered something.
    latest: Option<Instant>,
    /// Nothing comes from them any more.
    away: bool,
}

/// What the user answered about someone.
#[derive(Debug, PartialEq, Eq)]
pub struct Answer {
    pub yes: bool,
    pub name: String,
    pub files: Vec<String>,
}

#[derive(Default)]
pub struct Taking {
    pub consent: Consent,
    people: HashMap<String, Person>,
    /// Who waits for an answer, the first to offer first.
    asking: VecDeque<String>,
    /// The first of them was asked about.
    asked: bool,
    not_before: Option<Instant>,
    /// Files on their way, and who offered them.
    pending: HashMap<String, String>,
    saved: usize,
    failed: usize,
    /// Someone's files were turned down.
    declined: bool,
    /// Someone left before they were answered for.
    unanswered: bool,
    /// Someone left before they offered all their files.
    cut_short: bool,
    /// How many files those who left could not read.
    missing: usize,
    /// When a file was last offered, saved or lost.
    last: Option<Instant>,
}

impl Taking {
    pub fn met(&mut self, peer: &str, name: String, emojis: String) {
        let person = self.people.entry(peer.into()).or_default();
        (person.name, person.emojis) = (name, emojis);
    }

    pub fn renamed(&mut self, peer: &str, name: String) {
        if let Some(p) = self.people.get_mut(peer) {
            p.name = name;
        }
    }

    /// There is a way for their messages to come.
    pub fn reachable(&mut self, peer: &str, now: Instant) {
        if let Some(p) = self.people.get_mut(peer) {
            p.latest.get_or_insert(now);
        }
    }

    /// They have more to offer, or that was all but for the `missing` files that they could not read.
    pub fn sharing(&mut self, peer: &str, more: bool, missing: usize, now: Instant) {
        let person = self.people.entry(peer.into()).or_default();
        person.more = Some(more);
        if more {
            return;
        }
        person.missing = missing;
        if self.missing(&self.people[peer]) > 0 {
            // Even if none of them could be offered, there is nothing to wait for.
            self.last = Some(now);
        }
    }

    /// Files of theirs that the user wanted and that they could not read.
    fn missing(&self, person: &Person) -> usize {
        if self.wanted(person) == Some(true) {
            person.missing
        } else {
            0
        }
    }

    pub fn away(&mut self, peer: &str, away: bool) {
        self.people.entry(peer.into()).or_default().away = away;
    }

    /// Whether their files are saved. `None`: to be asked.
    fn wanted(&self, person: &Person) -> Option<bool> {
        match self.consent {
            Consent::Given => Some(true),
            Consent::Ask => person.answer,
            Consent::Refused => person.answer.or(Some(false)),
        }
    }

    /// A file is offered: whether to download it now.
    pub fn offered(&mut self, peer: &str, id: &str, name: &str, size: u64, now: Instant) -> bool {
        self.last = Some(now);
        self.people.entry(peer.into()).or_default().latest = Some(now);
        let answer = self.wanted(&self.people[peer]);
        let person = self.people.get_mut(peer).expect("just added");
        match answer {
            Some(true) => {
                self.pending.insert(id.into(), peer.into());
            }
            Some(false) => self.declined = true,
            None => {
                person.offers.push((id.into(), name.into(), size));
                person.since = Some((person.since.map_or(now, |(first, _)| first), now));
                if !self.asking.iter().any(|p| p == peer) {
                    self.asking.push_back(peer.into());
                }
            }
        }
        answer == Some(true)
    }

    /// When to ask the next question, if there is one and none waits already.
    pub fn ask_at(&self) -> Option<Instant> {
        let person = self.people.get(self.asking.front()?)?;
        let (first, latest) = person.since?;
        let ready = match person.more {
            Some(false) => latest,
            _ => (latest + GATHER).min(first + GATHER_MAX),
        };
        (!self.asked).then(|| self.not_before.map_or(ready, |t| t.max(ready)))
    }

    /// The next question. From now on, an answer is about this person.
    pub fn ask(&mut self) -> Option<String> {
        let peer = self.asking.front()?;
        let p = self.people.get(peer)?;
        self.asked = true;
        let mut named: Vec<String> = p.offers.iter().take(NAMED).map(|(_, n, _)| format!("“{n}”")).collect();
        if p.offers.len() > NAMED {
            named.push(format!("and {} more", p.offers.len() - NAMED));
        }
        if p.more == Some(true) {
            named.push("with more to come".into());
        }
        let size = p.offers.iter().fold(0, |sum: u64, (_, _, s)| sum.saturating_add(*s));
        Some(format!(
            "\n? {} offers {} ({}): {}\n  their emojis: {} — the same on their side, or it is someone else\n  save them? [y/N] ",
            quoted(&p.name, peer),
            count(p.offers.len()),
            human(size),
            named.join(", "),
            p.emojis
        ))
    }

    /// A line typed by the user. It answers the question on the screen, or nothing: what was typed
    /// before a question was seen is not about it.
    pub fn answer(&mut self, line: &str, now: Instant) -> Option<Answer> {
        if !std::mem::take(&mut self.asked) {
            return None;
        }
        let peer = self.asking.pop_front()?;
        Some(self.decide(
            &peer,
            matches!(line.trim().to_ascii_lowercase().as_str(), "y" | "yes"),
            now,
        ))
    }

    /// Nobody answers any more: that is a no to everyone who was not answered for.
    pub fn closed(&mut self, now: Instant) {
        self.consent = Consent::Refused;
        self.asked = false;
        while let Some(peer) = self.asking.pop_front() {
            self.decide(&peer, false, now);
        }
    }

    fn decide(&mut self, peer: &str, yes: bool, now: Instant) -> Answer {
        self.last = Some(now);
        self.declined |= !yes;
        let p = self.people.entry(peer.into()).or_default();
        p.answer = Some(yes);
        let files: Vec<String> = std::mem::take(&mut p.offers).into_iter().map(|(id, ..)| id).collect();
        let name = quoted(&p.name, peer);
        if yes {
            self.pending
                .extend(files.iter().map(|id| (id.clone(), peer.to_string())));
        }
        Answer { yes, name, files }
    }

    pub fn over(&mut self, id: &str, saved: bool) {
        if self.pending.remove(id).is_some() {
            *(if saved { &mut self.saved } else { &mut self.failed }) += 1;
            self.last = Some(Instant::now());
        }
    }

    /// Withdrawn by its sender before it came: there is nothing left to wait for. Whether that
    /// takes back the question on the screen.
    pub fn withdrawn(&mut self, id: &str, now: Instant) -> bool {
        self.pending.remove(id);
        let mut empty = Vec::new();
        for peer in &self.asking {
            if let Some(p) = self.people.get_mut(peer) {
                p.offers.retain(|(offer, ..)| offer != id);
                if p.offers.is_empty() {
                    p.since = None;
                    empty.push(peer.clone());
                }
            }
        }
        empty.iter().any(|peer| self.dequeue(peer, now))
    }

    /// Someone left: what they had not sent will not come. Whether that takes back the question on
    /// the screen.
    pub fn left(&mut self, peer: &str, now: Instant) -> bool {
        let theirs: HashSet<String> = self
            .pending
            .iter()
            .filter(|(_, p)| *p == peer)
            .map(|(id, _)| id.clone())
            .collect();
        for id in theirs {
            self.over(&id, false);
        }
        self.unanswered |= self.asking.iter().any(|p| p == peer);
        if let Some(p) = self.people.remove(peer) {
            self.cut_short |= p.more == Some(true) && self.wanted(&p) == Some(true);
            self.missing += self.missing(&p);
        }
        self.dequeue(peer, now)
    }

    fn dequeue(&mut self, peer: &str, now: Instant) -> bool {
        let shown = self.asked && self.asking.front().is_some_and(|p| p == peer);
        if shown {
            self.asked = false;
            self.not_before = Some(now + SETTLE);
        }
        self.asking.retain(|p| p != peer);
        shown
    }

    pub fn nothing_offered(&self) -> bool {
        self.last.is_none()
    }

    /// When to leave, unless something else is offered meanwhile. Never while an answer is due, nor
    /// while someone there has files to offer, or had no way to say so yet.
    pub fn done_at(&self) -> Option<Instant> {
        if !self.pending.is_empty() || !self.asking.is_empty() {
            return None;
        }
        let mut at = self.last? + LINGER;
        for p in self.people.values() {
            if p.away || self.wanted(p) == Some(false) {
                continue;
            }
            match p.more {
                Some(true) => return None,
                Some(false) => {}
                None => at = at.max(p.latest? + QUIET),
            }
        }
        Some(at)
    }

    pub fn leaving(&mut self) {
        self.last = None;
    }

    /// Whether everything the user wanted is here.
    pub fn result(&self) -> Result<()> {
        let unfinished = |p: &Person| p.more == Some(true) && self.wanted(p) == Some(true);
        let cut_short = self.cut_short || self.people.values().any(unfinished);
        let missing = self.missing + self.people.values().map(|p| self.missing(p)).sum::<usize>();
        match self.failed + self.pending.len() + missing {
            0 if cut_short => bail!("some files did not arrive: their sender was gone before offering all of them"),
            0 if self.saved > 0 => Ok(()),
            0 if self.declined || !self.asking.is_empty() => Err(NothingTaken.into()),
            0 if self.unanswered => bail!("nothing was saved: whoever offered files left before you answered"),
            0 => Ok(()),
            n if missing > 0 => bail!(
                "{n} of {} files did not arrive: {missing} could not be read by their sender",
                n + self.saved
            ),
            n => bail!("{n} of {} files did not arrive", n + self.saved),
        }
    }
}

fn quoted(name: &str, peer: &str) -> String {
    if name.is_empty() {
        format!("peer {}", peer.chars().take(8).collect::<String>())
    } else {
        format!("“{name}”")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECOND: Duration = Duration::from_secs(1);

    fn asking() -> (Taking, Instant) {
        let mut t = Taking {
            consent: Consent::Ask,
            ..Taking::default()
        };
        let now = Instant::now();
        t.met("alice", "Alice".into(), "🎺 🌵".into());
        t.met("eve", "Eve".into(), "⚓ 🍓".into());
        for peer in ["alice", "eve"] {
            t.reachable(peer, now);
        }
        (t, now)
    }

    #[test]
    fn only_a_room_by_approval_needs_a_yes() {
        for terminal in [true, false] {
            assert_eq!(consent(false, false, terminal).unwrap(), Consent::Given);
            assert_eq!(consent(false, true, terminal).unwrap(), Consent::Given);
            assert_eq!(consent(true, true, terminal).unwrap(), Consent::Given);
        }
        assert_eq!(consent(true, false, true).unwrap(), Consent::Ask);
        let e = consent(true, false, false).unwrap_err().to_string();
        assert!(e.contains("--yes"), "{e}");
    }

    #[test]
    fn a_room_is_left_once_everything_offered_came_and_nothing_more_does() {
        let (mut t, now) = (Taking::default(), Instant::now());
        assert!(t.done_at().is_none(), "nothing offered yet");
        assert!(t.offered("alice", "a", "a", 1, now) && t.offered("bob", "b", "b", 1, now));
        t.over("a", true);
        t.over("a", true); // said twice
        assert!(t.done_at().is_none(), "b is on its way");
        assert!(t.result().is_err());
        t.over("b", true);
        assert_eq!(t.done_at(), Some((now + QUIET).max(t.last.unwrap() + LINGER)));
        assert!(t.result().is_ok() && t.ask_at().is_none());
        t.offered("bob", "c", "c", 1, now);
        t.left("alice", now);
        assert!(t.done_at().is_none());
        t.left("bob", now);
        assert!(t.done_at().is_some());
        assert_eq!(t.result().unwrap_err().to_string(), "1 of 3 files did not arrive");
    }

    /// Someone who says so is waited for as long as it takes, and not a moment longer.
    #[test]
    fn a_folder_ends_when_its_sender_says_so() {
        let (mut t, now) = (Taking::default(), Instant::now());
        let at = |s| now + SECOND * s;
        t.met("alice", "Alice".into(), String::new());
        t.sharing("alice", true, 0, now);
        t.offered("alice", "a", "a", 1, now);
        t.over("a", true);
        t.last = Some(at(1));
        assert_eq!(t.done_at(), None, "the next file is still being read");
        assert!(
            t.result().unwrap_err().to_string().contains("did not arrive"),
            "stopped before the end"
        );
        t.offered("alice", "b", "b", 1, at(60));
        t.sharing("alice", false, 0, now);
        assert_eq!(t.done_at(), None, "b is on its way");
        t.over("b", true);
        t.last = Some(at(61));
        assert_eq!(t.done_at(), Some(at(61) + LINGER));
        assert!(t.result().is_ok());
        // Someone who just came may have files too, and cannot say so before there is a path.
        t.met("bob", "Bob".into(), String::new());
        assert_eq!(t.done_at(), None);
        t.reachable("bob", at(62));
        t.reachable("bob", at(63)); // another path
        assert_eq!(t.done_at(), Some(at(62) + QUIET));
        t.sharing("bob", true, 0, now);
        assert_eq!(t.done_at(), None);
        // Silent for minutes, Bob is not waited for: what he had to offer did not come.
        t.away("bob", true);
        assert_eq!(t.done_at(), Some(at(61) + LINGER));
        assert!(t.result().is_err());
        t.away("bob", false);
        assert_eq!(t.done_at(), None);
        t.left("bob", at(64));
        assert!(t.done_at().is_some());
        assert!(t.result().unwrap_err().to_string().contains("did not arrive"));
    }

    #[test]
    fn files_their_sender_could_not_read_did_not_arrive() {
        let (mut t, now) = (Taking::default(), Instant::now());
        let error = |t: &Taking| t.result().unwrap_err().to_string();
        // None of hers could be read: there is nothing to wait for.
        t.met("alice", "Alice".into(), String::new());
        t.sharing("alice", true, 0, now);
        t.sharing("alice", false, 2, now);
        assert_eq!(t.done_at(), Some(now + LINGER));
        let why = "could not be read by their sender";
        assert_eq!(error(&t), format!("2 of 2 files did not arrive: 2 {why}"));
        // She shares more: the number is that of all her files. It stays when she leaves.
        t.sharing("alice", true, 0, now);
        t.offered("alice", "a", "a", 1, now);
        t.sharing("alice", false, 3, now);
        t.over("a", true);
        t.left("alice", now);
        assert_eq!(error(&t), format!("3 of 4 files did not arrive: 3 {why}"));
        t.offered("bob", "b", "b", 1, now);
        t.over("b", false);
        assert_eq!(error(&t), format!("4 of 5 files did not arrive: 3 {why}"));

        // Only the files of those who were accepted count.
        let (mut t, now) = asking();
        for (peer, answer) in [("eve", "n"), ("alice", "y")] {
            t.offered(peer, peer, peer, 1, now);
            t.sharing(peer, false, 1, now);
            t.ask().unwrap();
            t.answer(answer, now).unwrap();
            t.over(peer, true);
            assert_eq!(t.result().unwrap_err().is::<NothingTaken>(), peer == "eve");
        }
        assert_eq!(error(&t), format!("1 of 2 files did not arrive: 1 {why}"));
    }

    #[test]
    fn those_whose_files_are_refused_are_not_waited_for() {
        let (mut t, now) = asking();
        t.sharing("eve", true, 0, now);
        t.offered("eve", "e", "e", 1, now);
        assert_eq!(t.ask_at(), Some(now + GATHER));
        assert!(t.ask().unwrap().contains("“e”, with more to come\n"));
        t.answer("n", now + 9 * SECOND).unwrap();
        assert_eq!(t.done_at(), Some(now + 10 * SECOND));
        // Alice is undecided, and has something to offer: her question will come.
        t.sharing("alice", true, 0, now);
        assert_eq!(t.done_at(), None);
        t.offered("alice", "a", "a", 1, now + 9 * SECOND);
        t.sharing("alice", false, 0, now);
        assert_eq!(t.ask_at(), Some(now + 9 * SECOND), "that was all");
        assert!(!t.ask().unwrap().contains("more to come"));
        t.answer("y", now + 9 * SECOND).unwrap();
        t.over("a", true);
        t.left("eve", now + 9 * SECOND);
        assert!(t.result().is_ok(), "Eve's were not wanted");
        // Without anyone to answer, those not accepted yet are refused.
        t.met("bob", "Bob".into(), String::new());
        t.sharing("bob", true, 0, now);
        t.closed(now);
        assert!(t.done_at().is_some() && t.result().is_ok());
    }

    #[test]
    fn a_folder_is_one_question_and_only_a_yes_downloads() {
        let (mut t, now) = asking();
        for i in 0..7 {
            let at = now + GATHER / 2 * i;
            assert!(!t.offered("alice", &format!("a{i}"), &format!("{i}.txt"), 1024, at));
        }
        assert_eq!(t.ask_at(), Some(now + GATHER * 3 + GATHER));
        assert!(t.done_at().is_none(), "a question comes");
        assert_eq!(t.answer("y", now), None, "typed before the question");
        let q = t.ask().unwrap();
        for part in [
            "“Alice” offers 7 files (7.0 KB)",
            "“4.txt”, and 2 more",
            "🎺 🌵",
            "save them? [y/N]",
        ] {
            assert!(q.contains(part), "{part} not in {q}");
        }
        assert!(t.ask_at().is_none() && t.done_at().is_none(), "the question waits");
        assert!(!t.offered("alice", "late", "late", 1, now), "not before the answer");
        let a = t.answer(" Yes ", now + 60 * SECOND).unwrap();
        assert!(a.yes && a.files.len() == 8 && a.files[7] == "late");
        assert!(t.done_at().is_none(), "on their way");
        // The same answer for what comes later, and no other question.
        assert!(t.offered("alice", "later", "later", 1, now));
        assert!(t.ask_at().is_none());
        for id in a.files.iter().map(String::as_str).chain(["later"]) {
            t.over(id, true);
        }
        assert!(t.result().is_ok() && t.done_at().is_some());
    }

    #[test]
    fn anything_but_a_yes_is_a_no_and_is_no_failure() {
        for line in ["", "n", "no", "maybe", "yy", "/ok"] {
            let (mut t, now) = asking();
            t.offered("eve", "e", "e", 1, now);
            t.ask().unwrap();
            assert!(!t.answer(line, now + 9 * SECOND).unwrap().yes, "{line:?}");
            assert_eq!(t.done_at(), Some(now + 9 * SECOND + LINGER), "since the answer");
            assert!(
                !t.offered("eve", "e2", "e2", 1, now),
                "the same answer for what comes later"
            );
            assert!(t.ask_at().is_none());
            assert!(t.result().unwrap_err().is::<NothingTaken>());
            // What someone else sent is all that was wanted.
            t.offered("alice", "a", "a", 1, now);
            t.ask().unwrap();
            t.answer("y", now).unwrap();
            t.over("a", true);
            assert!(t.result().is_ok());
        }
    }

    #[test]
    fn each_person_is_asked_about_in_turn() {
        let (mut t, now) = asking();
        t.offered("alice", "a", "a", 1, now);
        t.offered("eve", "e", "e", u64::MAX, now);
        t.offered("eve", "e2", "e2", 1, now);
        assert!(t.ask().unwrap().contains("Alice"));
        assert_eq!(t.answer("y", now).unwrap().files, ["a"]);
        assert_eq!(t.answer("y", now), None, "Eve was not asked about yet");
        assert!(t.ask_at().is_some() && t.ask().unwrap().contains("Eve"));
        assert_eq!(t.answer("n", now).unwrap().files, ["e", "e2"]);
        assert_eq!(t.pending.len(), 1);
    }

    /// Offers that never stop do not put the question off for ever.
    #[test]
    fn a_question_comes_in_the_end() {
        let (mut t, now) = asking();
        for i in 0..100 {
            t.offered("eve", &format!("e{i}"), "e", 1, now + GATHER / 2 * i);
        }
        assert_eq!(t.ask_at(), Some(now + GATHER_MAX));
    }

    #[test]
    fn an_answer_never_goes_to_someone_who_came_after_the_question() {
        let (mut t, now) = asking();
        t.offered("alice", "a", "a", 1, now);
        t.offered("eve", "e", "e", 1, now);
        t.ask().unwrap();
        assert!(t.left("alice", now + 5 * SECOND), "the question goes with her");
        assert_eq!(t.answer("y", now + 5 * SECOND), None);
        assert_eq!(t.ask_at(), Some(now + 5 * SECOND + SETTLE));
        assert!(t.ask().unwrap().contains("Eve"));
        assert!(t.withdrawn("e", now), "nothing left to ask about");
        assert_eq!(t.answer("y", now), None);
        assert!(t.done_at().is_some() && t.pending.is_empty());
        let e = t.result().unwrap_err();
        assert!(
            !e.is::<NothingTaken>() && e.to_string().contains("left before you answered"),
            "{e}"
        );
    }

    #[test]
    fn nobody_to_answer_is_a_no() {
        let (mut t, now) = asking();
        t.offered("alice", "a", "a", 1, now);
        t.ask().unwrap();
        assert!(t.result().unwrap_err().is::<NothingTaken>(), "stopped at the question");
        t.closed(now);
        assert!(!t.offered("eve", "e", "e", 1, now) && t.pending.is_empty() && t.ask_at().is_none());
        assert!(t.done_at().is_some());
        assert!(t.result().unwrap_err().is::<NothingTaken>());
    }
}
