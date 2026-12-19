import { YOUTUBE_HOME } from "../../shared/desktopRequests";

type Label = { simpleText?: string; runs?: { text?: string }[] };
type Video = {
  videoId?: string; title?: Label; ownerText?: Label; shortBylineText?: Label;
  lengthText?: Label; publishedTimeText?: Label; viewCountText?: Label;
  navigationEndpoint?: { watchEndpoint?: { videoId?: string }; commandMetadata?: { webCommandMetadata?: { url?: string } } };
  thumbnailOverlays?: { thumbnailOverlayTimeStatusRenderer?: { style?: string } }[];
  unplayableText?: unknown; upcomingEventData?: unknown; isUpcoming?: boolean;
};
type Results = { primaryContents?: { sectionListRenderer?: { contents?: {
  itemSectionRenderer?: { contents?: { videoRenderer?: Video }[] };
}[] } } };

function label(value?: Label): string {
  const text = value?.simpleText || value?.runs?.map(part => part.text).join("");
  return typeof text === "string" ? text.trim() : "";
}

/** Only regular, structured watch results from the primary search column.
 * IDs in ads, recommendations, navigation menus and Shorts are not results. */
export function parseYouTubeResults(html: string) {
  const start = /(?:\bytInitialData|window\["ytInitialData"\])\s*=\s*(?=\{)/.exec(html);
  if (!start) return [];
  const offset = start.index + start[0].length;
  const end = html.indexOf("</script>", offset);
  const json = html.slice(offset, end < 0 ? undefined : end).trim().replace(/;$/, "");
  let column: Results | undefined;
  try {
    const { contents } = JSON.parse(json);
    column = contents?.twoColumnSearchResultsRenderer ?? contents?.twoColumnSearchResultRenderer;
  } catch { return []; }

  const results = [];
  const seen = new Set<string>();
  for (const section of column?.primaryContents?.sectionListRenderer?.contents || []) {
    for (const { videoRenderer: item } of section.itemSectionRenderer?.contents || []) {
      const id = item?.videoId;
      if (!item || typeof id !== "string" || !/^[\w-]{11}$/.test(id) || seen.has(id)) continue;
      const endpoint = item.navigationEndpoint;
      const url = endpoint?.commandMetadata?.webCommandMetadata?.url;
      if (endpoint?.watchEndpoint?.videoId !== id || (url && !url.startsWith("/watch?"))
          || item.unplayableText || item.isUpcoming || item.upcomingEventData
          || item.thumbnailOverlays?.some(o => o.thumbnailOverlayTimeStatusRenderer?.style === "SHORTS")) continue;
      const title = label(item.title);
      if (!title || /\bsponsored\b/i.test(title)) continue;
      seen.add(id);
      results.push({
        videoId: id, title, thumbnail: "https://i.ytimg.com/vi/" + id + "/hqdefault.jpg",
        author: label(item.ownerText) || label(item.shortBylineText) || "Unknown Channel",
        duration: label(item.lengthText) || "N/A", views: label(item.viewCountText) || "N/A",
        published: label(item.publishedTimeText),
      });
    }
  }
  return results;
}

export async function searchYouTube(query: string, signal: AbortSignal) {
  const response = await fetch(YOUTUBE_HOME + "results?search_query=" + encodeURIComponent(query) + "&hl=en", {
    signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]), redirect: "error", credentials: "omit",
  });
  if (!response.ok) throw new Error("YouTube search unavailable.");
  return parseYouTubeResults(await response.text());
}

const words = (text: string) => text.normalize("NFKC").toLowerCase()
  .replace(/मोट[ूु]\s*पतल[ूु]/gu, "motu patlu").match(/[\p{L}\p{M}\p{N}]+/gu) || [];

/** A failed or ambiguous lookup leaves the normal visible search path intact. */
export async function resolveYouTubeVideo(query: string, signal: AbortSignal): Promise<string | undefined> {
  const wanted = words(query);
  if (!wanted.length) return;
  try {
    const results = await searchYouTube(query, signal);
    return results.find(result => {
      const title = new Set(words(result.title));
      return wanted.every(word => title.has(word));
    })?.videoId;
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}
