//! MYRAA's one-operation interface to Roamies Hands. No planner-supplied plans,
//! shell commands, arbitrary coordinates, keystrokes, or cached control numbers.
use super::*;
use crate::{fail, ocr};
use std::io::Read;
use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, WindowFromPoint, GA_ROOT};

mod desktop;
mod youtube;

const STALE: &str = "PAGE_CHANGED: the target window changed. Inspect the screen again.";
const MISSING: &str =
    "ELEMENT_NOT_FOUND: no matching control. Check window.read for its current label.";
const AMBIGUOUS: &str =
    "AMBIGUOUS_TARGET: multiple controls match. Specify nearby text or use an observed element ID.";

pub(super) fn check_front(w: &Win) -> Result<(), String> {
    if front_hwnd() != hwnd(w.id) || front_pid() != Some(w.pid) {
        return Err(STALE.into());
    }
    Ok(())
}

pub(super) fn check_point(w: &Win, x: f64, y: f64) -> Result<(), String> {
    check_front(w)?;
    let (px, py) = pt_to_px(x, y);
    let top = unsafe { GetAncestor(WindowFromPoint(POINT { x: px, y: py }), GA_ROOT) };
    if !w.r.contains(x, y) || top != hwnd(w.id) {
        return Err(STALE.into());
    }
    Ok(())
}

pub fn run() -> ! {
    let req: Value = serde_json::from_reader(std::io::stdin().lock().take(65536))
        .unwrap_or_else(|_| fail("Invalid request."));
    let id = req["window"]
        .as_i64()
        .filter(|id| *id > 0)
        .unwrap_or_else(|| fail(STALE));
    let target = format!("window:{id}");
    let w = resolve(&target).unwrap_or_else(|| fail(STALE));
    if req["pid"].as_u64() != Some(pid_of(hwnd(id)) as u64) {
        fail(STALE);
    }
    let op = s_str(&req, "op").unwrap_or("");
    let text = s_str(&req, "text").unwrap_or("");
    if w.exe.is_empty()
        || w.exe.eq_ignore_ascii_case("electron") && w.title.to_lowercase().starts_with("myraa")
    {
        fail("PERMISSION_DENIED: cannot target this window.");
    }
    let near = s_str(&req, "near").filter(|s| !s.trim().is_empty());
    if op == "snapshot" {
        if hands_off(&w.exe).is_some() || elevated_above_me(w.pid) {
            fail("PERMISSION_DENIED: protected window.");
        }
        out(desktop::snapshot(&w, text));
    }
    if op == "read" {
        let tree = Tree::of_window(&w);
        let q = fold(text);
        let matches = |s: &str| q.is_empty() || fold(s).contains(&q);
        let controls: Vec<Value> = tree
            .walk(w.r, 260)
            .into_iter()
            .filter(|(e, info)| !e.password && (matches(&label_of(info)) || matches(&e.value)))
            .map(|(_, info)| {
                json!({"role": info["role"], "label": info["label"], "value": info["value"],
                "offscreen": info["offscreen"] == true, "focused": info["focused"] == true})
            })
            .collect();
        let (mut on, mut off) = tree.scan_text(w.r);
        on.retain(|line| matches(&line.2));
        off.retain(|line| matches(&line.1));
        out(
            json!({"ok": true, "controls": controls, "texts": page_text(on, 4500), "elsewhere": offscreen_text(off, 3000)}),
        );
    }
    if op == "find" && !text.trim().is_empty() {
        if req["ocr"] != true {
            let hits: Vec<Value> = Tree::of_window(&w)
                .find_text(w.r, text, false, 12)
                .into_iter()
                .map(|m| m.1)
                .collect();
            if hits.iter().any(|m| m["match"] != "partial") {
                out(json!({"ok": true, "source": "accessibility", "matches": hits}));
            }
        }
        progress(json!({"ev":"ocr"}));
        let hits = ocr::ocr_find(Some(&w), text, true).unwrap_or_else(|e| fail(&e));
        out(
            json!({"ok": true, "source": "ocr", "matches": hits.into_iter().take(12).collect::<Vec<_>>()}),
        );
    }
    if let Some(name) = hands_off(&w.exe) {
        fail(&format!(
            "PERMISSION_DENIED: Roamies Hands cannot control {name}."
        ));
    }
    if elevated_above_me(w.pid) {
        fail("PERMISSION_DENIED: the target is running with elevated privileges.");
    }
    if op == "focus_window" {
        if check_front(&w).is_err() {
            force_front(hwnd(w.id));
            for _ in 0..12 {
                if check_front(&w).is_ok() { break; }
                ms(50);
            }
        }
        check_front(&w).unwrap_or_else(|e| fail(&e));
        out(json!({"ok":true}));
    }
    if op == "youtube" {
        // The player may be checked read-only behind another window. The
        // YouTube operation enforces foreground before every activation.
        out(youtube::step(&w, &req).unwrap_or_else(|e| fail(&e)));
    }
    check_front(&w).unwrap_or_else(|e| fail(&e));
    // MYRAA's input arbiter already waited for idle. Remember the cursor only
    // for actions that actually use it. No background focus changes.
    {
        let mut b = B.lock().unwrap();
        b.bg = true;
        b.win = Some(w.clone());
    }
    let mut c = Ctx {
        controls: walk(&w),
        w,
        target,
        pinned: true,
        done: vec![],
        i: 0,
        clicked_spot: false,
        switched: false,
    };
    let confirmed = req["confirmed"] == true;
    let field = s_str(&req, "field").unwrap_or("");
    let result = match op {
        "control" => desktop::act_control(&mut c, &req),
        "fill" => c.fill_checked(field, text, near),
        "choose" if !field.trim().is_empty() && !text.trim().is_empty() => {
            c.choose_checked(field, text, confirmed)
        }
        "click_text" | "hover" if !text.trim().is_empty() => c.by_text(op, text, near, confirmed),
        "scroll" => c.step(
            &json!({"direction":req["direction"], "text":req["text"],
            "amount":req["amount"], "to_end":req["to_end"]}),
            "scroll",
            &mut None,
            &[],
        ),
        _ => Err("Unknown or incomplete operation.".into()),
    };
    if let Err(e) = result {
        fail(&e);
    }
    let pointer = B.lock().unwrap().used_real;
    let verified = op == "fill" || (op == "control" && req["action"] == "set_value");
    out(json!({"ok":true, "pointer":pointer, "done":c.done, "verified":verified}))
}

// Roamies uses the nearest following control when a label repeats. Never
// silently choose the first of several equally plausible targets.
fn pick(candidates: Vec<Node>, anchor: Option<Rect>) -> Result<Node, String> {
    if candidates.is_empty() {
        return Err(MISSING.into());
    }
    let index = if let Some(a) = anchor {
        let rects: Vec<_> = candidates.iter().map(|n| n.r.unwrap_or_default()).collect();
        nearest_after(&a, &rects).ok_or(MISSING)?
    } else if candidates.len() == 1 {
        0
    } else {
        return Err(AMBIGUOUS.into());
    };
    Ok(candidates[index].clone())
}

impl Ctx {
    fn nearby(&self, near: Option<&str>) -> Result<Option<Rect>, String> {
        let Some(name) = near else { return Ok(None) };
        let hits = self.tree().find_text(self.w.r, name, true, 8);
        let first = hits.first().ok_or(MISSING)?;
        if first.1["match"] == "partial" {
            return Err(MISSING.into());
        }
        if hits
            .iter()
            .skip(1)
            .any(|m| m.1["match"] == first.1["match"] && m.0.r != first.0.r)
        {
            return Err(AMBIGUOUS.into());
        }
        first.0.r.map(Some).ok_or_else(|| MISSING.into())
    }

    fn field_checked(
        &self,
        field: &str,
        near: Option<&str>,
        dropdown: bool,
    ) -> Result<Node, String> {
        let q = fold(field);
        let mut found = Vec::new();
        for (e, info) in &self.controls {
            if dropdown && !(e.ct == CT_COMBOBOX || e.expand) || !dropdown && !e.is_field() {
                continue;
            }
            // An unnamed editor never means a combo box or its search field.
            if field.is_empty() && (e.ct == CT_COMBOBOX || e.password || info["offscreen"] == true)
            {
                continue;
            }
            let label = label_of(info);
            if q.is_empty() || [&label, &e.name, &e.help].iter().any(|s| fold(s) == q) {
                found.push(e.clone());
            }
        }
        if !field.is_empty() && q.is_empty() {
            return Err(MISSING.into());
        }
        if found.is_empty() && !q.is_empty() && near.is_none() {
            // Also handles a label placed just above or to the left of a field.
            self.nearby(Some(field))?;
            let cts: &[i32] = if dropdown { &DROP_CTS } else { &FIELD_CTS };
            if let Some((e, _)) = self.field_for(field, cts) {
                if !dropdown || e.ct == CT_COMBOBOX || e.expand {
                    found.push(e);
                }
            }
        }
        let e = pick(found, self.nearby(near)?)?;
        if e.password || !e.enabled || !dropdown && e.val_ro && e.val_avail {
            return Err("PERMISSION_DENIED: protected or read-only field.".into());
        }
        Ok(e)
    }

    fn fill_checked(&mut self, field: &str, text: &str, near: Option<&str>) -> Result<(), String> {
        if text.is_empty() || text.chars().any(char::is_control) {
            return Err("Fill requires a single line without control keys.".into());
        }
        let e = self.field_checked(field, near, false)?;
        self.write_checked(e, text, field.is_empty())
    }

    fn write_checked(&mut self, e: Node, text: &str, empty_only: bool) -> Result<(), String> {
        check_front(&self.w)?;
        if empty_only && !value(&e.el).trim_end_matches(['\r', '\n']).is_empty() {
            return Err("The editor already contains text. Nothing was replaced.".into());
        }
        self.emit_step("fill", Some(&e), None, &e.label(), None);
        scroll_into_view(&e.el);
        focus(&e.el);
        ms(80);
        check_front(&self.w)?;
        if empty_only && !value(&e.el).trim_end_matches(['\r', '\n']).is_empty() {
            return Err(STALE.into());
        }
        if e.web || !set_value(&e.el, text) {
            self.real()?;
            if !is_focused(&e.el) {
                let r = live_rect(&e.el).ok_or(STALE)?;
                self.real_click(r.mid_x(), r.mid_y().min(r.y + 12.0))?;
            }
            if !is_focused(&e.el) {
                return Err(STALE.into());
            }
            if empty_only {
                if !value(&e.el).trim_end_matches(['\r', '\n']).is_empty() {
                    return Err(STALE.into());
                }
            } else {
                press_key("ctrl+a");
            }
            for ch in text.chars() {
                check_front(&self.w)?;
                if !is_focused(&e.el) {
                    return Err(STALE.into());
                }
                type_text(ch.encode_utf8(&mut [0; 4]));
            }
        }
        progress(json!({"ev":"verify"}));
        for _ in 0..5 {
            ms(100);
            if value(&e.el).trim_end_matches(['\r', '\n']) == text {
                self.done.push("Field value verified".into());
                return Ok(());
            }
        }
        Err("VERIFICATION_FAILED: the field does not show the requested text. Inspect it before retrying.".into())
    }

    fn choose_checked(&mut self, field: &str, option: &str, confirmed: bool) -> Result<(), String> {
        let e = self.field_checked(field, None, true)?;
        if risky(&e.label()) || (risky(option) && !confirmed) {
            return Err("PERMISSION_DENIED: this choice needs manual approval.".into());
        }
        self.emit_step("choose", Some(&e), None, field, None);
        check_front(&self.w)?;
        if !expand(&e.el) {
            self.activate(&e)?;
        }
        ms(350);
        let mut options: Vec<Node> = vec![];
        for tree in self.trees_with_popups() {
            for o in tree.nodes {
                if o.enabled
                    && !o.password
                    && [CT_LISTITEM, CT_MENUITEM, CT_RADIO, CT_TREEITEM, CT_DATAITEM]
                        .contains(&o.ct)
                    && o.label().trim().eq_ignore_ascii_case(option.trim())
                    && !options.iter().any(|n| same(&n.el, &o.el))
                {
                    options.push(o);
                }
            }
        }
        let item = pick(options, None)?;
        check_front(&self.w)?;
        scroll_into_view(&item.el);
        if !(select(&item.el) || invoke(&item.el)) {
            self.activate(&item)?;
        }
        collapse(&e.el);
        ms(200);
        if e.val_avail && fold(&value(&e.el)) != fold(option) {
            return Err(
                "VERIFICATION_FAILED: the dropdown does not show the requested option.".into(),
            );
        }
        self.done.push("Selected option".into());
        Ok(())
    }

    fn by_text(
        &mut self,
        op: &str,
        text: &str,
        near: Option<&str>,
        confirmed: bool,
    ) -> Result<(), String> {
        let tree = self.tree();
        let mut nodes: Vec<Node> = vec![];
        for (e, info) in tree.find_text(self.w.r, text, true, 200) {
            if info["match"] != "exact" || !e.enabled || e.password {
                continue;
            }
            if !nodes.iter().any(|n| n.r == e.r) {
                nodes.push(e);
            }
        }
        let e = pick(nodes, self.nearby(near)?)?;
        check_front(&self.w)?;
        if !e.r.is_some_and(|f| self.w.r.contains(f.mid_x(), f.mid_y())) {
            scroll_into_view(&e.el);
            ms(250);
        }
        let r = live_rect(&e.el).ok_or(STALE)?;
        check_front(&self.w)?;
        if op == "hover" {
            return self.step(
                &json!({"x":r.mid_x(),"y":r.mid_y(),"global":true}),
                "hover",
                &mut None,
                &[],
            );
        }
        if (risky(text) && !confirmed) || (risky(&e.label()) && fold(&e.label()) != fold(text)) {
            return Err("PERMISSION_DENIED: this click needs manual approval.".into());
        }
        self.emit_step("click_text", Some(&e), None, text, None);
        if !press(&e.el) {
            self.real_click(r.mid_x(), r.mid_y())?;
        }
        self.done.push("Activated matching text".into());
        Ok(())
    }
}
