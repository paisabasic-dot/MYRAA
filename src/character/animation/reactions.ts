// Keep the same emotional vocabulary in the reply handler, pose previews and
// animation controller. AIRI's question and awkward map to confused and embarrassed.
export const REACTIONS = [
  'happy', 'excited', 'playful', 'proud', 'curious', 'thinking',
  'confused', 'surprised', 'embarrassed', 'sad', 'angry',
] as const;
export type Reaction = typeof REACTIONS[number];
export type MyraaEmotion = Reaction | 'idle';
export const REACTION_MS = 3000;

// Match whole words so e.g. "show" and "download" don't trigger a reaction.
// More specific feelings take precedence over greetings and punctuation.
const cues: [Reaction, RegExp][] = [
  ['angry', /\b(angry|furious|frustrat(?:ed|ing)|infuriating|annoyed|unfair)\b|😡|😠/iu],
  ['embarrassed', /\b(awkward|blush(?:ing)?|shy|embarrass(?:ed|ing)?|nervous|oops)\b|😳/iu],
  ['sad', /\b(unhappy|not (?:so )?happy|sad(?:ly|ness)?|sorry|unfortunate(?:ly)?|grief|regret|alas|cry(?:ing)?|heartbroken)\b|😢|😭/iu],
  ['surprised', /\b(shock(?:ed|ing)?|surpris(?:e|ed|ing)|gasp|unexpected|seriously|oh my|no way)\b|😮|😲/iu],
  ['confused', /\b(confus(?:ed|ing)|puzzled|don['’]?t know|not sure|what do you mean)\b|\bwhat\s*\?|😕/iu],
  ['playful', /\b((?:ha){2,}|lol|funny|joke|hehe|wink|kidding)\b|😉|😂/iu],
  ['excited', /\b(wow|awesome|excit(?:ed|ing)|amazing|yay|incredible|hype)\b|🎉|🤩/iu],
  ['proud', /\b(proud|achieved|congrat(?:s|ulations)|succeeded|well done|great job|we did it)\b|🏆/iu],
  ['thinking', /\b(think(?:ing)?|calculat(?:e|ing)|analy[sz](?:e|ing)|hmm+|let me (?:see|check)|ponder)\b|🤔/iu],
  ['happy', /\b(happy|glad|joy|wonderful|love|smile|hello|hi|thanks?|thank you|okay|ok)\b|😊|😄/iu],
  ['curious', /\b(curious|interest(?:ed|ing)|tell me more|why|how|wonder(?:ing)?)\b|[?？]/iu],
];

export function reactionForReply(text: string): MyraaEmotion {
  return cues.find(([, pattern]) => pattern.test(text))?.[0] ?? 'idle';
}
