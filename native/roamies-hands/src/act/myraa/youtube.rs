//! One local YouTube observation and at most one accessibility activation.
//! The caller polls only while the request is live. No raw keys or coordinates.
use super::*;
use windows::Win32::UI::Accessibility::{
    IUIAutomationLegacyIAccessiblePattern, UIA_LegacyIAccessiblePatternId,
};

const CHANGED: &str = "PAGE_CHANGED: the YouTube page changed. No further controls were pressed.";

#[derive(Debug, PartialEq)]
enum Page<'a> {
    Home,
    Results(String),
    Watch(&'a str),
    Other,
}

fn valid_id(s: &str) -> bool {
    s.len() == 11
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn page(address: &str) -> Page<'_> {
    let raw = address.trim();
    let raw = raw.strip_prefix("https://").unwrap_or(raw);
    let (site, path) = raw.split_once('/').unwrap_or((raw, ""));
    if !["youtube.com", "www.youtube.com", "m.youtube.com"]
        .iter()
        .any(|name| site.eq_ignore_ascii_case(name))
    {
        return Page::Other;
    }
    route(path)
}

// Browsers may expose the decoded search text, %20, or "+" for spaces.
// Reject ambiguous or malformed parameters before touching any result.
fn search_text(query: &str) -> Option<String> {
    let mut values = query
        .split('&')
        .filter_map(|p| p.strip_prefix("search_query="));
    let raw = values.next()?;
    if raw.is_empty() || values.next().is_some() {
        return None;
    }
    let mut bytes = raw.bytes();
    let mut decoded = Vec::new();
    while let Some(b) = bytes.next() {
        decoded.push(match b {
            b'+' => b' ',
            b'%' => {
                let high = (bytes.next()? as char).to_digit(16)?;
                let low = (bytes.next()? as char).to_digit(16)?;
                (high * 16 + low) as u8
            }
            other => other,
        });
    }
    String::from_utf8(decoded).ok()
}

fn route(path: &str) -> Page<'_> {
    let path = path.split('#').next().unwrap_or("");
    let (route, query) = path.split_once('?').unwrap_or((path, ""));
    if route.is_empty() {
        return Page::Home;
    }
    if route == "results" {
        return search_text(query).map(Page::Results).unwrap_or(Page::Other);
    }
    if route == "watch" {
        if let Some(id) = query
            .split('&')
            .find_map(|part| part.strip_prefix("v="))
            .filter(|id| valid_id(id))
        {
            return Page::Watch(id);
        }
    }
    Page::Other
}

fn on_listing(actual: &Page<'_>, query: Option<&str>) -> bool {
    match (actual, query) {
        (Page::Home, None) => true,
        (Page::Results(text), Some(expected)) => text == expected,
        _ => false,
    }
}

fn matching_title(title: &str, query: &str) -> bool {
    let title = title.to_lowercase();
    !title.contains("sponsored") && query.split_whitespace().all(|word| title.contains(word))
}

fn legacy(n: &Node) -> Option<IUIAutomationLegacyIAccessiblePattern> {
    unsafe {
        n.el.GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(
            UIA_LegacyIAccessiblePatternId,
        )
        .ok()
    }
}

fn href(n: &Node) -> String {
    if !n.value.is_empty() {
        return n.value.clone();
    }
    unsafe {
        legacy(n)
            .and_then(|p| p.CurrentValue().ok())
            .map(|s| s.to_string())
            .unwrap_or_default()
    }
}

fn visible(n: &Node, view: Rect) -> bool {
    n.enabled
        && !n.password
        && n.r
            .is_some_and(|r| r.w > 1.0 && r.h > 1.0 && view.contains(r.mid_x(), r.mid_y()))
}

// A nested frame, the browser toolbar and the tabs are never page content.
fn in_document(t: &Tree, n: &Node, doc: usize) -> bool {
    let mut p = n.parent;
    while let Some(i) = p {
        if i == doc {
            return true;
        }
        if t.nodes[i].ct == CT_DOCUMENT {
            break;
        }
        p = t.nodes[i].parent;
    }
    false
}

fn activate(w: &Win, bar: &Node, node: &Node) -> Result<(), String> {
    if value(&bar.el) != bar.value
        || unsafe { node.el.CurrentIsOffscreen() }.map_or(true, |v| v.as_bool())
    {
        return Err(CHANGED.into());
    }
    check_front(w)?;
    // Invoke the exact element. Never click its former screen position if a
    // layout shift, an overlay or a tab change invalidates it.
    let ok = if node.invoke {
        invoke(&node.el)
    } else {
        legacy(node).is_some_and(|p| unsafe { p.DoDefaultAction() }.is_ok())
    };
    if !ok {
        return Err("The browser could not activate the YouTube control.".into());
    }
    Ok(())
}

fn player_control(name: &str, action: &str) -> bool {
    name == action
        || name
            .strip_prefix(action)
            .is_some_and(|tail| tail == " (k)" || tail == " (space)")
}
fn skip_control(name: &str) -> bool {
    matches!(
        name,
        "skip"
            | "skip ad"
            | "skip ads"
            | "skip advertisement"
            | "skip advertisements"
            | "विज्ञापन छोड़ें"
            | "स्किप करें"
    )
}
fn ad_marker(label: &str) -> bool {
    label.starts_with("ad will end")
        || label.starts_with("video will play after")
        || label.starts_with("you can skip")
        || label.starts_with("ad 1 of ")
        || label.starts_with("ad 2 of ")
        || label.starts_with("skip ad in ")
        || label.starts_with("skip ads in ")
        || label.starts_with("ad •")
        || matches!(
            label,
            "visit advertiser" | "visit advertiser's site" | "about this ad" | "why this ad?"
        )
}

pub(super) fn step(w: &Win, req: &Value) -> Result<Value, String> {
    inspect(w, req, page)
}

fn inspect(w: &Win, req: &Value, classify: fn(&str) -> Page<'_>) -> Result<Value, String> {
    if !is_browser(&w.exe) {
        return Err(CHANGED.into());
    }
    let video = req["video"].as_str();
    let probe = req["probe"] == true;
    if probe {
        if !video.is_some_and(valid_id) || req["play"] != false || req["skip"] != false {
            return Err(CHANGED.into());
        }
    } else {
        check_front(w)?;
    }
    let t = Tree::of_window(w);
    if !probe {
        check_front(w)?;
    }
    let Some(bar) = t.nodes.iter().find(|n| {
        !n.web
            && n.ct == CT_EDIT
            && !n.password
            && !n.focused
            && visible(n, w.r)
            && classify(&n.value) != Page::Other
    }) else {
        return Ok(json!({"ok":true,"playback":"outside"}));
    };
    let actual = classify(&bar.value);
    let query = req["query"].as_str();
    // An old tab can still be visible while the new watch page opens.
    // Neither a stale page nor an unrelated browser is a playback target.
    if let Some(id) = video {
        if !valid_id(id) || actual != Page::Watch(id) {
            if !probe && on_listing(&actual, query) {
                return Ok(json!({"ok":true,"playback":"waiting"}));
            }
            return Ok(json!({"ok":true,"playback":"outside"}));
        }
    } else if !on_listing(&actual, query) {
        return Ok(json!({"ok":true,"playback":"outside"}));
    }
    let Some((doc, root)) = t
        .nodes
        .iter()
        .enumerate()
        .find(|(_, n)| n.web_root && !n.web && visible(n, w.r))
    else {
        return Ok(json!({"ok":true,"playback":"waiting"}));
    };
    let view = root.r.and_then(|r| r.intersection(&w.r)).ok_or(CHANGED)?;
    if root.value.contains("://") && classify(&root.value) != actual {
        return Ok(json!({"ok":true,"playback":"waiting"}));
    }
    let content = |n: &&Node| n.web && visible(n, view) && in_document(&t, n, doc);
    if video.is_none() && !probe {
        // UIA exposes the feed in reading order. A thumbnail and its title
        // may both be links. Only normal YouTube watch URLs are eligible.
        for link in t
            .nodes
            .iter()
            .filter(|n| n.ct == CT_HYPERLINK)
            .filter(content)
        {
            if query.is_some_and(|q| !matching_title(&link.name, q)) {
                continue;
            }
            let url = href(link);
            let Page::Watch(id) = classify(&url) else {
                continue;
            };
            if unsafe { link.el.CurrentIsOffscreen() }.map_or(true, |b| b.as_bool()) {
                continue;
            }
            activate(w, bar, link)?;
            return Ok(json!({"ok":true,"playback":"opened","video":id}));
        }
        return Ok(json!({"ok":true,"playback":"waiting"}));
    }
    let mut play = None;
    let mut playing = false;
    let mut skip = None;
    let mut ad = false;
    let mut player = false;
    for node in t
        .nodes
        .iter()
        .filter(|n| [CT_BUTTON, CT_TEXT, CT_SLIDER, CT_HYPERLINK].contains(&n.ct))
        .filter(content)
    {
        let name = node.name.trim().to_lowercase();
        ad |= ad_marker(&name);
        if node.ct == CT_SLIDER && (name.contains("seek") || name.contains("progress")) {
            player = true;
        }
        if node.ct != CT_BUTTON {
            continue;
        }
        player |= name.contains(" (k)")
            || name.contains(" (m)")
            || name.contains(" (f)")
            || matches!(
                name.as_str(),
                "mute" | "unmute" | "full screen" | "fullscreen"
            );
        if player_control(&name, "pause") {
            playing = true;
        }
        if player_control(&name, "play") {
            play = Some(node);
        }
        if skip_control(&name) {
            if skip.is_some() {
                return Err(AMBIGUOUS.into());
            }
            skip = Some(node);
        }
    }
    if let Some(button) = skip {
        if player || ad || button.name.trim().to_lowercase().contains(" ad") {
            ad = true;
            if !probe && req["skip"] == true {
                activate(w, bar, button)?;
                return Ok(json!({"ok":true,"playback":"skipped"}));
            }
        }
    }
    if !probe && !playing && player && req["play"] == true {
        if let Some(button) = play {
            activate(w, bar, button)?;
            return Ok(json!({"ok":true,"playback":"resumed"}));
        }
    }
    let state = if ad {
        "ad"
    } else if playing && player {
        "playing"
    } else if probe && player && play.is_some() {
        "paused"
    } else {
        "waiting"
    };
    Ok(json!({"ok":true,"playback":state}))
}

// An opt-in test using a separate browser profile and the loopback page in
// scripts/test-youtube-windows.py. Production always uses the YouTube hosts.
#[cfg(test)]
#[test]
#[ignore = "requires the isolated browser fixture"]
fn test_browser_player() {
    use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};
    use windows::Win32::UI::HiDpi::{
        SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
    fn fixture(address: &str) -> Page<'_> {
        let url = address.strip_prefix("http://").unwrap_or(address);
        let port: u16 = std::env::var("MYRAA_FIXTURE_PORT")
            .unwrap()
            .parse()
            .unwrap();
        let (site, path) = url.split_once('/').unwrap_or((url, ""));
        if site != format!("127.0.0.1:{port}") {
            return Page::Other;
        }
        route(path)
    }
    let pid: u32 = std::env::var("MYRAA_FIXTURE_PID").unwrap().parse().unwrap();
    let hwnd = std::env::var("MYRAA_FIXTURE_WINDOW").unwrap();
    let w = resolve(&format!("window:{hwnd}")).unwrap();
    assert_eq!(pid, w.pid);
    assert!(w.title.contains("MYRAA player test"));
    let start = Instant::now();
    let mut states = vec![];
    if std::env::var("MYRAA_FIXTURE_PROBE").as_deref() == Ok("1") {
        let mut probe = json!({"probe":true,"video":"AbC_1234-xy","play":false,"skip":false});
        while start.elapsed() < Duration::from_secs(9) {
            let result = inspect(&w, &probe, fixture).unwrap();
            let state = result["playback"].as_str().unwrap();
            if !states.iter().any(|s| s == state) {
                println!("{}ms {state}", start.elapsed().as_millis());
                states.push(state.to_owned());
            }
            if states.iter().any(|s| s == "playing") && states.iter().any(|s| s == "paused") {
                probe["video"] = json!("11111111111");
                assert_eq!(inspect(&w, &probe, fixture).unwrap()["playback"], "outside");
                probe["play"] = json!(true);
                assert!(inspect(&w, &probe, fixture).is_err());
                return;
            }
            ms(120);
        }
        panic!("Could not observe both player states: {states:?}");
    }
    let mut req = json!({"play":true,"skip":true});
    while start.elapsed() < Duration::from_secs(8) {
        let result = inspect(&w, &req, fixture).unwrap();
        let state = result["playback"].as_str().unwrap();
        println!("{}ms {state}", start.elapsed().as_millis());
        if state == "opened" {
            assert_eq!(result["video"], "AbC_1234-xy");
            req["video"] = result["video"].clone();
        }
        if state != "waiting" && state != "ad" {
            states.push(state.to_owned());
        }
        if state == "playing" {
            break;
        }
        ms(130);
    }
    assert_eq!(states, ["opened", "resumed", "skipped", "playing"]);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn home_and_watch_links_require_the_real_host_and_video_id() {
        assert_eq!(page("youtube.com"), Page::Home);
        assert_eq!(page("https://www.youtube.com/?app=desktop"), Page::Home);
        assert_eq!(
            page("https://www.youtube.com/watch?list=test&v=A-1_3456789&t=2"),
            Page::Watch("A-1_3456789")
        );
        for url in [
            "https://www.youtube.com.evil.test/watch?v=A-1_3456789",
            "youtube.com@site.test/",
            "youtube.com/shorts/A-1_3456789",
            "youtube.com/watch?v=abc",
            "youtube.com/redirect?q=watch",
            "youtube.com/results?search_query=",
            "youtube.com/results?search_query=%xx",
            "youtube.com/results?search_query=x&search_query=y",
            "youtube.com.invalid/results?search_query=motu",
        ] {
            assert_eq!(page(url), Page::Other);
        }
    }

    #[test]
    fn named_playback_is_bound_to_the_requested_search_and_video_title() {
        let expected = Some("motu patlu");
        for address in [
            "https://www.youtube.com/results?search_query=motu%20patlu",
            "youtube.com/results?search_query=motu+patlu&sp=video",
            "youtube.com/results?search_query=motu patlu",
        ] {
            assert!(on_listing(&page(address), expected));
            assert!(!on_listing(&page(address), None));
        }
        assert!(!on_listing(&Page::Home, expected));
        assert!(!on_listing(
            &page("youtube.com/results?search_query=motu"),
            expected
        ));
        assert_eq!(
            search_text("search_query=%E0%A4%AE+A%26B").as_deref(),
            Some("म A&B")
        );
        assert!(matching_title(
            "New Episode | Motu Patlu | HD",
            "motu patlu"
        ));
        assert!(!matching_title("Motu | Other cartoon", "motu patlu"));
        assert!(!matching_title("Sponsored Motu Patlu", "motu patlu"));
    }

    #[test]
    fn player_matches_controls_not_ad_links_or_countdowns() {
        for name in ["skip", "skip ad", "skip ads"] {
            assert!(skip_control(name));
        }
        for name in [
            "skip navigation",
            "skip ad in 5",
            "skip to next video",
            "visit advertiser",
        ] {
            assert!(!skip_control(name));
        }
        assert!(ad_marker("skip ad in 5"));
        assert!(player_control("pause (k)", "pause"));
        assert!(!player_control("play on tv", "play"));
    }
}
