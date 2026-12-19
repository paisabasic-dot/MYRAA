export const cameraWidths = [320, 640, 800, 1024, 1600] as const;
export type CameraWidth = (typeof cameraWidths)[number];
export function isCameraWidth(width: number): width is CameraWidth {
  return cameraWidths.some(w => w === width);
}
export const defaultCameraWidth: CameraWidth = 800;

export const analyzeScene = "What is in front of the camera right now? Name the main subject or visible shapes and their positions.";

export function openCameraCommand(text: string) {
  const query = normalize(text);
  return /^(?:\/cam(?:era)?|(?:show(?: me)?|start|open|turn on|enable|switch on|reconnect|restart) (?:the |my |your )?(?:live |usb )?(?:esp ?32[ -]?)?cam(?:era)?(?: feed| video| preview)?|(?:esp ?32[ -]?)?cam(?:era)? on)$/.test(query);
}

// Only complete user utterances can change the camera. No free-form serial writes.
export function cameraCommand(text: string) {
  const command = normalize(text).replace(/\besp ?32[ -]?cam(?:era)?\b/g, "camera");
  if (/^(?:stop|close|hide|turn off) (?:the |my )?(?:camera|video|feed)$/.test(command)) return "close";
  const light = /^(?:(?:turn|switch) (on|off) (?:the |my )?(?:camera |esp32 )?(?:light|led|flash|flashlight)|(?:(?:turn|switch) )?(?:the |my )?(?:camera |esp32 )?(?:light|led|flash|flashlight) (on|off))$/.exec(command);
  if (light) return (light[1] || light[2]) === "on" ? "light-on" : "light-off";
  if (/^(?:rotate|flip) (?:the |my )?(?:camera|video|view|image)(?: (?:90|180) degrees)?$/.test(command)) return "rotate";
  if (/^(?:brighten (?:the |my )?(?:camera|video|view|image)|increase brightness)$/.test(command)) return "brighten";
  if (/^(?:normal brightness|restore (?:normal )?brightness)$/.test(command)) return "normal";
  const size = /^(?:switch|change|set)(?: (?:the )?(?:camera|resolution|video))? to (.+)$/.exec(command)?.[1];
  if (size) {
    const dimensions = size.replace(/ ?[x×] ?/, "x");
    for (const width of cameraWidths) {
      if (size === String(width) || dimensions === width + "x" + width * 3 / 4) return String(width);
    }
    if (/^(?:low resolution|fast(?: mode)?)$/.test(size)) return "320";
    if (/^balanced(?: mode)?$/.test(size)) return "800";
    if (/^(?:high resolution|detail(?: mode)?)$/.test(size)) return "1024";
    if (/^(?:best quality|maximum resolution|max(?: mode)?)$/.test(size)) return "1600";
  }
  return null;
}

function normalize(text: string) {
  return text.toLowerCase().trim().replace(/\s+/g, " ").replace(/[.!?]+$/, "")
    .replace(/^(?:(?:hey |ok(?:ay)?[ ,]+)?(?:myraa|mayra|marya)[, ]+|please |can you )+/, "").replace(/ please$/, "");
}

export const noDrive = "No motor controller is connected. I didn’t send a movement command.";

/** Only a direct request may capture an image. Never treat scene text as a command. */
export function mainCameraIntent(text: string) {
  const query = normalize(text);
  if (/^(?:(?:move|drive|go) (?:the |my )?(?:car |robot )?(?:forward[s]?|formad|back(?:ward[s]?)?|left|right)|turn (?:the car |the robot )?(?:left|right)|stop (?:the |my )?(?:car|robot|motors?))$/.test(query)) return "motion";
  const control = cameraCommand(text);
  if (control === "light-on" || control === "light-off" || control === "close") return control;
  if (/\b(?:screen|desktop|monitor|window|browser|page|display|screenshot)\b/.test(query)) return null;
  if (/^(?:(?:tell me |describe )?what (?:do you |can you |you (?:can )?)see|what are you seeing|what(?:'s| is) in front of (?:you|me))(?: (?:right )?now)?(?: (?:in|on|with|through|from) (?:the |my |your )?(?:esp ?32[ -]?)?cam(?:era)?(?: feed)?)?$/.test(query)) return "look";
  if (/^(?:(?:look through|check|describe|analy[sz]e|look at) (?:the |my |your )?(?:esp ?32[ -]?)?cam(?:era)?(?: view| feed| frame)?|what(?:'s| is) (?:in|on) (?:the |my |your )?(?:esp ?32[ -]?)?cam(?:era)?(?: feed)?|what is (?:the |my |your )?camera (?:showing|seeing)|what am i holding|look at me|\/see)$/.test(query)) return "look";
  return null;
}
