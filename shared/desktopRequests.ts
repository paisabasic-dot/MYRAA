/**
 * Only handle an explicit launch + short literal dictation locally. Requests
 * to compose, save, send, or take further steps belong to the full planner.
 */
export function notepadLiteral(goal: string): string | null {
  const match = /^(?:please\s+)?(?:open|launch|start)\s+(?:windows\s+)?notepad(?:,?\s+(?:and(?:\s+then)?|then)|,)\s+(type|write)\s+(.+)$/iu.exec(goal.trim());
  if (!match) return null;
  const content = match[2].trim();
  if (!content || content.length > 500 || /[\x00-\x1f\x7f]/.test(content)) return null;
  const quoted = /^(?:"([^"]+)"|“([^”]+)”|'([^']+)')\.?$/u.exec(content);
  if (quoted) return quoted[1] || quoted[2] || quoted[3];
  if (content.split(/\s+/).length > 6 || /["“”'?!;]|\b(and|then|after|before|save|send|print|close|copy|paste|open|please|file|from|about|for|into|using|password|resume|code|script|poem|letter|story|essay|song|email|summary|list|paragraph|message|date|time|something)\b/i.test(content)) return null;
  if (/^(?:a|an|the|my|me|your|some|this|what|how|it)\b/i.test(content)) return null;
  return content;
}

export const YOUTUBE_HOME = "https://www.youtube.com/";

export interface YouTubeRequest {
  first: boolean;
  skipAds: boolean;
  query?: string;
}

export function youtubeDestination({ query }: YouTubeRequest): string {
  return query ? YOUTUBE_HOME + "results?search_query=" + encodeURIComponent(query) : YOUTUBE_HOME;
}

/** Unambiguous commands only. Keep additional instructions with the planner. */
export function youtubeRequest(goal: string): YouTubeRequest | null {
  if (goal.length > 320 || /[\x00-\x1f\x7f]/.test(goal)) return null;
  const text = goal.toLowerCase().trim()
    .replace(/[.!?]+$/, "").replace(/\.(?=\s)|[,;]+/g, " ").replace(/\s+/g, " ").trim()
    .replace(/^(?:(?:hey )?myraa? |(?:can|could|would) you |please )+/u, "")
    .replace(/ please$/, "")
    .replace(/\b(?:you ?tube(?:\.com)?|yt)\b/g, "youtube")
    // Gemini can split a name across transcription chunks or use Hindi script.
    .replace(/\bmo ?t(?:u|oo)(?:[ -]+(?:and |& )?)?pat ?l(?:u|oo)\b/gu, "motu patlu")
    .replace(/\b1st\b/g, "first");
  if (/^(?:open|launch|go to) youtube$/.test(text)) return { first: false, skipAds: false };

  const skip = / (?:and )?(?:then )?(?:skips? (?:any |the |all )?(?:ad|advertisement)s?(?: if (?:any|possible|available|they (?:appear|come|show up))| that (?:appear|come up|play))?|if (?:(?:any |an |the )?(?:ad|advertisement)s? (?:comes?(?: up)?|appears?|shows?(?: up)?|plays?)|there (?:are (?:any )?ads|is an ad)) (?:then )?skips? (?:it|them|the ads?))$/;
  const command = text.replace(skip, "");
  const skipAds = text !== command;
  if (/^(?:(?:open|launch|go to) youtube (?:and )?(?:then )?(?:play|click(?: on)?|open) (?:the )?first video|play (?:the )?first (?:video on youtube|youtube video))$/.test(command)) {
    return { first: true, skipAds };
  }
  const explicit = /^(?:(?:open|launch|go to) youtube (?:and )?(?:then )?play (.+)|play (.+) on youtube|search youtube for (.+) and play (?:it|the first (?:result|video)))$/u.exec(command);
  let query = explicit ? explicit[1] || explicit[2] || explicit[3] : /^play (.+)$/u.exec(command)?.[1];
  if (!query) return null;
  const quoted = /^(?:"([^"]+)"|“([^”]+)”|'([^']+)')$/u.exec(query);
  if (quoted) query = (quoted[1] || quoted[2] || quoted[3]).trim();
  else if (/\b(?:and|then|after|before|unless|if|first|second|third|next|last|random|any|my|it|this|that|something|anything|don['’]?t|not|never|without|open|play|share|send|save|download|skip|click|subscribe|pause|stop|close|like|mute|loop|repeat|fullscreen|youtube)\b/i.test(query)
    || /^(?:a|the|videos?|music video|some|me|what|how)\b/i.test(query)) return null;
  // Only infer YouTube for this show or an explicitly named video. Keep
  // games, player controls, local files and other providers out of search.
  if (!explicit && !/^(?:motu patlu|मोट[ूु] पतल[ूु])(?: cartoon| full episode| episode \d+)?$/u.test(query)
      && !/^.+ (?:cartoon|full episode|trailer|episode \d+)$/u.test(query)) return null;
  if (!explicit && /\b(?:on|from|in|using|spotify|netflix|local|private)\b/u.test(query)) return null;
  if (query.length > 120 || query.split(" ").length > 14 || !/^[\p{L}\p{M}\p{N} '&’()+_-]+$/u.test(query)
      || !/[\p{L}\p{N}]/u.test(query)) return null;
  return { first: true, skipAds, query };
}
/** An explicit /pc command goes straight to the same task queue as voice. */
export function desktopGoal(text: string, handsAvailable = true): string | null {
  const command = /^\/pc\s+([\s\S]+)$/i.exec(text.trim());
  return command?.[1].trim() || (notepadLiteral(text) || (handsAvailable && youtubeRequest(text)) ? text.trim() : null);
}
