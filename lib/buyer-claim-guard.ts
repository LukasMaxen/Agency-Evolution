/**
 * Unverifiable buyer-interest guard (every client).
 *
 * 2026-11-30: ACT Capital lead Tony Giordano asked "Are any buyers currently interested
 * in American Contractors?" and the AI auto-sent "Yes, we have buyers in our network
 * actively looking at companies in your space." Nobody had confirmed that. The AI cannot
 * know whether a real buyer exists for a specific company or sector, so it must never
 * assert one, and a lead asking that question always gets a human.
 */

/** Lead asks whether buyers exist / are interested in their company or space. */
export function leadAsksAboutBuyerInterest(leadText: string): boolean {
  const t = (leadText || "").toLowerCase();
  return (
    /\b(any|are there|do you have|is there|which|who are the|how many)\b[^.?!\n]{0,40}\b(buyers?|acquirers?|investors?)\b[^?\n]{0,80}\?/.test(t) ||
    /\b(buyers?|acquirers?|investors?)\b[^.?!\n]{0,50}\b(interested|looking|want|wants)\b[^?\n]{0,60}\?/.test(t) ||
    /\bwho is (the|your) buyer\b/.test(t) ||
    /\bwho('s| is) interested\b/.test(t)
  );
}

/** Draft asserts that buyers exist for / are interested in the lead's company or space. */
export function draftAssertsBuyerInterest(body: string): string | null {
  const t = (body || "").toLowerCase();
  const patterns = [
    /\b(yes,? )?(we|i) (do )?(currently )?(have|has|are working with|'ve got)\b[^.\n]{0,40}\b(buyers?|acquirers?)\b[^.\n]{0,60}/,
    /\b(buyers?|acquirers?)\b[^.\n]{0,50}\b(actively|currently|already)\b[^.\n]{0,15}\b(looking|interested|pursuing|searching)\b[^.\n]{0,60}/,
    /\b(a|one|several|multiple|some) (qualified |strategic |serious )?(buyers?|acquirers?) (has|have|is|are) (expressed|shown|interested)[^.\n]{0,60}/,
    /\b(buyers?|acquirers?) (is|are) (very )?interested in (you|your)[^.\n]{0,40}/,
  ];
  for (const p of patterns) {
    const m = t.match(p);
    if (m) return m[0].trim();
  }
  return null;
}
