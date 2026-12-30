//! When a routine runs next. Times are the user's own clock (`tz`), so "every day at 9" stays 9
//! when the clocks change; a time the clocks skip that day comes right after the gap.

use jiff::civil::{Date, DateTime, Time, Weekday};
use jiff::tz::TimeZone;
use jiff::{Timestamp, ToSpan};
use serde::{Deserialize, Serialize};

/// The shortest time between two runs.
pub const MIN_GAP_MIN: u64 = 5;
const MIN: u64 = 60_000;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Trigger {
    Every { minutes: u64 },
    /// `days`: 1 Monday … 7 Sunday; none is every day.
    Daily { at: String, #[serde(default)] days: Vec<u8> },
    Cron { expr: String },
    Once { at: u64 },
    Webhook,
    /// Looks at a page, or at what a command prints, and runs when it changed.
    Watch { #[serde(default, skip_serializing_if = "Option::is_none")] url: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")] command: Option<String>, minutes: u64 },
}

pub fn zone(tz: &str) -> TimeZone {
    TimeZone::get(tz).unwrap_or(TimeZone::UTC)
}

pub fn known_zone(tz: &str) -> bool {
    TimeZone::get(tz).is_ok()
}

fn clock(at: &str) -> Option<Time> {
    let (h, m) = at.trim().split_once(':')?;
    Time::new(h.parse().ok()?, m.parse().ok()?, 0, 0).ok()
}

fn weekday(d: Weekday) -> u8 {
    d.to_monday_one_offset() as u8
}

/// The parts of a cron line: minutes, hours, days, months, weekdays (0 Sunday … 6).
struct Cron { min: Vec<bool>, hour: Vec<bool>, day: Vec<bool>, month: Vec<bool>, week: Vec<bool>, any_day: bool, any_week: bool }

fn field(text: &str, from: usize, to: usize, names: &[&str]) -> Result<Vec<bool>, String> {
    let bad = || format!("Can't read \"{text}\" in the cron line.");
    let one = |s: &str| -> Result<usize, String> {
        let low = s.to_lowercase();
        if let Some(i) = names.iter().position(|n| *n == low) { return Ok(i + usize::from(from == 1)); }
        s.parse::<usize>().map_err(|_| bad())
    };
    let mut set = vec![false; to + 1];
    for part in text.split(',') {
        let (range, step) = match part.split_once('/') { Some((r, s)) => (r, s.parse::<usize>().ok().filter(|n| *n > 0).ok_or_else(bad)?), None => (part, 1) };
        let (a, b) = if range == "*" { (from, to) } else if let Some((a, b)) = range.split_once('-') { (one(a)?, one(b)?) }
            else { let a = one(range)?; (a, if part.contains('/') { to } else { a }) };
        // 7 is Sunday too.
        let sunday = to == 6 && b == 7;
        let b = if sunday { 6 } else { b };
        if a == 7 && to == 6 { set[0] = true; continue; }
        if a < from || b > to || a > b { return Err(bad()); }
        for i in (a..=b).step_by(step) { set[i] = true; }
        if sunday { set[0] = true; }
    }
    Ok(set)
}

fn cron(expr: &str) -> Result<Cron, String> {
    let p: Vec<&str> = expr.split_whitespace().collect();
    if p.len() != 5 { return Err("A cron line has five parts: minute, hour, day, month, weekday.".into()); }
    let months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    let days = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
    Ok(Cron { min: field(p[0], 0, 59, &[])?, hour: field(p[1], 0, 23, &[])?, day: field(p[2], 1, 31, &[])?,
        month: field(p[3], 1, 12, &months)?, week: field(p[4], 0, 6, &days)?, any_day: p[2] == "*", any_week: p[4] == "*" })
}

impl Cron {
    fn on(&self, d: Date) -> bool {
        let (day, week) = (self.day[d.day() as usize], self.week[d.weekday().to_sunday_zero_offset() as usize]);
        // As cron does: with both a day and a weekday given, either will do.
        self.month[d.month() as usize] && match (self.any_day, self.any_week) { (true, true) => true, (true, false) => week, (false, true) => day, _ => day || week }
    }
}

fn millis(dt: DateTime, tz: &TimeZone) -> Option<u64> {
    let at = tz.to_ambiguous_zoned(dt).compatible().ok()?;
    u64::try_from(at.timestamp().as_millisecond()).ok()
}

/// The first of `times` (of one day) on a day `on` allows, after `after`.
fn search(after: u64, tz: &TimeZone, on: impl Fn(Date) -> bool, times: &[Time]) -> Option<u64> {
    let start = Timestamp::from_millisecond(after as i64).ok()?.to_zoned(tz.clone()).date();
    let mut day = start;
    // Four years and a day: a 29 February comes within that.
    for _ in 0..1500 {
        if on(day) {
            for t in times {
                if let Some(at) = millis(day.to_datetime(*t), tz).filter(|at| *at > after) { return Some(at); }
            }
        }
        day = day.checked_add(1.day()).ok()?;
    }
    None
}

/// When it runs next after `after`; `anchor`: when it was made or last ran, which "every" counts from.
pub fn next(trigger: &Trigger, tz: &str, after: u64, anchor: u64) -> Option<u64> {
    let zone = zone(tz);
    match trigger {
        Trigger::Every { minutes } | Trigger::Watch { minutes, .. } => {
            let step = (*minutes).max(1) * MIN;
            Some(anchor + ((after.saturating_sub(anchor)) / step + 1) * step)
        }
        Trigger::Daily { at, days } => search(after, &zone, |d| days.is_empty() || days.contains(&weekday(d.weekday())), &[clock(at)?]),
        Trigger::Cron { expr } => {
            let c = cron(expr).ok()?;
            let times: Vec<Time> = (0..24).filter(|h| c.hour[*h as usize])
                .flat_map(|h| (0..60).filter(|m| c.min[*m as usize]).map(move |m| (h, m)).collect::<Vec<_>>())
                .filter_map(|(h, m)| Time::new(h, m, 0, 0).ok()).collect();
            search(after, &zone, |d| c.on(d), &times)
        }
        Trigger::Once { at } => Some(*at).filter(|at| *at > after),
        Trigger::Webhook => None,
    }
}

/// Why this trigger can't be used, in words for the user.
pub fn check(trigger: &Trigger, tz: &str, now: u64) -> Result<(), String> {
    if !known_zone(tz) { return Err(format!("There is no time zone \"{tz}\".")); }
    let short = format!("The shortest time between two runs is {MIN_GAP_MIN} minutes.");
    match trigger {
        Trigger::Every { minutes } if *minutes < MIN_GAP_MIN => Err(short),
        Trigger::Every { minutes } | Trigger::Watch { minutes, .. } if *minutes > 366 * 24 * 60 => Err("That is more than a year.".into()),
        Trigger::Watch { minutes, .. } if *minutes < MIN_GAP_MIN => Err(short),
        Trigger::Watch { url, command, .. } => match (url.as_deref().map(str::trim), command.as_deref().map(str::trim)) {
            (Some(u), None) if u.starts_with("https://") || u.starts_with("http://") => Ok(()),
            (None, Some(c)) if !c.is_empty() => Ok(()),
            _ => Err("Give a page's address or a command to watch.".into()),
        },
        Trigger::Daily { at, days } => {
            clock(at).ok_or_else(|| format!("Can't read the time \"{at}\": use 09:00."))?;
            if days.iter().any(|d| !(1..=7).contains(d)) { return Err("Days go from 1 (Monday) to 7 (Sunday).".into()); }
            Ok(())
        }
        Trigger::Cron { expr } => {
            cron(expr)?;
            let mut at = next(trigger, tz, now, now).ok_or("This cron line never comes.")?;
            for _ in 0..60 {
                let Some(then) = next(trigger, tz, at, at) else { break };
                if then - at < MIN_GAP_MIN * MIN { return Err(short); }
                at = then;
            }
            Ok(())
        }
        Trigger::Once { at } if *at <= now => Err("That time has passed.".into()),
        _ => Ok(()),
    }
}

/// "2026-12-31 09:00", "09:00" (the next one) or "20m" / "2h" / "1d" from now.
pub fn moment(text: &str, tz: &str, now: u64) -> Option<u64> {
    let t = text.trim();
    if let Some(m) = minutes(t.strip_prefix("in ").unwrap_or(t)) { return Some(now + m * MIN); }
    let zone = zone(tz);
    if let Some(at) = clock(t) { return search(now, &zone, |_| true, &[at]); }
    let t = t.replace('T', " ");
    let (date, time) = t.split_once(' ').unwrap_or((&t, "09:00"));
    let date: Date = date.parse().ok()?;
    let time = clock(time.trim().get(..5).unwrap_or(time.trim()))?;
    millis(date.to_datetime(time), &zone)
}

/// "30m", "2h", "1d", "45" (minutes).
pub fn minutes(text: &str) -> Option<u64> {
    let t = text.trim();
    let digits: String = t.chars().take_while(char::is_ascii_digit).collect();
    let n: u64 = digits.parse().ok()?;
    match t[digits.len()..].trim() {
        "" | "m" | "min" | "mins" | "minute" | "minutes" => Some(n),
        "h" | "hour" | "hours" => Some(n * 60),
        "d" | "day" | "days" => Some(n * 1440),
        "w" | "week" | "weeks" => Some(n * 10_080),
        _ => None,
    }
}

/// "mon-fri", "weekdays", "sat,sun", "1,3,5".
pub fn weekdays(text: &str) -> Option<Vec<u8>> {
    let names = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
    let one = |s: &str| -> Option<u8> {
        let s = s.trim().to_lowercase();
        names.iter().position(|n| s.starts_with(n)).map(|i| i as u8 + 1).or_else(|| s.parse().ok().filter(|n| (1..=7).contains(n)))
    };
    match text.trim().to_lowercase().as_str() {
        "" | "all" | "every" | "daily" => return Some(Vec::new()),
        "weekdays" => return Some(vec![1, 2, 3, 4, 5]),
        "weekends" => return Some(vec![6, 7]),
        _ => {}
    }
    let mut out = Vec::new();
    for part in text.split(',') {
        match part.split_once('-') {
            Some((a, b)) => { let (a, b) = (one(a)?, one(b)?); if a > b { return None; } out.extend(a..=b); }
            None => out.push(one(part)?),
        }
    }
    out.sort_unstable();
    out.dedup();
    Some(out)
}

/// A moment in words for the agent: "Wed 2026-12-30 09:00".
pub fn words(at: u64, tz: &str) -> String {
    Timestamp::from_millisecond(at as i64).map(|t| t.to_zoned(zone(tz)).strftime("%a %Y-%m-%d %H:%M").to_string()).unwrap_or_default()
}

/// The user's calendar day, for the usage.
pub fn day(at: u64, tz: &str) -> String {
    Timestamp::from_millisecond(at as i64).map(|t| t.to_zoned(zone(tz)).date().to_string()).unwrap_or_default()
}

/// The trigger in words for the agent.
pub fn say(trigger: &Trigger, tz: &str) -> String {
    let span = |m: u64| if m % 1440 == 0 { format!("{} d", m / 1440) } else if m % 60 == 0 { format!("{} h", m / 60) } else { format!("{m} min") };
    match trigger {
        Trigger::Every { minutes } => format!("every {}", span(*minutes)),
        Trigger::Daily { at, days } if days.is_empty() => format!("every day at {at} ({tz})"),
        Trigger::Daily { at, days } => format!("{} at {at} ({tz})", days.iter().map(|d| ["", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][*d as usize % 8]).collect::<Vec<_>>().join(", ")),
        Trigger::Cron { expr } => format!("cron {expr} ({tz})"),
        Trigger::Once { at } => format!("once, {} ({tz})", words(*at, tz)),
        Trigger::Webhook => "when its webhook is called".into(),
        Trigger::Watch { url, command, minutes } => format!("when {} changes, looked at every {}", url.as_deref().or(command.as_deref()).unwrap_or("it"), span(*minutes)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(text: &str, tz: &str) -> u64 { moment(text, tz, 0).unwrap() }
    const SOFIA: &str = "Europe/Sofia";

    #[test]
    fn a_daily_routine_keeps_its_hour_when_the_clocks_change() {
        let t = Trigger::Daily { at: "09:00".into(), days: vec![] };
        // Sofia moves an hour ahead on 2027-03-28.
        let before = at("2027-03-27 09:00", SOFIA);
        let next_day = next(&t, SOFIA, before, before).unwrap();
        assert_eq!(next_day, at("2027-03-28 09:00", SOFIA));
        assert_eq!(next_day - before, 23 * 60 * MIN);
        // A time the clocks skip runs that day all the same.
        let gap = Trigger::Daily { at: "03:30".into(), days: vec![] };
        let run = next(&gap, SOFIA, at("2027-03-27 12:00", SOFIA), 0).unwrap();
        assert_eq!(words(run, SOFIA), "Sun 2027-03-28 04:30");
    }

    #[test]
    fn weekdays_only() {
        let t = Trigger::Daily { at: "08:15".into(), days: vec![1, 2, 3, 4, 5] };
        // 2027-01-01 is a Friday.
        assert_eq!(next(&t, SOFIA, at("2027-01-01 08:15", SOFIA), 0), Some(at("2027-01-04 08:15", SOFIA)));
    }

    #[test]
    fn cron_lines() {
        let cron = |e: &str| Trigger::Cron { expr: e.into() };
        let from = at("2027-01-01 10:07", SOFIA);
        assert_eq!(next(&cron("*/15 9-18 * * 1-5"), SOFIA, from, 0), Some(at("2027-01-01 10:15", SOFIA)));
        assert_eq!(next(&cron("0 9 1 * *"), SOFIA, from, 0), Some(at("2027-02-01 09:00", SOFIA)));
        assert_eq!(next(&cron("0 9 * * sun"), SOFIA, from, 0), Some(at("2027-01-03 09:00", SOFIA)));
        assert_eq!(next(&cron("0 9 * * 7"), SOFIA, from, 0), Some(at("2027-01-03 09:00", SOFIA)));
        assert_eq!(next(&cron("0 0 29 2 *"), SOFIA, from, 0), Some(at("2028-02-29 00:00", SOFIA)));
        assert!(check(&cron("* * * * *"), SOFIA, from).is_err());
        assert!(check(&cron("0,2 9 * * *"), SOFIA, from).is_err());
        assert!(check(&cron("0 9 * *"), SOFIA, from).is_err());
        assert!(check(&cron("0 25 * * *"), SOFIA, from).is_err());
        assert!(check(&cron("0 9 31 2 *"), SOFIA, from).is_err());
        assert!(check(&cron("*/5 * * * *"), SOFIA, from).is_ok());
    }

    #[test]
    fn every_counts_from_its_anchor() {
        let t = Trigger::Every { minutes: 30 };
        assert_eq!(next(&t, "UTC", 100 * MIN, 5 * MIN), Some(125 * MIN));
        assert_eq!(next(&t, "UTC", 125 * MIN, 5 * MIN), Some(155 * MIN));
        assert!(check(&Trigger::Every { minutes: 1 }, "UTC", 0).is_err());
    }

    #[test]
    fn what_people_write() {
        assert_eq!((minutes("30m"), minutes("2h"), minutes("1 day"), minutes("x")), (Some(30), Some(120), Some(1440), None));
        assert_eq!(weekdays("mon-fri"), Some(vec![1, 2, 3, 4, 5]));
        assert_eq!(weekdays("Sat,Sun"), Some(vec![6, 7]));
        assert_eq!(weekdays("weekdays").map(|d| d.len()), Some(5));
        let now = at("2027-01-01 10:00", SOFIA);
        assert_eq!(moment("09:00", SOFIA, now), Some(at("2027-01-02 09:00", SOFIA)));
        assert_eq!(moment("in 20m", SOFIA, now), Some(now + 20 * MIN));
        assert_eq!(moment("2027-01-05T14:30", SOFIA, now), Some(at("2027-01-05 14:30", SOFIA)));
        assert_eq!(moment("soon", SOFIA, now), None);
    }

    #[test]
    fn triggers_as_the_panel_writes_them() {
        let t: Trigger = serde_json::from_str(r#"{"kind":"daily","at":"09:00","days":[1]}"#).unwrap();
        assert_eq!(t, Trigger::Daily { at: "09:00".into(), days: vec![1] });
        assert_eq!(serde_json::from_str::<Trigger>(r#"{"kind":"webhook"}"#).unwrap(), Trigger::Webhook);
        assert!(serde_json::from_str::<Trigger>(r#"{"kind":"watch","url":"https://a.b","minutes":10}"#).is_ok());
    }
}
