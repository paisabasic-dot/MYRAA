import type { HandsCall, HandsRequest } from "../../native/roamiesHands";
import type { ActionContext, ActionResult } from "./executor";

/** Explicitly construct the native request. Only the executor supplies the
 * observed window, process and approval, never the planner. */
function requestFor(tool: string, args: Record<string, unknown>, context: ActionContext, approved: boolean): HandsRequest {
  const win = context.state?.activeWindow;
  if (!win?.hwnd || !win.pid || win.minimized) {
    throw new Error("WINDOW_NOT_OPEN: inspect and focus the intended window first.");
  }
  const target = { window: win.hwnd, pid: win.pid };
  const near = args.near as string | undefined;
  const text = args.text as string;
  switch (tool) {
    case "window.read": return { ...target, op: "read", text: args.query as string | undefined };
    case "screen.find_text": return { ...target, op: "find", text, ocr: args.ocr === true };
    case "ui.click_text": return { ...target, op: "click_text", text, near, confirmed: approved };
    case "ui.hover": return { ...target, op: "hover", text, near };
    case "ui.fill": return { ...target, op: "fill", text, field: args.field as string | undefined, near };
    case "ui.choose": return { ...target, op: "choose", field: String(args.field), text: String(args.option), confirmed: approved };
    case "ui.scroll_area": return { ...target, op: "scroll", text, direction: String(args.direction), amount: args.amount as number | undefined, to_end: args.to_end === true };
    default: throw new Error("Unknown Roamies Hands action.");
  }
}

type Outcome = Pick<ActionResult, "summary" | "verification" | "data" | "usedPointer">;

export async function runHands(call: HandsCall, tool: string, args: Record<string, unknown>, context: ActionContext, approved: boolean): Promise<Outcome> {
  const request = requestFor(tool, args, context, approved);
  const result = await call(request, context.scope.signal, context.onStatus);
  context.scope.throwIfCancelled();
  if (!result.ok) throw new Error(result.error || "Roamies Hands could not complete this action.");
  const usedPointer = result.pointer === true;
  switch (request.op) {
    case "read": {
      const controls = result.controls || [];
      // Reserve space for each section in the task loop's bounded action output.
      const describe = (offscreen: boolean) => controls.filter(c => c.offscreen === offscreen)
        .sort((a, b) => Number(b.focused) - Number(a.focused))
        .map(c => `${c.role} ${c.label}${c.value ? " = " + c.value : ""}${c.focused ? " [focused]" : ""}`).join(" | ").slice(0, 520);
      return { summary: `Read ${controls.length} controls and window text`, data: {
        visible: (result.texts || []).join(" | ").slice(0, 520), offscreen: (result.elsewhere || []).join(" | ").slice(0, 520),
        controls: describe(false), offscreen_controls: describe(true), count: controls.length,
      } };
    }
    case "find": {
      const matches = result.matches || [];
      return { summary: `Found ${matches.length} text match${matches.length === 1 ? "" : "es"}`, data: {
        source: result.source,
        // Roamies uses logical points. Do not feed these to MYRAA's physical-pixel actions.
        matches: matches.map(m => ({ role: m.role, text: m.text.slice(0, 120) })),
      } };
    }
    case "fill":
      if (!result.verified) throw new Error("VERIFICATION_FAILED: the field value could not be verified.");
      return { summary: "Filled and verified the text", usedPointer,
        verification: { passed: true, method: "deterministic", evidence: "The entire field value matches the requested text." } };
    case "choose": return { summary: "Selected the dropdown option", usedPointer };
    case "click_text": return { summary: `Clicked “${request.text.slice(0, 45)}”`, usedPointer };
    case "hover": return { summary: "Checked the hover controls", data: { revealed: result.done }, usedPointer };
    case "scroll": return { summary: `Scrolled ${request.direction}`, data: { observed: result.done }, usedPointer };
  }
}
