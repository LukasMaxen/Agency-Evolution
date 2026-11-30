/**
 * AI / automation suspicion guard.
 *
 * 2026-11-30: ACT Capital lead (Kerry Tibor, an attorney) got our Calendly link 3 minutes
 * after "let's have a chat" and wrote back "I'm guessing that is a preset auto or AI
 * response". The auto-reply then sent "Ha, fair guess, but it was me." An AI-written email
 * denying it is AI is a lie to the lead and a reputational risk for the client.
 *
 * Rule: whenever a lead says or asks whether a reply was automated / AI / a bot, a human
 * answers. The AI never drafts that reply, and no draft may claim a human wrote it.
 */

/** Lead suspects or asks whether our reply was automated, AI, a bot, a template. */
export function leadSuspectsAutomation(leadText: string): boolean {
  const t = (leadText || "").toLowerCase();
  return (
    /\b(ai|a\.i\.|chat ?gpt|gpt|bot|robot|automat\w*|auto[- ]?(reply|response|responder)|preset|canned|template[d]?)\b[^.?!\n]{0,40}\b(response|reply|replies|email|message|answer|generated|written)\b/.test(t) ||
    /\b(response|reply|email|message|this)\b[^.?!\n]{0,40}\b(ai|a\.i\.|bot|automated|auto-?generated|preset|canned)\b/.test(t) ||
    /\b(are|is) (you|this|that) (a |an )?(real|human|person|bot|ai|automated|robot)\b/.test(t) ||
    /\b(real person|actual person|actual human|a human)\b[^.?!\n]{0,30}\?/.test(t) ||
    /\b(written|generated|drafted|sent) by (an? )?(ai|a\.i\.|chat ?gpt|gpt|bot|robot|claude)\b/.test(t) ||
    /\bshow me the trick\b/.test(t)
  );
}

/** Draft claims a human personally wrote/sent it, or denies being automated. */
export function draftClaimsHumanAuthorship(body: string): string | null {
  const t = (body || "").toLowerCase();
  const patterns = [
    /\b(it|that) was (really |actually |just )?me\b/,
    /\bnot (a |an )?(bot|ai|robot|automated|auto[- ]?reply|template)\b/,
    /\bno (bot|ai|robot|automation) (here|involved)\b/,
    /\b(i|i'm|i am) (a )?(real|actual) (person|human)\b/,
    /\bi (wrote|typed|sent) (it|that|this) (myself|personally)\b/,
  ];
  for (const p of patterns) {
    const m = t.match(p);
    if (m) return m[0];
  }
  return null;
}
