//! Numbered controls from Roamies' Windows tree. Like the sidecar's rematch,
//! resolve against the new tree, never send an old index directly to act.
use super::*;

fn descriptor(n: &Node, info: &Value) -> Option<Value> {
    if !n.enabled || n.password || info["offscreen"] == true {
        return None;
    }
    let r = rect_to_px(n.r?);
    let mut d = info.clone();
    d["bounds"] = json!([r.left, r.top, r.right, r.bottom]);
    // Preserve the complete short label when two controls share a prefix.
    let name = n.label();
    if name.chars().count() > 80 {
        d["label"] = prefix(&name, 380).into();
    }
    Some(d)
}

pub(super) fn snapshot(w: &Win, query: &str) -> Value {
    let tree = Tree::of_window(w);
    let q = fold(query);
    let matches = |s: &str| q.is_empty() || fold(s).contains(&q);
    let all = tree.walk(w.r, 260);
    let mut counts = std::collections::HashMap::new();
    for (n, info) in &all {
        if !n.password && info["offscreen"] != true {
            *counts.entry((n.role(), label_of(info))).or_insert(0) += 1;
        }
    }
    let items: Vec<_> = all
        .iter()
        .filter_map(|(n, info)| {
            let mut item = descriptor(n, info)?;
            item["unique"] =
                json!(counts.get(&(n.role(), label_of(info))) == Some(&1) && all.len() < 260);
            if !matches(&label_of(&item)) && !matches(&n.value) {
                return None;
            }
            if !n.value.is_empty() {
                item["value"] = prefix(&n.value, 240).into();
            }
            Some(item)
        })
        .collect();
    let (mut lines, _) = tree.scan_text(w.r);
    lines.retain(|line| matches(&line.2));
    json!({"ok":true, "items":items, "texts":page_text(lines,3000), "truncated":all.len() >= 260})
}

fn rematch(old: &Value, live: &[Value]) -> Result<usize, String> {
    let label = s_str(old, "label").ok_or(STALE)?;
    let role = s_str(old, "role").ok_or(STALE)?;
    let id = old["id"].as_u64().filter(|i| *i > 0).ok_or(STALE)?;
    let bounds = old["bounds"]
        .as_array()
        .filter(|a| a.len() == 4)
        .ok_or(STALE)?;
    let same: Vec<_> = live
        .iter()
        .filter(|item| item["role"] == role && item["label"] == label)
        .collect();
    let hit = if same.len() == 1
        && old["unique"] == true
        && !label.trim().is_empty()
        && label.chars().count() < 380
    {
        same[0]
    } else {
        // For unnamed or repeated controls a change of position or order
        // requires another observation, even if only one now remains.
        let mut exact = same.iter().filter(|item| {
            bounds.iter().enumerate().all(|(i, x)| {
                x.as_i64()
                    .zip(item["bounds"][i].as_i64())
                    .is_some_and(|(a, b)| a.abs_diff(b) <= 2)
            })
        });
        let first = exact.next().ok_or(STALE)?;
        if exact.next().is_some() {
            return Err(AMBIGUOUS.into());
        }
        if first["id"] != id {
            return Err(STALE.into());
        }
        *first
    };
    Ok(hit["id"].as_u64().ok_or(STALE)? as usize)
}

fn pointer(c: &Ctx, e: &Node, action: &str) -> Result<(), String> {
    c.real()?;
    let r = live_rect(&e.el).ok_or(STALE)?;
    let (x, y) = center(&r);
    check_point(&c.w, x, y)?;
    move_to(x, y);
    ms(35);
    check_point(&c.w, x, y)?;
    let mut cursor = POINT::default();
    let (px, py) = pt_to_px(x, y);
    if unsafe { GetCursorPos(&mut cursor) }.is_err()
        || cursor.x != px
        || cursor.y != py
        || !live_rect(&e.el).is_some_and(|r| r.contains(x, y))
    {
        return Err(STALE.into());
    }
    let (down, up) = if action == "right_click" {
        (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)
    } else {
        (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP)
    };
    let mut inputs = vec![mouse_input(down, 0), mouse_input(up, 0)];
    if action == "double_click" {
        inputs.extend([mouse_input(down, 0), mouse_input(up, 0)]);
    }
    let count = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
    if count != inputs.len() as u32 {
        return Err("VERIFICATION_FAILED: Windows did not accept this click.".into());
    }
    Ok(())
}

pub(super) fn act_control(c: &mut Ctx, req: &Value) -> Result<(), String> {
    let live: Vec<_> = c
        .controls
        .iter()
        .filter_map(|(n, info)| descriptor(n, info))
        .collect();
    let id = rematch(&req["control"], &live)?;
    let (e, info) = c.el(&json!({"id":id})).ok_or(STALE)?;
    let action = s_str(req, "action").ok_or(MISSING)?;
    check_front(&c.w)?;
    if !matches!(action, "focus" | "scroll" | "type" | "set_value")
        && (risky(&label_of(&info)) || risky(&e.label()))
        && req["confirmed"] != true
    {
        return Err("PERMISSION_DENIED: this control needs approval.".into());
    }
    let ok = match action {
        "click" if req["mouse"] != true && e.is_field() => focus(&e.el),
        "click" if req["mouse"] != true && press(&e.el) => true,
        "click" | "right_click" | "double_click" => return pointer(c, &e, action),
        "toggle" => toggle(&e.el),
        "select" => select(&e.el),
        "expand" => expand(&e.el),
        "collapse" => collapse(&e.el),
        "focus" => focus(&e.el),
        "scroll" => {
            let amount = req["amount"]
                .as_i64()
                .filter(|n| *n != 0 && n.unsigned_abs() <= 15)
                .ok_or("Invalid scroll amount.")?;
            let dir = if amount > 0 { "up" } else { "down" };
            return c.step(
                &json!({"id":id,"direction":dir,"amount":amount.abs()}),
                "scroll",
                &mut None,
                &[],
            );
        }
        "type" | "set_value" => {
            if !e.is_field() || e.password || (e.val_ro && e.val_avail) {
                return Err("PERMISSION_DENIED: protected or read-only field.".into());
            }
            let text = s_str(req, "text")
                .filter(|s| !s.is_empty() && !s.chars().any(char::is_control))
                .ok_or("Type requires a single line without control keys.")?;
            if action == "set_value" {
                c.write_checked(e.clone(), text, false)?;
            } else {
                c.real()?;
                if !focus(&e.el) {
                    return Err(STALE.into());
                }
                for ch in text.chars() {
                    check_front(&c.w)?;
                    if !is_focused(&e.el) {
                        return Err(STALE.into());
                    }
                    type_text(ch.encode_utf8(&mut [0; 4]));
                }
            }
            if req["submit"] == true {
                c.real()?;
                check_front(&c.w)?;
                if !is_focused(&e.el) {
                    return Err(STALE.into());
                }
                return press_key("enter")
                    .then_some(())
                    .ok_or_else(|| "Could not submit the field.".into());
            }
            true
        }
        _ => return Err("Unsupported desktop action.".into()),
    };
    ok.then_some(())
        .ok_or_else(|| "The control did not accept this action.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn button(id: usize, label: &str, left: i32) -> Value {
        json!({"id":id, "role":"button","label":label,"bounds":[left,0,left+50,30],"unique":true})
    }
    #[test]
    fn follows_a_unique_control_across_reflow_but_not_a_recycled_number() {
        let old = button(1, "More", 0);
        let next = [button(1, "Delete", 0), button(3, "More", 200)];
        assert_eq!(rematch(&old, &next), Ok(3));
        assert!(rematch(&old, &next[..1]).is_err());
        let mut other = old.clone();
        other["role"] = "link".into();
        assert!(rematch(&other, &next).is_err());
    }
    #[test]
    fn repeated_or_unnamed_controls_require_the_same_number_and_position() {
        let mut old = button(1, "More", 0);
        old["unique"] = false.into();
        assert_eq!(
            rematch(&old, &[button(1, "More", 1), button(2, "More", 60)]),
            Ok(1)
        );
        assert!(rematch(&old, &[button(2, "More", 60)]).is_err());
        assert!(rematch(&old, &[button(1, "More", 0), button(2, "More", 0)]).is_err());
        assert!(rematch(&button(1, "", 0), &[button(1, "", 90)]).is_err());
    }
}
