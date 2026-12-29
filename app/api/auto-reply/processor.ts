import pool from "@/lib/db";
import fs from "fs";
import path from "path";
import {
  REPLY_APPROVAL_CHANNEL,
  MANUAL_REPLIES_CHANNEL,
  approvalChannelFor,
  postToSlack as postToSlackShared,
  deleteSlackMessage,
  approvalFooterBlock,
  quoteForSlack,
  slugToName as slugToNameShared,
  sanitizeDashes,
  normalizeSignature,
} from "@/lib/slack-approval";
import { checkRateLimit } from "@/lib/rate-limiter";
import { backsyncInterestedToEmailBison } from "@/lib/emailbison-backsync";
import { lookupCategoryForDomain, inferLeadTimezone } from "@/lib/lead-timezone";
import { CALENDLY_SLOT_PROMPT_RULE, suggestSlotsForClient, buildLiveCalendarBlock } from "@/lib/calendly-slot-suggestions";
import { CALENDLY_CLIENT_CONFIG } from "@/lib/calendly";
import { recordManualCard, closeManualCardsForLead } from "@/lib/manual-card";
import { getLeadCompanyContext, resolveLeadDomain } from "@/lib/fetch-lead-website";
import { sanitizeJsonControlChars } from "@/lib/utils";
import { containsBannedCaseStudy } from "@/lib/banned-case-studies";
import { containsUnconfirmedFeeClaim, asksAboutOurFees, feeQuestionsToManual } from "@/lib/fee-claim-guard";
import { leadSuspectsAutomation, draftClaimsHumanAuthorship } from "@/lib/ai-suspicion-guard";
import { leadAsksAboutBuyerInterest, draftAssertsBuyerInterest } from "@/lib/buyer-claim-guard";
import { weSpokeLast, alreadySentBody, answeredLocallySince } from "@/lib/reply-send-guard";
import { trackInterestedLead } from "@/lib/airtable-cold-leads";
import { applyCampaignSignoff, isCheapAssistAEOutreach } from "@/lib/campaign-signoff";
import { isOffboardedWorkspace, isSilencedReply } from "@/lib/offboarded-workspaces";

// ─── Types ────────────────────────────────────────────────────────────────────

interface AutoReplyResult {
  questions_to_answer?: string[];
  personal_hook?: string;
  pivot_line?: string;
  action: "auto_send" | "manual" | "do_nothing";
  intent: string;
  fu_sequence_type: "full" | "abbreviated" | "none";
  reply_body?: string;
  manual_reason?: string;
  flag_unsubscribe: boolean;
  flag_meeting_booked: boolean;
  recipient_email?: string;
  recipient_name?: string;
  cc_emails?: string[];
  variant_label?: string;
  /** Draft exists but must be approved by a human in #reply-approval before sending (uncertain / unverified claims). */
  needs_review?: boolean;
  review_reason?: string;
}

// ─── Client file aliases ───────────────────────────────────────────────────────

const CLIENT_FILE_ALIASES: Record<string, string> = {
  "internal-campaigns": "agency-evolution",
  // Acceler8rs accounts now represent Larsen Digital (2026-07-22). The only difference
  // from the larsen-digital workspace is the sender signature, which the
  // {SENDER_EMAIL_SIGNATURE} variable resolves correctly. So acceler8rs draws Larsen's
  // wording, case studies, links, and rules from the larsen-digital client file + extras.
  "acceler8rs": "larsen-digital",
  // New agencyevolution-instance workspaces for the same clients as the legacy
  // Shields Outbound workspaces (2026-09-11). Same offer/ICP/tone, draw from the
  // same client file until with-pebble-2 / ah-consulting-2 get their own.
  "ah-consulting-2": "ah-consulting",
  "with-pebble-2": "with-pebble",
};

// Workspaces that skip auto-reply entirely (handled externally, churned, or excluded).
// sonaro-ai removed 2026-06-17: onboarded onto bot. Approval channel routed to
// C0BATJ48BL3 (#reply-management) via workspaces.slack_approval_channel column.
const SKIP_WORKSPACES = new Set(["itg-group", "sro-consulting"]);

// Minimum 2000 — replies load up to 8 thread messages + system prompt + client file.
// Below 2000, Claude truncates mid-reply and the 80-char body guard routes everything to manual.
// 3000 gives headroom for the reasoning fields (questions_to_answer, personal_hook, pivot_line).
const CLAUDE_MAX_TOKENS = 5000;

// ─── File helpers ──────────────────────────────────────────────────────────────

function readFile(filePath: string): string {
  try { return fs.readFileSync(filePath, "utf-8"); }
  catch { return ""; }
}

/**
 * Loads per-workspace learnings appended to the system prompt at runtime.
 * Lives at prompts/extras/<slug>.md so the weekly-review apply handler can
 * commit accumulated feedback patterns here without modifying the core
 * system prompt or the client file. Returns "" if no extras file exists.
 */
function readWorkspaceExtras(resolvedSlug: string): string {
  return readFile(path.join(process.cwd(), "prompts", "extras", `${resolvedSlug}.md`)).trim();
}

/**
 * Matches a REAL quoted-reply attribution header at the start of a line:
 *   - Gmail/Apple:  "On <date>, <name> wrote:"
 *   - Outlook:      "From: ...\nDate: ..." or "From: ...\nSent: ..."
 *   - Outlook:      "-----Original Message-----" / a long "____" divider
 * Deliberately does NOT match a bare "wrote:" anywhere in the text, which used to chop
 * real content out of thread messages.
 */
const QUOTED_HEADER_RE =
  /(?:^|\n)[ \t>]*(?:On[\s\S]{0,200}?\bwrote:|-{2,}\s*Original Message\s*-{2,}|_{5,}|From:[ \t]*\S.*\r?\n[ \t]*(?:Sent|Date):[ \t]*\S.*)/i;

/**
 * Splits an inbound email into the lead's NEW text and the quoted chain beneath it.
 *
 * This is load-bearing for thread awareness. EmailBison's /api/replies endpoint only
 * ever returns actual replies, never the original campaign send, so on a first reply
 * fetchEBThread returns nothing and the drafter had no idea what the cold email said.
 * It then re-pitched the offer back to a lead who had already read it (the Enviroscent
 * incident, 2026-07-22). The cold email IS present, quoted inside the lead's own reply,
 * so we recover it here and surface it to the drafter explicitly.
 */
function splitQuotedReply(text: string): { newText: string; quotedChain: string | null } {
  if (!text) return { newText: "", quotedChain: null };
  const idx = text.search(QUOTED_HEADER_RE);
  if (idx <= 0) return { newText: text, quotedChain: null };
  const newText = text.slice(0, idx).trim();
  const quotedChain = text.slice(idx).trim();
  // If the split leaves nothing meaningful as the lead's own words, treat the whole
  // message as new text rather than risk hiding what they actually said.
  if (newText.length < 2) return { newText: text, quotedChain: quotedChain || null };
  return { newText, quotedChain: quotedChain || null };
}

/**
 * First name WE greeted this lead with in our own earlier emails ("Hi Ben,").
 * 2026-11-30: Ben Crockett replied from admin@newmanwood.com whose display name is the
 * company ("Newman Wood"), so lead_name held no first name and the AI sent a bare "Hi,".
 * Our own sends had already called him Ben, so that name is the reliable fallback.
 */
function nameWeGreetedInThread(sources: (string | null | undefined)[]): string | null {
  const re = /(?:^|\n)[ \t>]*(?:[Hh]i|[Hh]ello|[Hh]ey|[Dd]ear)[ \t]+([A-Z][a-zA-Z'-]{1,20})[ \t]*,/;
  for (const s of sources) {
    const m = (s ?? "").match(re);
    if (m) return m[1];
  }
  return null;
}

/**
 * Resolves which client-file / extras slug a reply should draft from. Normally this is
 * just the workspace slug (or its CLIENT_FILE_ALIASES entry), but acceler8rs is split by
 * campaign: its buy-side "Pathfinder" acquisition campaign keeps the acceler8rs playbook,
 * while every other (growth/exit) campaign now represents Larsen Digital and draws
 * Larsen's wording + case studies. The sender signature differs but is handled by the
 * {SENDER_EMAIL_SIGNATURE} variable at send time. (Confirmed by Kasper 2026-07-22.)
 */
function resolveClientSlug(workspaceSlug: string, campaign: string | null | undefined): string {
  // Pathfinder is ONE campaign (buy-side: we represent a buyer acquiring the lead's
  // brand) that runs across multiple workspaces/sender accounts (acceler8rs, larsen-
  // digital, and any future ones). Route by campaign name FIRST so every Pathfinder
  // reply draws the same Pathfinder playbook regardless of which workspace it sits in.
  // The sending account (and therefore the signature) differs per campaign, so the
  // playbook itself is written sender-agnostic and {SENDER_EMAIL_SIGNATURE} resolves it.
  if (/pathfinder/i.test(String(campaign ?? ""))) return "acceler8rs";
  // acceler8rs's non-Pathfinder (growth/exit) campaigns represent Larsen Digital.
  if (workspaceSlug === "acceler8rs") return "larsen-digital";
  // Cheap Assist inboxes also send internal Agency Evolution outreach from ONE campaign,
  // "AE - Outreach" (Kasper, 2026-10-14). Those replies draw the internal playbook.
  // Every other Cheap Assist campaign (all also "AE - ...") stays Cheap Assist.
  if (isCheapAssistAEOutreach(workspaceSlug, campaign)) return "agency-evolution";
  return CLIENT_FILE_ALIASES[workspaceSlug] ?? workspaceSlug;
}

/**
 * Extracts only the ## REPLY QUICK REFERENCE section from a client file.
 * This keeps input tokens minimal — Claude gets exactly what it needs, nothing more.
 */
function extractQuickReference(clientFileContent: string): string {
  const marker = "## REPLY QUICK REFERENCE";
  const start = clientFileContent.indexOf(marker);
  if (start === -1) {
    // No dedicated quick-reference block in this client file — a blind first-N-chars
    // slice silently cut off mid-sentence before the Reply Guidelines section for
    // with-pebble.md and ah-consulting.md (2026-09-01 incident: VoltaWell + Thriwin
    // drafts both missed client rules that existed in the file but past the cutoff).
    // Every client file onboarded via SKILL_OnboardClient.md should get an explicit
    // "## REPLY QUICK REFERENCE" section — this is a degraded fallback, not a fix,
    // so pass the whole file rather than guess where the important part ends.
    console.warn(`[auto-reply] Client file has no "${marker}" section — passing full file as a fallback. Add the section to this client file.`);
    return clientFileContent;
  }

  // Find the next ## heading after the quick reference
  const rest = clientFileContent.slice(start + marker.length);
  const nextHeading = rest.search(/\n## /);
  const section = nextHeading === -1 ? rest : rest.slice(0, nextHeading);
  return marker + section.trim();
}

// ─── Recent approved examples ─────────────────────────────────────────────────
//
// Pulls the most recent sent replies for a workspace and formats them as
// in-context positive examples. Every approved + sent reply becomes a
// training signal at draft time, not just retrospectively in the daily
// review. Excludes the current lead so we never echo the same lead back
// to themselves. Capped at 3 examples × ~1200 chars each ≈ 1k tokens.

async function fetchRecentApprovedExamples(
  workspaceSlug: string,
  excludeLeadEmail: string | null,
  limit: number = 3
): Promise<string> {
  try {
    const r = await pool.query<{
      sent_at: Date;
      lead_company: string | null;
      inbound: string;
      sent_body: string;
      subject: string | null;
    }>(
      `SELECT se.sent_at,
              r.lead_company,
              r.message AS inbound,
              se.body   AS sent_body,
              r.subject
       FROM sent_emails se
       JOIN replies r ON r.id = se.reply_id
       WHERE se.workspace_slug = $1
         AND se.sent_at > NOW() - INTERVAL '14 days'
         AND ($2::text IS NULL OR r.lead_email <> $2)
         AND COALESCE(r.message, '') <> ''
         AND COALESCE(se.body, '') <> ''
       ORDER BY se.sent_at DESC
       LIMIT $3`,
      [workspaceSlug, excludeLeadEmail, limit]
    );
    // Drop any past reply that referenced a now-deactivated case study. Without this
    // filter, a reply sent before a case study was banned keeps getting fed back as a
    // "match this voice" example for up to 14 days, re-seeding the banned name into new
    // drafts long after the ban (the exact reason KyiKyi/Headwaters kept resurfacing).
    const cleanRows = r.rows.filter(row => !containsBannedCaseStudy(row.sent_body || ""));
    if (cleanRows.length === 0) return "";

    const examples = cleanRows.map((row, i) => {
      const inbound = (row.inbound || "")
        .replace(/On \w+,? \w+ \d+,? \d{4}[\s\S]*/, "")
        .split("\n")
        .filter(line => !line.trimStart().startsWith(">"))
        .join("\n")
        .trim()
        .slice(0, 600);
      const sent = (row.sent_body || "").trim().slice(0, 1000);
      const company = row.lead_company ? ` (${row.lead_company})` : "";
      return `--- Example ${i + 1}${company} ---
LEAD INBOUND:
${inbound}

OUR APPROVED REPLY (sent):
${sent}`;
    }).join("\n\n");

    return `POSITIVE EXAMPLES (the last ${cleanRows.length} approved replies for this workspace, match this voice and structure unless the current lead's situation requires deviating, do NOT copy specifics verbatim, learn the pattern):

${examples}

`;
  } catch (err: any) {
    // Examples are a nice-to-have. Never block draft generation on a query failure.
    console.error(`[positive-examples] fetch failed for ${workspaceSlug}:`, err?.message ?? err);
    return "";
  }
}

// ─── Lead enrichment fetch ─────────────────────────────────────────────────────

async function fetchLeadEnrichment(instanceUrl: string, apiKey: string, leadId: number | string | null): Promise<string> {
  if (!leadId || !instanceUrl || !apiKey) return "";
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8_000);
    let res: Response;
    try {
      res = await fetch(`${instanceUrl}/api/leads/${leadId}`, {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) return "";
    const data = await res.json();
    const lead = data?.data;
    if (!lead) return "";

    const vars: Record<string, string> = {};
    for (const v of (lead.custom_variables ?? [])) {
      if (v.value) vars[(v.name as string).toLowerCase()] = String(v.value);
    }

    const lines: string[] = [];
    const location = [vars.city, vars.state].filter(Boolean).join(", ");
    if (location) lines.push(`Location: ${location}`);
    if (vars.employees) lines.push(`Company size: ${vars.employees} employees`);
    if (vars.linkedin) lines.push(`LinkedIn: ${vars.linkedin}`);
    if (vars.website) lines.push(`Website: ${vars.website}`);

    return lines.length > 0 ? `LEAD CONTEXT (use at least one of these facts to personalize the reply):\n${lines.join("\n")}` : "";
  } catch {
    return "";
  }
}

// ─── EmailBison thread fetch ───────────────────────────────────────────────────
// Reads the full conversation directly from EB so manual replies Kasper sends
// inside EmailBison are visible to the processor (they never reach sent_emails).

function stripHtmlForThread(s: string): string {
  return (s || "")
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchEBThread(
  instanceUrl: string,
  apiKey: string,
  leadEmail: string,
  currentEbReplyId: string | number | null
): Promise<{ messages: Array<{ dir: "inbound" | "outbound"; sent_at: string; body: string }>; coldEmailBody: string | null }> {
  const empty = { messages: [], coldEmailBody: null };
  if (!instanceUrl || !apiKey || !leadEmail) return empty;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    let res: Response;
    try {
      res = await fetch(
        `${instanceUrl}/api/replies?per_page=50&search=${encodeURIComponent(leadEmail)}`,
        { headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" }, signal: ctrl.signal }
      );
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) return empty;
    const data = await res.json();
    const items: any[] = (data?.data ?? []).sort(
      (a: any, b: any) =>
        new Date(a.date_received || a.date_sent || 0).getTime() -
        new Date(b.date_received || b.date_sent || 0).getTime()
    );

    const messages = items
      .filter((item: any) => currentEbReplyId == null || String(item.id) !== String(currentEbReplyId))
      .map((item: any) => {
        const isSent = item.folder === "Sent";
        const raw = item.text_body ? item.text_body : stripHtmlForThread(item.html_body || "");
        // Trim the quoted-reply chain so each thread entry holds only its own text.
        // Uses the shared QUOTED_HEADER_RE (real attribution headers only, never a
        // bare "wrote:" which used to chop real content mid-message).
        const cutAt = raw.search(QUOTED_HEADER_RE);
        const body = (cutAt > 0 ? raw.slice(0, cutAt) : raw).trim();
        return {
          dir: (isSent ? "outbound" : "inbound") as "inbound" | "outbound",
          sent_at: item.date_received || item.date_sent || new Date().toISOString(),
          body,
        };
      });

    const firstSent = messages.find(m => m.dir === "outbound");
    const coldEmailBody = firstSent ? firstSent.body.slice(0, 1200) : null;
    return { messages, coldEmailBody };
  } catch {
    return empty;
  }
}

// ─── Reply CC fetch ──────────────────────────────────────────────────────────
// Reads the people CC'd on the inbound reply directly from EmailBison. Leads
// routinely loop in an agent, lawyer, or colleague via CC and say "talk to them" —
// their address lives in the CC header, never in the body, so the body-only
// detectAlternateSender misses it and the reply misroutes to the original sender
// (the Shawn/Andy incident, 2026-07-10). Surfacing the CC list to the drafter lets
// a referral handover route to the right person. Returns [] on any failure.
async function fetchReplyCc(
  instanceUrl: string,
  apiKey: string,
  ebReplyId: string | number | null
): Promise<Array<{ name: string | null; address: string }>> {
  if (!instanceUrl || !apiKey || !ebReplyId) return [];
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8_000);
    let res: Response;
    try {
      res = await fetch(`${instanceUrl}/api/replies/${ebReplyId}`, {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) return [];
    const data = await res.json();
    const cc = (data?.data?.cc ?? data?.cc ?? []) as Array<{ name?: string | null; address?: string }>;
    return cc
      .filter(c => c && typeof c.address === "string" && c.address.includes("@"))
      .map(c => ({ name: c.name ?? null, address: (c.address as string).toLowerCase() }));
  } catch {
    return [];
  }
}

/**
 * Returns EVERY participant address on the reply (from + to + cc), lowercased.
 * Used to suppress a contact who is involved in a thread in ANY position, not just
 * the CC — e.g. Peter emailing internally about an account shows up as the `from`,
 * not the CC (Zalina incident, 2026-07-14). Returns [] on any failure.
 */
async function fetchReplyAllAddresses(
  instanceUrl: string,
  apiKey: string,
  ebReplyId: string | number | null
): Promise<string[]> {
  if (!instanceUrl || !apiKey || !ebReplyId) return [];
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8_000);
    let res: Response;
    try {
      res = await fetch(`${instanceUrl}/api/replies/${ebReplyId}`, {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) return [];
    const data = await res.json();
    const item = data?.data ?? data ?? {};
    const out: string[] = [];
    if (typeof item.from_email_address === "string") out.push(item.from_email_address);
    for (const key of ["to_emails", "to", "cc"]) {
      for (const p of (item[key] ?? [])) {
        const a = p?.address ?? p?.email_address;
        if (typeof a === "string") out.push(a);
      }
    }
    return out.filter(a => a.includes("@")).map(a => a.toLowerCase());
  } catch {
    return [];
  }
}

/**
 * Thread-level guards that need the WHOLE conversation, not just the current reply.
 * Fetches every message EmailBison has for the lead (Sent + Inbox) in one call and
 * derives two signals:
 *
 *  - alreadyReplied: there is a Sent message NEWER than this inbound reply, i.e. a
 *    human (Romain replying by hand) or a prior send already answered this lead after
 *    they wrote in. Drafting again would double-reply. Applies to every workspace.
 *
 *  - peterInThread: peter@gnmotion.co appears as from/to/cc (or quoted) on ANY message
 *    in the thread, not only the current inbound reply. Peter is often looped in on OUR
 *    later Sent reply (Haley, 2026-07-27), so the current-reply-only check missed him.
 *    Once Peter is in a thread it must never surface again (Kasper, hard rule). Only
 *    scanned for gn-motion.
 */
async function fetchThreadGuards(
  instanceUrl: string,
  apiKey: string,
  leadEmail: string,
  currentReceivedAt: Date | string | null,
  scanPeter: boolean
): Promise<{ alreadyReplied: boolean; peterInThread: boolean }> {
  const out = { alreadyReplied: false, peterInThread: false };
  if (!instanceUrl || !apiKey || !leadEmail) return out;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    let res: Response;
    try {
      res = await fetch(`${instanceUrl}/api/replies?per_page=50&search=${encodeURIComponent(leadEmail)}`,
        { headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" }, signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) return out;
    const data = await res.json();
    const items: any[] = data?.data ?? [];
    // already-replied: any Sent message strictly newer than this inbound reply (2s
    // buffer so a near-simultaneous echo of our own send never trips it).
    const cutoff = currentReceivedAt ? new Date(currentReceivedAt).getTime() : 0;
    out.alreadyReplied = items.some(it =>
      it.folder === "Sent" &&
      new Date(it.date_sent || it.date_received || 0).getTime() > cutoff + 2000
    );
    if (scanPeter) {
      for (const it of items) {
        const addrs: string[] = [];
        if (typeof it.from_email_address === "string") addrs.push(it.from_email_address);
        for (const key of ["to_emails", "to", "cc"]) {
          for (const p of (it[key] ?? [])) {
            const a = p?.address ?? p?.email_address;
            if (typeof a === "string") addrs.push(a);
          }
        }
        let hit = addrs.map(a => a.toLowerCase()).includes("peter@gnmotion.co");
        // The list payload may omit cc/to — fall back to a per-message detail fetch.
        if (!hit && it.cc == null && it.to == null && it.to_emails == null && it.id != null) {
          hit = (await fetchReplyAllAddresses(instanceUrl, apiKey, it.id)).includes("peter@gnmotion.co");
        }
        // Later replies quote the "Cc: Peter <peter@gnmotion.co>" header in the body.
        if (!hit) {
          const body = `${it.text_body ?? ""}${it.html_body ?? ""}`.toLowerCase();
          if (body.includes("peter@gnmotion.co")) hit = true;
        }
        if (hit) { out.peterInThread = true; break; }
      }
    }
    return out;
  } catch {
    return out;
  }
}

// ─── Fact-check pass ───────────────────────────────────────────────────────────

/**
 * Independent check that every factual claim in a draft is backed by the client file or
 * the thread. Returns null on any failure (caller treats that as "needs review").
 * Added 2026-11-30 after ACT auto-sent invented buyer interest and a fake deal detail.
 */
async function callClaudeFactCheck(opts: {
  clientFile: string; priorEmails: string; leadMessage: string; draft: string;
}): Promise<{ unsupported_claims: string[]; unanswerable_question: string } | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;
  if (!checkRateLimit("claude-sonnet", 30)) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60_000);
  const system = `You are a strict fact-checker for outbound sales emails. You get SOURCE MATERIAL (the client's file and the emails already exchanged), the lead's latest message, and a DRAFT reply. Your only job: find anything in the DRAFT that is not explicitly backed by the SOURCE MATERIAL.

Check every factual statement in the draft: about the sender's firm, its clients, deals, transactions, buyers, investors, numbers, results, locations, timelines, people, availability, pricing, or about the lead's company or market.

A claim is UNSUPPORTED when:
- it is not stated in the source material, or
- it takes a generic capability from the source ("we have a network of buyers") and applies it specifically to THIS lead ("buyers are actively looking at companies in your space", "a buyer is interested in you", "we closed a deal like yours"), unless the source states that specific thing for this lead's company or sector, or
- it answers "yes"/"no" to a direct factual question from the lead that the source does not explicitly answer, or
- it adds details (sector, size, region, count, timing) to a deal or buyer beyond what the source says.

NOT claims: the greeting, the call invitation, the booking link, polite phrasing, opinions clearly framed as an offer to discuss ("happy to walk you through it on a call"), and restating exactly what our previous emails already said.

Also set unanswerable_question if the lead asked a factual question that the source material does not answer (empty string otherwise).

Return JSON only, no fences: {"unsupported_claims": ["exact short quote from the draft", ...], "unanswerable_question": ""}`;
  const user = `SOURCE MATERIAL, CLIENT FILE:\n${opts.clientFile.slice(0, 30000)}\n\nSOURCE MATERIAL, EMAILS ALREADY EXCHANGED:\n${opts.priorEmails.slice(0, 8000) || "(none)"}\n\nLEAD'S LATEST MESSAGE:\n${opts.leadMessage.slice(0, 3000)}\n\nDRAFT REPLY TO CHECK:\n${opts.draft}`;
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 800, system, messages: [{ role: "user", content: user }] }),
      signal: ctrl.signal,
    });
    if (!res.ok) { console.error("[auto-reply] Fact-check API error:", res.status); return null; }
    const data = await res.json();
    const raw = String(data.content?.[0]?.text ?? "").replace(/```json|```/g, "").trim();
    const json = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    return {
      // Drop greeting lines and links that are on file (the model sometimes lists them).
      unsupported_claims: (Array.isArray(json.unsupported_claims) ? json.unsupported_claims.map(String).filter(Boolean) : [])
        .filter((c: string) => !/^\s*(hi|hello|hey|dear)\b[^.!?]{0,30}$/i.test(c))
        .filter((c: string) => { const u = c.match(/https?:\/\/\S+/); return !(u && opts.clientFile.includes(u[0].replace(/[.,)]+$/, "")) && c.trim() === u[0]); }),
      unanswerable_question: typeof json.unanswerable_question === "string" ? json.unanswerable_question.trim() : "",
    };
  } catch (err: any) {
    console.error("[auto-reply] Fact-check failed:", err?.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ─── Self-critique pass ────────────────────────────────────────────────────────

async function callClaudeCritique(
  leadMessage: string,
  draft: string,
  leadEnrichment: string,
  questionsToAnswer: string[],
  workspaceExtras?: string
): Promise<string | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;
  if (!checkRateLimit("claude-sonnet", 30)) return null;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60_000);

  const hasBanList = !!workspaceExtras;
  const systemPrompt = `You are a reply quality reviewer. Read the lead's message and the drafted reply, then score it against ${hasBanList ? "five" : "four"} criteria.

CRITERIA:
1. answered_question: Did the reply directly address every specific question or request in the lead's message? If the lead asked something specific (a question, a request for info, a scheduling preference), it must be answered.
2. genuine_acknowledgment: ONLY applies if the lead's message contained a question or a concern (not a bare yes, agreement, or "sure let's chat"). If so, does the reply open by naming the SPECIFIC question or concern the lead raised, in a way that reads as genuine and could not be pasted onto any other reply? Superficial acknowledgments FAIL: "Great question", "Good question", "Thanks for flagging", "I completely understand", "I hear you", "Totally get it", "Fair point" used on its own, or any generic empathy line. If the lead's message had no question or concern (a plain yes/agreement), mark this true (not applicable).
3. has_personal_hook: Does the reply reference something concrete and specific to this lead or their company — from their message, their company name, their location, or the LEAD CONTEXT block? Generic replies that could go to anyone fail this. Mark false if EITHER: enrichment data was provided in the LEAD CONTEXT block and the reply ignores it entirely, OR the lead's own message states a concrete detail (their location/timezone, a specific instruction on how they want to proceed, a named constraint) and the reply's opener is generic boilerplate that ignores it.
4. clean_opener: Does the reply avoid banned openers? Banned: "Great", "Sounds great", "Thanks for", "Hope this", "I'd love to", "Excited to", "I appreciate", any variation of these as the first word or first sentence. ALSO banned: opening with a formal self-introduction ("I'm [Name], Head of [Title]", "My name is...") or a formal firm description ("We work with a private investment group", "We are a...", "We help..."), even when the lead asked who you are or how you got their info. The reply must answer the lead's actual question first, casually, not lead with a bio or company pitch. Mark false if the opener introduces the sender or the firm before engaging what the lead said.${hasBanList ? `
5. no_banned_phrases: Does the reply avoid all phrases and constructions explicitly listed as banned in the WORKSPACE EXTRAS block in the user message? Check for exact matches and close paraphrases.` : ""}

VERDICT LOGIC:
- "rewrite" if answered_question is false
- "rewrite" if genuine_acknowledgment is false
- "rewrite" if has_personal_hook is false AND a LEAD CONTEXT block was provided with usable data
- "rewrite" if clean_opener is false${hasBanList ? `
- "rewrite" if no_banned_phrases is false` : ""}
- "approved" if all ${hasBanList ? "five" : "four"} pass

If verdict is "rewrite": fix only what failed. Do not change the substance, the Calendly link, the case studies, or the overall structure unless answered_question failed. Keep it tight. End with {SENDER_EMAIL_SIGNATURE}.
If verdict is "approved": reply_body must be an empty string.

OUTPUT — JSON only, no preamble, no fences:
{"answered_question":true,"genuine_acknowledgment":true,"has_personal_hook":true,"clean_opener":true${hasBanList ? `,"no_banned_phrases":true` : ""},"verdict":"approved","reply_body":""}`;

  const extrasBlock = workspaceExtras
    ? `\n\nWORKSPACE EXTRAS — BAN LIST ONLY (do not apply drafting instructions; only check whether banned phrases appear in the draft):\n${workspaceExtras}`
    : "";

  const userMessage = `LEAD'S MESSAGE:
${leadMessage.slice(0, 1000)}

${leadEnrichment ? `${leadEnrichment}\n\n` : ""}${questionsToAnswer.length > 0 ? `SPECIFIC QUESTIONS THAT MUST BE ANSWERED:\n${questionsToAnswer.map(q => `- ${q}`).join("\n")}\n\n` : ""}DRAFT REPLY TO REVIEW:
${draft}${extrasBlock}`;

  let response: Response;
  try {
    response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "prompt-caching-2024-07-31",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 1500,
        system: [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: userMessage }],
      }),
      signal: ctrl.signal,
    });
  } catch (err: any) {
    if (err?.name === "AbortError") console.error("[auto-reply] Critique timed out");
    else console.error("[auto-reply] Critique error:", err?.message);
    return null;
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) { console.error("[auto-reply] Critique API error:", response.status); return null; }

  const data = await response.json();
  const raw = (data.content?.[0]?.text ?? "").replace(/```json|```/g, "").trim();

  try {
    const c = JSON.parse(raw);
    if (c.verdict === "rewrite" && c.reply_body && c.reply_body.replace(/\{SENDER_EMAIL_SIGNATURE\}/gi, "").trim().length > 80) {
      console.log(`[auto-reply] Critique rewrote draft (answered:${c.answered_question} ack:${c.genuine_acknowledgment} hook:${c.has_personal_hook} opener:${c.clean_opener} banned:${c.no_banned_phrases ?? "n/a"})`);
      return c.reply_body as string;
    }
    return null;
  } catch {
    console.error("[auto-reply] Critique parse failed:", raw.slice(0, 200));
    return null;
  }
}

// ─── Pre-filters (zero Claude cost) ───────────────────────────────────────────

/** OOO, bounces, delivery failures, automated notices. */
function isNoActionReply(message: string): boolean {
  if (!message) return false;
  const m = message.toLowerCase();
  return (
    /out of office|on vacation|away from (the )?office|annual leave|maternity leave|parental leave/.test(m) ||
    /auto.?reply|automated (response|reply)|this is an automated/.test(m) ||
    /undeliverable|delivery has failed|delivery failure|bounce|mailer.daemon|postmaster/.test(m) ||
    /do not reply to this (email|message)|please do not reply/.test(m) ||
    /message could not be delivered/.test(m) ||
    /mailinblack|one click to deliver your email|confirm they are human|protected by protect/.test(m) ||
    // Dutch OOO patterns ("not in a position to reply", "back at the office on", "currently absent")
    /niet in de gelegenheid|terug op kantoor|momenteel afwezig|ben (ik )?afwezig|met vakantie/.test(m) ||
    // German OOO patterns ("currently on vacation", "outside the office")
    /derzeit (im )?urlaub|außerhalb des büros|abwesenheitsnotiz/.test(m) ||
    // French OOO patterns ("currently absent", "return to office")
    /actuellement absent(e)?|de retour le|réponse automatique/.test(m) ||
    // Spanish OOO patterns ("currently on vacation", "out of office")
    /actualmente de vacaciones|fuera de la oficina|respuesta automática/.test(m) ||
    // Italian OOO patterns ("currently on leave", "out of office", "automatic reply")
    /\bin ferie\b|\bassente\b|fuori sede|risposta automatica|di ritorno il/.test(m) ||
    // Mailbox-migration / "our email address changed" auto-notices — same category as OOO,
    // a fully automated system notice, never a real human reply. Added 2026-08-17 after the
    // Sodini Bijoux (Italian) incident wasted a #manual-replies slot. Covers EN/IT/FR/DE/ES/NL,
    // matching the language set already covered above for OOO.
    /(our |the )?email address has changed|please update your (contacts?|records)|no longer (monitored|in use|active)|this (mailbox|inbox|email( address)?) (is|has been) (discontinued|deactivated|closed)/.test(m) ||
    /indirizzo e?mail è cambiato|nuovo indirizzo e?mail|non è più (attivo|attiva|utilizzat)/.test(m) ||
    /(notre |l')?adresse e-?mail a changé|nouvelle adresse e-?mail|n'est plus (utilisée?|active?)/.test(m) ||
    /e-?mail-adresse hat sich geändert|neue e-?mail-adresse|wird nicht mehr (verwendet|genutzt)/.test(m) ||
    /(nuestra )?dirección de correo( electrónico)? ha cambiado|nueva dirección de correo|ya no (está en uso|se utiliza)/.test(m) ||
    /e-?mailadres is gewijzigd|nieuw e-?mailadres|wordt niet meer gebruikt/.test(m)
  );
}

/**
 * Bustem (brand-protection / threat-report campaign) detector. Bustem runs on the
 * SAME EmailBison workspace as Larsen Digital / Acceler8rs (`acceler8rs` slug, "Larsen
 * Digital - Lukas" sender account) purely for sending capacity, but is a completely
 * unrelated offer (see clients/bustem.md). resolveClientSlug has no branch for it, so
 * without this check every Bustem reply would silently draft as a Larsen Digital reply
 * (wrong offer, wrong case studies, wrong Calendly link) — a routing gap the client file
 * itself flags as unresolved. Campaign name is NOT reliable (Kasper confirmed 2026-08-12
 * it won't follow a fixed pattern), so this content-sniffs the cold email / reply for
 * Bustem's distinctive language instead. Also checks campaign name in case it ever does
 * contain "bustem". No real Bustem replies exist yet to validate against (campaign had
 * not started receiving replies as of 2026-08-13) — treat as best-effort until confirmed
 * against live traffic.
 */
/**
 * Internal Campaigns sender persona for one thread. Campaign names carry it for the
 * per-person campaigns ("Marketing Agencies (Kasper Accounts)" / "(Lukas Accounts)");
 * otherwise the signature on the cold email we sent, then the sender address.
 */
function resolveInternalSender(campaign: string | null | undefined, coldEmailBody: string | null | undefined, senderEmail: string | null | undefined): "kasper" | "lukas" | null {
  const c = String(campaign ?? "");
  if (/kasper/i.test(c)) return "kasper";
  if (/lukas/i.test(c)) return "lukas";
  const cold = String(coldEmailBody ?? "");
  const kasperSig = /kasper\s+zacho/i.test(cold), lukasSig = /lukas\s+maxen/i.test(cold);
  if (kasperSig && !lukasSig) return "kasper";
  if (lukasSig && !kasperSig) return "lukas";
  const local = String(senderEmail ?? "").toLowerCase().split("@")[0];
  if (/kasper|kzacho/.test(local)) return "kasper";
  if (/lukas/.test(local)) return "lukas";
  return null;
}

/**
 * Kasper's job-search campaign ("Kasper Outreach.", campaign 782). Kasper is the
 * candidate pitching himself as an in-house cold email hire, NOT the agency selling a
 * service. 2026-12-01: Raza (CDD Services) asked about pay/exclusivity and the drafter
 * pitched "done-for-you, pay per meeting, we work with multiple clients". The reply's
 * campaign field is often blank, so the cold email copy and subject are checked too.
 */
function isKasperJobSearchThread(workspaceSlug: string, campaign: string | null | undefined, subject: string | null | undefined, coldEmailBody: string | null | undefined): boolean {
  if (workspaceSlug !== "internal-campaigns") return false;
  if (/^\s*kasper outreach\b/i.test(String(campaign ?? ""))) return true;
  if (/\b(outbound hire|cold email in-house)\b/i.test(String(subject ?? ""))) return true;
  const cold = String(coldEmailBody ?? "");
  return /closing the agency/i.test(cold) || /full[- ]time for one company/i.test(cold) || /brought it in-house/i.test(cold);
}

/** Lead asks about pay/terms on a job-search thread: only Kasper can answer. */
function asksAboutJobTerms(text: string): boolean {
  return /\b(pay|paid|salary|compensation|comp\b|rate|rates|hourly|per hour|equity|benefits|full[- ]time|part[- ]time|contract(?:or)?|start date|when (?:could|can) you start|remote|relocat\w*|on[- ]?site|hours|references?)\b/i.test(text);
}

/**
 * Internal "Ecom partner" campaigns (3PL | Ecom | US, Bookkeeping | Ecom, Staffing &
 * Recruiting | Ecom, Fractional CFO | Ecom, launched 2026-11-09). Every campaign runs
 * two kinds of first email (Kasper, 2026-11-11):
 *  - "client_lead": names a specific potential client ("An ecommerce brand we work with
 *    does about 1,000 orders a month and plans to switch...", "An ecommerce marketing
 *    agency we partner with is looking for a new 3PL..."). The lead should feel the call
 *    is about that potential client.
 *  - "pay_per_meeting": plainly offers to book them meetings with ecom brands, pay per meeting.
 * Variant is read from the FIRST email we sent in the thread (what the lead opened on).
 */
function isInternalEcomPartnerCampaign(workspaceSlug: string, campaign: string | null | undefined): boolean {
  return workspaceSlug === "internal-campaigns" && /\|\s*ecom\b/i.test(String(campaign ?? ""));
}

function resolveInternalEcomVariant(coldEmailBody: string | null | undefined): "client_lead" | "pay_per_meeting" | null {
  const cold = String(coldEmailBody ?? "");
  if (!cold.trim()) return null;
  if (/\b(?:brand|agency|client|company)\s+we\s+(?:work|partner)\s+with\b/i.test(cold) || /\bplans? to switch\b/i.test(cold) || /\bis looking for a (?:new )?[\w\s&-]{0,30}\bpartner\b/i.test(cold)) return "client_lead";
  return "pay_per_meeting";
}

function isBustemReply(campaign: string | null | undefined, subject: string, message: string, coldEmailBody?: string | null): boolean {
  const text = `${campaign ?? ""}\n${subject ?? ""}\n${message ?? ""}\n${coldEmailBody ?? ""}`.toLowerCase();
  return (
    /\bbustem\b/.test(text) ||
    /threat report/.test(text) ||
    /clone shopify stor/.test(text) ||
    /fake amazon listing/.test(text) ||
    /head of partnerships/.test(text) ||
    /app\.iclosed\.io\/e\/bustem/.test(text)
  );
}

/**
 * MP Consulting detector. MP Consulting runs on the SAME EmailBison workspace as
 * AEO Consulting / Austin Heaton (`ah-consulting` slug) purely because those sender
 * accounts have warmed-up capacity, not because it's an AEO Consulting offer (see
 * clients/mp-consulting.md). The outreach is sent under the "Austin Heaton" sender
 * identity/copy, but the booking link and the person who actually takes the call
 * (Maddie) are MP Consulting's, not Austin's, and the offer itself (optometry-practice
 * digital marketing) is completely unrelated to AEO. resolveClientSlug has no branch
 * for this, so without this check every MP Consulting reply would silently draft as
 * an AEO Consulting reply (wrong offer, wrong booking link, wrong call-taker).
 * Campaign name is checked as a secondary signal; content-sniffing the cold email /
 * reply for MP Consulting's distinctive language is the primary signal since campaign
 * naming on this account has not been confirmed reliable (see isBustemReply for the
 * same caution on acceler8rs). Onboarded 2026-09-23.
 */
function isMPConsultingReply(campaign: string | null | undefined, subject: string, message: string, coldEmailBody?: string | null): boolean {
  const text = `${campaign ?? ""}\n${subject ?? ""}\n${message ?? ""}\n${coldEmailBody ?? ""}`.toLowerCase();
  return (
    /\bmp consulting\b/.test(text) ||
    /independent optometry practices/.test(text) ||
    /mpc-maddie/.test(text) ||
    /mackenzie poteat/.test(text)
  );
}

/**
 * Conservative bulk-newsletter detector. Only matches mail carrying unambiguous
 * mass-send markers (List-Unsubscribe style footers, "view in browser", "manage
 * preferences", "Issue #N", explicit "Newsletter" subjects). Deliberately does
 * NOT match M&A deal-flow teasers ("Available for Acquisition", "Investment
 * Opportunity"): those can be real inbound deal flow for PE-buyer workspaces and
 * must stay in the queue.
 */
function isBulkNewsletter(subject: string, message: string): boolean {
  const s = (subject || "").toLowerCase();
  const m = (message || "").toLowerCase();
  const text = `${s}\n${m}`;
  return (
    /view (this )?(email|message|newsletter)?\s*(in|online in) (your )?(web ?)?browser/.test(text) ||
    /view (it |this )?online/.test(text) ||
    (/unsubscribe/.test(text) && /(manage|update|change|edit) (your )?(email |communication )?(preferences|subscription|settings)/.test(text)) ||
    /you('?re| are) receiving this (email|message)\s+because/.test(text) ||
    /to stop receiving (these )?(emails|messages|updates)/.test(text) ||
    /no longer wish to receive/.test(text) ||
    /\bissue\s*#\s*\d+/.test(s) ||
    /\bnewsletter\b/.test(s)
  );
}

/**
 * Deterministic backstop for the MANUAL BOOKING TRIGGER RULE (system prompt), used by
 * every fully-automated client (see FULLY_AUTOMATED_WORKSPACES) — none of them have a
 * human review step for interested/needs_info replies, so this catches the clearest,
 * lowest-false-positive scheduling-intent phrases even if Claude's classification misses
 * one, exactly like the banned-case-study and Dealgen backstops below catch drafting
 * mistakes after the fact. Deliberately does NOT try to regex-match day names or "2pm
 * Thursday" style specific times, too noisy (a lead can mention "Tuesday" for unrelated
 * reasons), that nuance is left to Claude, this only catches the unambiguous direct
 * scheduling asks. Originally Larsen-only (2026-08-13), extended to ACT Capital, GN
 * Motion, and Bustem 2026-08-17.
 */
function hasSchedulingTrigger(message: string): boolean {
  if (!message) return false;
  const m = message.toLowerCase();
  // If the lead states they ALREADY booked/picked a time themselves (self-service via the
  // booking link we sent), that is a confirmation, not a request for us to schedule them —
  // never force manual for this, even if scheduling words appear elsewhere in the same
  // message. Found via the Rebecca/epigenics.de incident (2026-08-13): "let's hop on a
  // call... I picked a slot for early september" was wrongly forced to manual by this
  // backstop despite Claude correctly classifying it as a confirmation to auto-send.
  const alreadyBooked =
    /\b(already )?(picked|grabbed|booked|selected|chose|scheduled)\b[^.!?]{0,25}\b(slot|time|date|spot|call|meeting)\b/.test(m) ||
    /booked (it|a (slot|time|call|meeting))/.test(m) ||
    /on your calendar/.test(m);
  if (alreadyBooked) return false;
  return (
    /let'?s (chat|talk|jump on a call|hop on a call|get on a call)/.test(m) ||
    // "let's have a chat/call", "let's set up a call", "when works for you?" (Kerry Tibor, ACT 2026-11-30)
    /let'?s (have|set up|schedule|book|do|grab) (a |an )?(quick |short )?(chat|call|talk|conversation|meeting|time)/.test(m) ||
    /when (works|is good|suits) (for )?you/.test(m) ||
    /when (are you|r u|would you be) (available|free)/.test(m) ||
    /what'?s your availability/.test(m) ||
    /(can|could) we (set up|schedule|book|get on|jump on|hop on) a (call|chat|time)/.test(m) ||
    /are you free\b/.test(m) ||
    /let me know a good time/.test(m) ||
    /let me know when (works|you'?re free|you'?re available)/.test(m) ||
    /(call|phone) me\b/.test(m) ||
    /give me a call/.test(m) ||
    // "open to a conversation/call/chat/connecting" etc — a general willingness signal,
    // same category as "happy to chat" but phrased passively enough that Claude missed it
    // once (the Zollipops/Tom Morse incident, 2026-08-17: "Open to having a conversation"
    // auto-sent live-pulled times instead of routing to manual).
    /(open|keen|willing|happy|glad) to (have |having )?(a )?(conversation|call|chat|talk|connect)/.test(m)
  );
}

const SCHEDULING_LINK_RE = /https?:\/\/(?:[a-z0-9-]+\.)*(?:calendly\.com|cal\.com|meetings\.hubspot\.com|chilipiper\.com|acuityscheduling\.com|savvycal\.com|app\.reclaim\.ai|scheduler\.zoom\.us)\/[^\s)>\]"']+/gi;

function normalizeLink(url: string): string {
  return url.toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "").split("?")[0];
}

/**
 * Detects a scheduling-service link (Calendly, Cal.com, HubSpot Meetings, Acuity,
 * SavvyCal, etc.) in the lead's own reply text that is NOT one of our own booking
 * links. A lead handing over their own calendar and asking us to book time on it is
 * functionally the same as naming a specific day/time, there is nothing for the AI
 * to send, a human needs to actually place the booking (Merv/medialister.com, AH
 * Consulting, 2026-09-10: "Book 15 minutes directly in my calendar [their Calendly
 * link]" was missed by hasSchedulingTrigger and the standard-client CALENDLY AND
 * AVAILABILITY rule, both of which only looked for a stated day/time). ourLinksText
 * is the REPLY QUICK REFERENCE block (or any text containing our own booking links)
 * so a lead pasting OUR link back does not false-positive.
 */
function hasLeadSharedBookingLink(message: string, ourLinksText?: string): boolean {
  if (!message) return false;
  const found = message.match(SCHEDULING_LINK_RE) ?? [];
  if (found.length === 0) return false;
  const ours = new Set((ourLinksText ?? "").match(SCHEDULING_LINK_RE)?.map(normalizeLink) ?? []);
  return found.some(link => !ours.has(normalizeLink(link)));
}

/**
 * Per-workspace hard suppression rules. A reply matching one of these is silently
 * closed (status='read') before it can be forwarded, auto-sent, or routed to
 * #reply-approval / #manual-replies. Deterministic and zero Claude cost.
 *
 * Added 2026-07-03 on request:
 *   - Statera Capital: EmailBison "You got N new message(s)" notification stubs.
 *   - GN Motion: any reply mentioning Peter Gerasimov (in any field).
 *
 * Returns a skip-reason string when the reply should be suppressed, else null.
 */
function workspaceSuppressionReason(
  workspaceSlug: string,
  reply: Record<string, any>,
  messageText: string
): string | null {
  const subject = (reply.subject ?? "").toString();

  if (workspaceSlug === "statera-capital") {
    // "You got 1 new message", "You've got 2 new messages", "You have 1 new message", etc.
    if (/you(?:'ve| have)?\s*(?:got\s+)?\d+\s+new messages?/i.test(`${subject}\n${messageText}`)) {
      return "statera_new_message_notification";
    }
    // Piers Dunhill campaign (2026-07-09): the @dunhillventures.io persona inbox
    // (pd@, danielle@, jason@) is pure noise (LinkedIn, newsletters, spam). Suppress
    // every reply on that persona so none of it reaches reply-approval / manual-replies.
    const sender = (reply.sender_email ?? "").toString().toLowerCase();
    if (sender.endsWith("@dunhillventures.io") || /@dunhillventures\.io\b/.test(`${subject}\n${messageText}`.toLowerCase())) {
      return "statera_piers_dunhill";
    }
  }

  if (workspaceSlug === "gn-motion") {
    const raw = [reply.lead_name, reply.lead_email, reply.lead_company, subject, messageText]
      .filter(Boolean)
      .join("\n")
      .toLowerCase();
    // Normalise separators so email/handle forms (peter.gerasimov@, peter_gerasimov,
    // petergerasimov) match the name too, not just the spaced "Peter Gerasimov".
    const normalized = raw.replace(/[^a-z0-9]+/g, " ");
    // Suppress anything Peter (peter@gnmotion.co) is engaged with — as sender, CC, or
    // mentioned anywhere in the thread — plus the original Peter Gerasimov name match.
    // Added peter@gnmotion.co 2026-07-09 on request: his threads were flooding the chats.
    if (normalized.includes("peter gerasimov") || raw.includes("petergerasimov") || raw.includes("peter@gnmotion.co")) {
      return "gn_motion_peter";
    }
  }

  return null;
}

/**
 * Scans the message for email addresses that differ from the lead on record.
 * Returns a warning string if a different sender is detected.
 */
function detectAlternateSender(message: string, leadEmail: string): string | null {
  if (!message || !leadEmail) return null;
  const emailRegex = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g;
  const found = [...new Set((message.match(emailRegex) ?? []).map(e => e.toLowerCase()))];
  const leadNorm = leadEmail.toLowerCase();
  const others = found.filter(e =>
    e !== leadNorm &&
    !e.startsWith("noreply") && !e.startsWith("no-reply") &&
    !e.startsWith("donotreply") && !e.includes("mailer-daemon") &&
    !e.includes("postmaster")
  );
  if (others.length === 0) return null;
  // Only check the new reply body (before the quote trail). Emails that appear
  // only in the quoted section are from previous exchanges — flagging those would
  // produce false positives pointing to our own sender address or forwarded context.
  const bodyBeforeQuote = message.split(/\n[-]{3,}|\nOn .+ wrote:/)[0] ?? "";
  const inBody = others.filter(e => bodyBeforeQuote.toLowerCase().includes(e));
  if (inBody.length === 0) return null; // no alternate email in the new reply — skip
  return `RECIPIENT DETECTION: The reply contains email address(es) differing from the lead on record (${leadEmail}). Possible alternate sender(s): ${inBody.join(", ")}. Check whether to set recipient_email.`;
}

// ─── Claude API call (with prompt caching) ────────────────────────────────────

async function callClaude(systemPrompt: string, userMessage: string): Promise<AutoReplyResult | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;

  // Safety valve: cap at 30 Sonnet calls per 60-second window across both processors.
  // Should never trigger under normal volume. If it does, a backlog spike or loop is burning tokens.
  if (!checkRateLimit("claude-sonnet", 30)) {
    console.warn("[auto-reply] Rate limit reached (30 calls/min) — skipping Claude call this cycle");
    return null;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90_000);

  let response: Response;
  try {
    response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "prompt-caching-2024-07-31",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: CLAUDE_MAX_TOKENS,
        system: [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: userMessage }],
      }),
      signal: controller.signal,
    });
  } catch (err: any) {
    if (err?.name === "AbortError") console.error("[auto-reply] Claude timed out after 90s");
    else console.error("[auto-reply] Claude fetch error:", err?.message);
    return null;
  } finally {
    clearTimeout(timeout);
  }

  if (!response.ok) {
    console.error("[auto-reply] Claude API error:", response.status, await response.text());
    return null;
  }

  const data = await response.json();
  const raw = sanitizeJsonControlChars(
    (data.content?.[0]?.text ?? "").replace(/```json|```/g, "").trim()
  );

  // Tolerant parse
  try { return JSON.parse(raw) as AutoReplyResult; }
  catch {
    const firstBrace = raw.indexOf("{");
    const lastBrace = raw.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try { return JSON.parse(raw.slice(firstBrace, lastBrace + 1)) as AutoReplyResult; }
      catch { /* fall through */ }
    }
    console.error("[auto-reply] Failed to parse Claude response:", raw.slice(0, 300));
    return null;
  }
}

// ─── EmailBison send ───────────────────────────────────────────────────────────

async function sendToEmailBison(reply: Record<string, any>, body: string, ccEmails?: string[]): Promise<boolean> {
  const { email_bison_instance_url: url, email_bison_api_key: key, email_bison_reply_id: ebId, sender_email_id: senderId } = reply;
  if (!url || !key || !ebId || !senderId) {
    console.error("[auto-reply] Missing EmailBison fields for reply", reply.id);
    return false;
  }

  // Hard send-time guards: never reply if WE already spoke last in this thread, and never
  // send a message identical to one we already sent this lead. Together they block any
  // double-send regardless of how we got here (stale run, re-processed row, late
  // approval). Follow-ups do not use this path, so their intended sends are unaffected.
  // See lib/reply-send-guard.ts (Justin/SuperBonsai, 2026-07-24).
  if (await weSpokeLast(url, key, reply.lead_email)) {
    console.warn(`[auto-reply] Blocked reply to ${reply.lead_email}: we already sent the last message in this thread (reply ${reply.id}).`);
    return false;
  }
  if (await alreadySentBody(reply.lead_email, body)) {
    console.warn(`[auto-reply] Blocked reply to ${reply.lead_email}: identical message already sent to this lead (reply ${reply.id}).`);
    return false;
  }

  // Per-campaign sign-off override (e.g. Cheap Assist "AE - Outreach" signs as Agency
  // Evolution). null = override applies but sender name unresolved, never send then.
  const signed = await applyCampaignSignoff(body, reply, url, key);
  if (signed === null) return false;
  body = signed;

  const recipientEmail = reply.preferred_recipient_email ?? reply.lead_email;
  const recipientName = reply.preferred_recipient_name ?? reply.lead_name ?? null;

  const linkify = (t: string) => t
    .replace(/<((?:https?|mailto):[^|>\s]+)\|[^>]*>/g, "$1")
    .replace(/<((?:https?|mailto):[^|>\s]+)>/g, "$1")
    .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>');
  const htmlBody = body.split("\n\n")
    .map(p => `<p style="margin:0 0 16px 0;">${linkify(p.replace(/\n/g, "<br>"))}</p>`)
    .join("");

  const ccList = (ccEmails ?? [])
    .filter(e => typeof e === "string" && e.includes("@") && e.toLowerCase() !== recipientEmail.toLowerCase())
    .map(email_address => ({ name: null, email_address }));

  const payload: Record<string, unknown> = {
    message: htmlBody,
    sender_email_id: senderId,
    to_emails: [{ name: recipientName, email_address: recipientEmail }],
    inject_previous_email_body: true,
    content_type: "html",
  };
  if (ccList.length > 0) payload.cc_emails = ccList;

  const ebCtrl = new AbortController();
  const ebTimer = setTimeout(() => ebCtrl.abort(), 30_000);
  let res: Response;
  try {
    res = await fetch(`${url}/api/replies/${ebId}/reply`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${key}`, "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify(payload),
      signal: ebCtrl.signal,
    });
  } catch (err: any) {
    if (err?.name === "AbortError") console.error("[auto-reply] EmailBison send timed out after 30s for reply", reply.id);
    else console.error("[auto-reply] EmailBison send error:", err?.message);
    return false;
  } finally {
    clearTimeout(ebTimer);
  }

  if (!res.ok) {
    console.error("[auto-reply] EmailBison error:", res.status, await res.text());
    return false;
  }
  return true;
}

// ─── Forward to client ─────────────────────────────────────────────────────────

async function forwardToClient(reply: Record<string, any>, forwardTo: string, ccEmails: string | null): Promise<boolean> {
  const { email_bison_instance_url: url, email_bison_api_key: key, email_bison_reply_id: ebId, sender_email_id: senderId } = reply;
  if (!url || !key || !ebId || !senderId) return false;

  // Web UI deep link needs the EB *UUID* (email_bison_id), not the numeric ebId used above
  // for the send API — that numeric id 404s in the inbox route.
  const ebLink = `${url}/inbox/replies/${reply.email_bison_id}`;
  const leadLine = [reply.lead_name, reply.lead_company].filter(Boolean).join(" at ") || reply.lead_email;
  const body = `FYI, new inbound reply from ${leadLine}.\n\nOpen in EmailBison to read the full thread and respond.\n\n${ebLink}`;
  const linkify = (t: string) => t
    .replace(/<((?:https?|mailto):[^|>\s]+)\|[^>]*>/g, "$1")
    .replace(/<((?:https?|mailto):[^|>\s]+)>/g, "$1")
    .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>');
  const htmlBody = body.split("\n\n").map(p => `<p style="margin:0 0 16px 0;">${linkify(p.replace(/\n/g, "<br>"))}</p>`).join("");

  const ccList = (ccEmails ?? "").split(",").map(e => e.trim()).filter(Boolean).map(email_address => ({ name: null, email_address }));
  const payload: Record<string, unknown> = {
    message: htmlBody, sender_email_id: senderId,
    to_emails: [{ name: null, email_address: forwardTo }],
    inject_previous_email_body: true, content_type: "html",
  };
  if (ccList.length > 0) payload.bcc_emails = ccList;

  const fwdCtrl = new AbortController();
  const fwdTimer = setTimeout(() => fwdCtrl.abort(), 30_000);
  try {
    const res = await fetch(`${url}/api/replies/${ebId}/reply`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${key}`, "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify(payload),
      signal: fwdCtrl.signal,
    });
    return res.ok;
  } catch (err: any) {
    if (err?.name === "AbortError") console.error("[auto-reply] EmailBison forward timed out after 30s");
    else console.error("[auto-reply] EmailBison forward error:", err?.message);
    return false;
  } finally {
    clearTimeout(fwdTimer);
  }
}

// ─── Slack helpers ─────────────────────────────────────────────────────────────

// Workspaces that must NEVER surface a card in #manual-replies or #reply-approval.
// Hahnbeck is client-handled (forward-only): every reply is forwarded to their own
// inbox, so nothing about it should ever appear in our Slack channels (2026-07-12).
const SILENT_SLACK_WORKSPACES = new Set(["hahnbeck"]);

async function postManual(workspaceSlug: string, replyId: string | null, payload: { blocks: object[]; text: string }): Promise<void> {
  if (SILENT_SLACK_WORKSPACES.has(workspaceSlug)) return; // never post Hahnbeck to Slack
  // Per-workspace override routes manual-replies to the same channel as that workspace's
  // approval cards (e.g. Sonaro's #reply-management). NULL override → global #manual-replies.
  const overrideChannel = await approvalChannelFor(workspaceSlug);
  const channel = overrideChannel === REPLY_APPROVAL_CHANNEL ? MANUAL_REPLIES_CHANNEL : overrideChannel;
  const ts = await postToSlackShared({ channel, ...payload });
  // Track where this card landed so it can be auto-closed later if the lead ends up
  // booking through another path before a human acts on it. See lib/manual-card.ts.
  if (replyId && ts) await recordManualCard(replyId, channel, ts);
}

function buildCard(header: string, workspaceSlug: string, reply: Record<string, any>, instanceUrl: string, extra?: { reason?: string; intent?: string; sendingTo?: string }): object[] {
  // Needs the EB UUID (email_bison_id) — email_bison_reply_id is a different, numeric
  // EB id that looks plausible but 404s in the inbox route.
  const ebLink = reply.email_bison_id && instanceUrl ? `${instanceUrl}/inbox/replies/${reply.email_bison_id}` : null;
  const leadLine = [reply.lead_name, reply.lead_email].filter(Boolean).join(", ");
  const blocks: object[] = [
    { type: "header", text: { type: "plain_text", text: header, emoji: true } },
    { type: "section", fields: [
      { type: "mrkdwn", text: `*Client:*\n${slugToNameShared(workspaceSlug)}` },
      { type: "mrkdwn", text: `*Campaign:*\n${reply.campaign ?? "unknown"}` },
    ]},
    { type: "section", text: { type: "mrkdwn", text: `*Lead:* ${extra?.sendingTo ?? leadLine}${extra?.intent ? `\n*Intent:* ${extra.intent}` : ""}` } },
    { type: "section", text: { type: "mrkdwn", text: `*Subject:* ${reply.subject ?? "(no subject)"}` } },
  ];
  if (reply.message) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: `*Lead's reply:*\n${quoteForSlack(reply.message, 600)}` } });
  }
  if (extra?.reason) blocks.push({ type: "section", text: { type: "mrkdwn", text: `*Reason:*\n${extra.reason}` } });
  if (ebLink) blocks.push({ type: "section", text: { type: "mrkdwn", text: `<${ebLink}|Open in EmailBison>` } });
  return blocks;
}

async function postApprovalCard(opts: {
  workspaceSlug: string; reply: Record<string, any>; instanceUrl: string; result: AutoReplyResult;
}): Promise<string | null> {
  const { workspaceSlug, reply, instanceUrl, result } = opts;
  // Needs the EB UUID (email_bison_id) — email_bison_reply_id is a different, numeric
  // EB id that looks plausible but 404s in the inbox route.
  const ebLink = reply.email_bison_id && instanceUrl ? `${instanceUrl}/inbox/replies/${reply.email_bison_id}` : null;
  const leadLine = [reply.lead_name, reply.lead_email].filter(Boolean).join(", ");

  // Prefer Claude's explicit override, fall back to the webhook-detected one.
  const effectiveRecipientEmail = result.recipient_email ?? reply.preferred_recipient_email ?? null;
  const effectiveRecipientName  = result.recipient_name  ?? reply.preferred_recipient_name  ?? null;
  const recipientOverride = effectiveRecipientEmail && effectiveRecipientEmail !== reply.lead_email;
  const sendingToLine = recipientOverride
    ? `:warning: *Sending to:* ${effectiveRecipientName ?? ""} <${effectiveRecipientEmail}> _(differs from lead: ${reply.lead_email})_`
    : `*Sending to:* ${leadLine}`;

  const ccLine = (result.cc_emails && result.cc_emails.length > 0)
    ? `\n*CC:* ${result.cc_emails.join(", ")} _(set by automation, verify before send)_`
    : "";

  const blocks: object[] = [
    { type: "header", text: { type: "plain_text", text: "Auto-reply draft, needs review", emoji: true } },
    { type: "section", fields: [
      { type: "mrkdwn", text: `*Client:*\n${slugToNameShared(workspaceSlug)}` },
      { type: "mrkdwn", text: `*Campaign:*\n${reply.campaign ?? "unknown"}${result.variant_label ? `\n_Version: ${result.variant_label}_` : ""}` },
    ]},
    { type: "section", text: { type: "mrkdwn", text: `${sendingToLine}${ccLine}\n*Intent:* ${result.intent}  ·  *FU:* ${result.fu_sequence_type}` } },
    { type: "section", text: { type: "mrkdwn", text: `*Subject:* ${reply.subject ?? "(no subject)"}` } },
    { type: "section", text: { type: "mrkdwn", text: `*Lead's reply:*\n${quoteForSlack(reply.message ?? "", 600)}` } },
    { type: "section", text: { type: "mrkdwn", text: `*Drafted reply:*\n${quoteForSlack(result.reply_body ?? "", 2500)}` } },
  ];
  if (result.manual_reason) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: `:warning: *Note:* ${result.manual_reason}` } });
  }
  if (result.needs_review && result.review_reason) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: `:mag: *Why this needs review:* ${result.review_reason}` } });
  }
  if (ebLink) blocks.push({ type: "section", text: { type: "mrkdwn", text: `<${ebLink}|Open in EmailBison>` } });
  blocks.push(approvalFooterBlock());

  return postToSlackShared({
    channel: await approvalChannelFor(workspaceSlug),
    text: `Auto-reply draft, ${workspaceSlug}, ${reply.lead_name}`,
    blocks,
  });
}

// ─── FU record ────────────────────────────────────────────────────────────────

async function createFuRecord(replyId: string, workspaceSlug: string, reply: Record<string, any>, fuType: "full" | "abbreviated" | "none", meetingBooked: boolean, unsubscribed: boolean): Promise<void> {
  if (fuType === "none" || meetingBooked || unsubscribed) return;
  const totalEmails = fuType === "abbreviated" ? 2 : 6;
  const fuId = `fu-${replyId}-${Date.now()}`;
  // FU sequence paused 2026-05-14. Row is still created for audit/re-enablement,
  // but next_fu_due is NULL so the processor cannot pick it up.
  await pool.query(
    `INSERT INTO follow_ups (id, reply_id, workspace_slug, lead_name, lead_email, first_replied_at, fu_step, total_emails, fu_sequence_type, meeting_booked, next_fu_due)
     SELECT $1,$2,$3,$4,$5,NOW(),0,$6,$7,FALSE,NULL
     WHERE NOT EXISTS (SELECT 1 FROM follow_ups WHERE reply_id = $2)`,
    [fuId, replyId, workspaceSlug, reply.lead_name, reply.lead_email, totalEmails, fuType]
  );
}

// ─── Main processor ───────────────────────────────────────────────────────────

export async function processAutoReply(replyId: string, workspaceSlug: string): Promise<void> {
  if (process.env.AUTO_REPLY_PAUSED === "true") {
    console.log(`[auto-reply] PAUSED — skipping ${replyId}`);
    return;
  }
  try {
    await processAutoReplyImpl(replyId, workspaceSlug);
  } catch (err: any) {
    console.error(`[auto-reply] CRASH for ${replyId} (${workspaceSlug}):`, err);
    try { await pool.query(`UPDATE replies SET status = 'errored' WHERE id = $1`, [replyId]); } catch { /* ignore */ }
    if (isOffboardedWorkspace(workspaceSlug)) return; // no Slack crash card for offboarded clients
    try {
      const r = await pool.query(`SELECT r.lead_name, r.lead_email, r.subject, r.message, r.campaign, w.email_bison_instance_url FROM replies r LEFT JOIN workspaces w ON w.slug = r.workspace_slug WHERE r.id = $1`, [replyId]);
      const reply = r.rows[0] ?? {};
      await postManual(workspaceSlug, replyId, {
        text: `Auto-reply crashed, ${workspaceSlug} / ${reply.lead_name ?? replyId}`,
        blocks: buildCard("Auto-reply processor crashed", workspaceSlug, { id: replyId, ...reply }, reply.email_bison_instance_url ?? "", {
          reason: `${((err?.message ?? String(err)) || "unknown").slice(0, 400)}\n\nTo re-queue: UPDATE replies SET status='new' WHERE id='${replyId}'`,
        }),
      });
    } catch { /* ignore */ }
  }
}

async function processAutoReplyImpl(replyId: string, workspaceSlug: string): Promise<void> {
  // Skip workspaces that handle their own replies
  if (SKIP_WORKSPACES.has(workspaceSlug)) {
    await pool.query(`UPDATE replies SET status = 'read', auto_reply_processed_at = NOW() WHERE id = $1 AND status IN ('new','read')`, [replyId]);
    return;
  }

  // Offboarded clients (lib/offboarded-workspaces.ts): store only, never draft, send or
  // post to Slack. MP Consulting stragglers on Austin's old workspaces still pass through.
  if (isOffboardedWorkspace(workspaceSlug)) {
    const row = await pool.query(`SELECT campaign, subject, message, thread_context::text AS thread FROM replies WHERE id = $1`, [replyId]);
    const r = row.rows[0] ?? {};
    if (isSilencedReply(workspaceSlug, r.campaign, r.subject, r.message, r.thread)) {
      await pool.query(`UPDATE replies SET status = 'read', auto_reply_processed_at = NOW() WHERE id = $1 AND status IN ('new','read')`, [replyId]);
      console.log(`[auto-reply] offboarded workspace ${workspaceSlug}, silenced ${replyId}`);
      return;
    }
  }

  // Atomic claim. Filter on status only — the dashboard's /api/analyze also writes
  // ai_analysis when a human opens a reply during the 2-min hold, so requiring
  // ai_analysis IS NULL would silently skip those rows and strand them at status='new'.
  const claim = await pool.query(`UPDATE replies SET status = 'processing', processing_started_at = NOW() WHERE id = $1 AND status IN ('new','read') RETURNING *`, [replyId]);
  if (claim.rows.length === 0) return;
  const reply = claim.rows[0];

  // 2-minute hold: gives time for a superseding reply from the same lead to arrive
  // before we burn Claude tokens drafting against a stale message. The /run endpoint
  // sleeps until this window passes before calling processAutoReply, so under normal
  // operation this check passes on the first try.
  const ageMs = Date.now() - new Date(reply.received_at).getTime();
  if (ageMs < 2 * 60 * 1000) {
    await pool.query(`UPDATE replies SET status = 'new' WHERE id = $1`, [replyId]);
    return;
  }

  // Superseded check: if a newer reply from same lead is queued, skip this one.
  // Guard on non-empty lead_email — a null/empty email would match all empty-email replies.
  if (reply.lead_email) {
    const newer = await pool.query(
      `SELECT id FROM replies WHERE workspace_slug=$1 AND lead_email=$2 AND id!=$3 AND status='new' AND received_at>$4 LIMIT 1`,
      [workspaceSlug, reply.lead_email, replyId, reply.received_at]
    );
    if (newer.rows.length > 0) {
      await pool.query(`UPDATE replies SET status = 'read', auto_reply_processed_at = NOW() WHERE id = $1`, [replyId]);
      return;
    }
  }

  // Workspace + credentials
  const wsResult = await pool.query(
    `SELECT email_bison_api_key, email_bison_instance_url, auto_reply_approval_mode, forward_replies_to_email, forward_cc_emails FROM workspaces WHERE slug = $1`,
    [workspaceSlug]
  );
  if (wsResult.rows.length === 0) {
    console.error("[auto-reply] Workspace not found in DB:", workspaceSlug);
    await pool.query(`UPDATE replies SET status = 'awaiting_manual', ai_analysis = $1, ai_analyzed_at = NOW() WHERE id = $2`,
      [JSON.stringify({ skipped_reason: "workspace_not_found", workspace_slug: workspaceSlug }), replyId]);
    await postManual(workspaceSlug, replyId, {
      text: `Workspace "${workspaceSlug}" not found in DB — reply cannot be auto-processed`,
      blocks: buildCard("Workspace config missing — needs manual reply", workspaceSlug, reply, "", {
        reason: `No row in the workspaces table for slug "${workspaceSlug}". This is a setup/config problem, not a normal lead issue — check the workspaces table before replying.`,
      }),
    });
    return;
  }
  const workspace = wsResult.rows[0];
  const replyWithCreds = { ...reply, ...workspace };

  // ── Pre-filter 0: Empty message ──────────────────────────────────────────────
  const messageText = (reply.message ?? "").trim();
  if (!messageText) {
    await pool.query(`UPDATE replies SET status = 'read', ai_analysis = $1, ai_analyzed_at = NOW(), auto_reply_processed_at = NOW() WHERE id = $2`,
      [JSON.stringify({ intent: "no_action", skipped_reason: "empty_message" }), replyId]);
    return;
  }

  // ── Pre-filter 1: OOO / bounce / spam ────────────────────────────────────────
  // Run BEFORE forwarding so we don't forward bounces/OOO to clients.
  if (isNoActionReply(messageText)) {
    await pool.query(`UPDATE replies SET status = 'read', ai_analysis = $1, ai_analyzed_at = NOW(), auto_reply_processed_at = NOW() WHERE id = $2`,
      [JSON.stringify({ intent: "no_action", skipped_reason: "OOO/bounce/spam" }), replyId]);
    return;
  }

  // ── Pre-filter 1b: bulk newsletters ──────────────────────────────────────────
  // Conservative: only clear mass-send markers (see isBulkNewsletter). M&A
  // deal-flow teasers are intentionally left in the queue.
  if (isBulkNewsletter(reply.subject ?? "", messageText)) {
    await pool.query(`UPDATE replies SET status = 'read', ai_analysis = $1, ai_analyzed_at = NOW(), auto_reply_processed_at = NOW() WHERE id = $2`,
      [JSON.stringify({ intent: "no_action", skipped_reason: "bulk_newsletter" }), replyId]);
    return;
  }

  // ── Pre-filter 1c: Per-workspace hard suppression ────────────────────────────
  // Client-specific stubs/contacts that must never reach forwarding, reply-approval,
  // or manual-replies (Statera "N new messages" notifications; GN Motion Peter
  // Gerasimov). Runs before forwarding so these are never surfaced anywhere.
  {
    const suppressReason = workspaceSuppressionReason(workspaceSlug, reply, messageText);
    if (suppressReason) {
      await pool.query(`UPDATE replies SET status = 'read', ai_analysis = $1, ai_analyzed_at = NOW(), auto_reply_processed_at = NOW() WHERE id = $2`,
        [JSON.stringify({ intent: "no_action", skipped_reason: suppressReason }), replyId]);
      return;
    }
  }

  // ── Pre-filter 1c-2: header-based suppression (Peter / Piers involved anywhere) ─
  // workspaceSuppressionReason only sees the body/fields, but the suppressed contact
  // often shows up ONLY in the email HEADERS (from/to/cc), never the body:
  //   - GN Motion: peter@gnmotion.co as CC (2026-07-12) or sender (Zalina, 2026-07-14).
  //   - Statera: the Piers Dunhill persona (@dunhillventures.io) CC'd on a Teams-invite
  //     thread where OUR sender_email is a different persona (Proximo, 2026-07-22).
  // Fetch all participant addresses (from + to + cc) and suppress if the contact is
  // anywhere among them. Only fires for the two affected workspaces.
  if (workspaceSlug === "gn-motion" || workspaceSlug === "statera-capital") {
    const addrs = await fetchReplyAllAddresses(workspace.email_bison_instance_url ?? "", workspace.email_bison_api_key ?? "", reply.email_bison_reply_id ?? null);
    const hit =
      (workspaceSlug === "gn-motion" && addrs.includes("peter@gnmotion.co")) ? "gn_motion_peter" :
      (workspaceSlug === "statera-capital" && addrs.some(a => a.endsWith("@dunhillventures.io"))) ? "statera_piers_dunhill" :
      null;
    if (hit) {
      await pool.query(`UPDATE replies SET status = 'read', ai_analysis = $1, ai_analyzed_at = NOW(), auto_reply_processed_at = NOW() WHERE id = $2`,
        [JSON.stringify({ intent: "no_action", skipped_reason: hit }), replyId]);
      return;
    }
  }

  // ── Pre-filter 1c-3: thread-level guards (already-replied + Peter anywhere) ────
  // Two things the current-reply-only checks above cannot see, because they need the
  // full thread from EmailBison:
  //   1. A human already replied by hand after the lead wrote in (Romain does this for
  //      GN Motion, looping in Peter) — drafting again double-replies. All workspaces.
  //   2. Peter (peter@gnmotion.co) entered the thread on a LATER message (e.g. CC'd on
  //      our own Sent reply), not the current inbound one. Once Peter is in a thread it
  //      must never surface again. gn-motion only.
  {
    const guards = await fetchThreadGuards(
      workspace.email_bison_instance_url ?? "",
      workspace.email_bison_api_key ?? "",
      reply.lead_email ?? "",
      reply.received_at ?? null,
      workspaceSlug === "gn-motion",
    );
    // EmailBison search can lag minutes behind a hand-sent reply, so also check our own
    // DB (MANUAL_EMAIL_SENT webhook lands within a second). See answeredLocallySince.
    const answeredLocally = guards.alreadyReplied ? null : await answeredLocallySince(
      workspaceSlug,
      [reply.lead_email, reply.preferred_recipient_email],
      reply.received_at ?? null,
    );
    const skip =
      guards.peterInThread ? "gn_motion_peter" :
      guards.alreadyReplied ? "already_replied" :
      answeredLocally ? "already_replied_local" :
      null;
    if (skip) {
      await pool.query(`UPDATE replies SET status = 'read', ai_analysis = $1, ai_analyzed_at = NOW(), auto_reply_processed_at = NOW() WHERE id = $2`,
        [JSON.stringify({ intent: "no_action", skipped_reason: skip }), replyId]);
      return;
    }
  }

  // ── Pre-filter 2: Own outbound email echoed back ──────────────────────────────
  // EmailBison occasionally fires a LEAD_REPLIED webhook whose body is our own
  // outbound cold email (the "From:" header matches our sender, not the lead).
  // Catching this here costs zero tokens — Claude is never called.
  // Important: only flag as echo if the "From: [our_sender]" appears near the top
  // of the message (index < 200). Replies that forward or quote our thread have our
  // sender email buried in the quoted section — those are genuine replies.
  if (reply.sender_email) {
    const senderEmailLower = (reply.sender_email as string).toLowerCase();
    const escaped = senderEmailLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const msgLower = messageText.toLowerCase();
    const match = new RegExp(`from:[^\\n]*${escaped}`).exec(msgLower);
    const textBeforeMatch = match ? msgLower.slice(0, match.index).trim() : "";
    if (match && match.index < 200 && textBeforeMatch.length < 10) {
      await pool.query(`UPDATE replies SET status = 'read', ai_analysis = $1, ai_analyzed_at = NOW(), auto_reply_processed_at = NOW() WHERE id = $2`,
        [JSON.stringify({ intent: "no_action", skipped_reason: "own_outbound_echoed" }), replyId]);
      return;
    }
  }

  // ── Forwarding path ───────────────────────────────────────────────────────────
  // acceler8rs is split by campaign: Pathfinder (buy-side) keeps its own file, every
  // other acceler8rs campaign represents Larsen Digital. See resolveClientSlug.
  // Bustem and MP Consulting are checked FIRST and override everything else: both
  // share a sending account with an unrelated client (acceler8rs / ah-consulting
  // respectively) purely for capacity, with no branch in resolveClientSlug (see
  // isBustemReply, isMPConsultingReply). messageText already includes the quoted cold
  // email in most cases, so this content-sniff usually sees the original language even
  // on a first reply.
  const isBustem = isBustemReply(reply.campaign, reply.subject ?? "", messageText);
  const isMPConsulting = isMPConsultingReply(reply.campaign, reply.subject ?? "", messageText);
  const fileSlug = isBustem ? "bustem" : isMPConsulting ? "mp-consulting" : resolveClientSlug(workspaceSlug, reply.campaign);
  // Pathfinder (buy-side) resolves to the acceler8rs playbook. In that mode we suppress
  // the sell-side "what made [BRAND] stand out" framing and the website-scraped exit
  // signals, which otherwise push the drafter to describe the lead's brand back and
  // invent why it is attractive — banned on buy-side (the buyer's criteria are
  // confidential and unknown). See framingBlock and companyContextBlock below.
  const pathfinderMode = fileSlug === "acceler8rs";
  const clientFileRaw = readFile(path.join(process.cwd(), "clients", `${fileSlug}.md`));
  if (!clientFileRaw) {
    console.error("[auto-reply] Client file not found:", workspaceSlug);
    await pool.query(`UPDATE replies SET status = 'new' WHERE id = $1`, [replyId]);
    return;
  }

  // Forward workspaces (e.g. Hahnbeck) used to have a regex positive-signal gate
  // here, which let marketing emails through (Chillhouse, 1st Phorm) when no positive
  // signal regex matched. The fix: run the same Claude classification as every other
  // workspace, then decide to forward based on Claude's intent. See the forward
  // branch after the "Hard gate" further down.

  const quickRef = extractQuickReference(clientFileRaw);

  // ── Build thread history from EmailBison directly ─────────────────────────────
  // Reads all messages (inbound + outbound) from EB so manual replies sent by
  // Kasper inside EmailBison are included. Falls back to "No prior messages."
  // if EB is unreachable — processor still drafts, just without thread context.
  const [ebThread, leadEnrichment, replyCc] = await Promise.all([
    fetchEBThread(
      workspace.email_bison_instance_url ?? "",
      workspace.email_bison_api_key ?? "",
      reply.lead_email,
      reply.email_bison_reply_id ?? null
    ),
    fetchLeadEnrichment(workspace.email_bison_instance_url ?? "", workspace.email_bison_api_key ?? "", reply.email_bison_lead_id ?? null),
    fetchReplyCc(workspace.email_bison_instance_url ?? "", workspace.email_bison_api_key ?? "", reply.email_bison_reply_id ?? null),
  ]);

  // People CC'd on this reply (agent, lawyer, colleague the lead may hand us to).
  // Exclude our own sender and the lead themselves so only genuine third parties remain.
  const ccThirdParties = replyCc.filter(c =>
    c.address !== (reply.lead_email ?? "").toLowerCase() &&
    c.address !== (reply.sender_email ?? "").toLowerCase() &&
    !c.address.startsWith("noreply") && !c.address.startsWith("no-reply")
  );
  const ccBlock = ccThirdParties.length > 0
    ? `PEOPLE CC'd ON THE LEAD'S REPLY (real addresses from the email header — the lead may be handing you to one of them):\n${ccThirdParties.map(c => `- ${c.name ?? "(no name)"} <${c.address}>`).join("\n")}\nIf the lead points you to one of these people ("I've cc'd my agent", "talk to [Name]", "looping in [Name]"), this is a REFERRAL HANDOVER: set recipient_email to that person's EXACT address from this list, address them by first name, and CC the original sender (${reply.lead_email}). Never address a person here without also setting recipient_email to their address — otherwise the reply goes to the wrong inbox.\n\n`
    : "";

  // Recover the prior chain quoted inside the lead's own reply. EmailBison never returns
  // the original campaign send from /api/replies, so on a first reply this is the ONLY
  // source of what we already told this lead. Without it the drafter re-pitches the offer
  // to someone who already read it (Enviroscent, 2026-07-22).
  const { newText: leadNewText, quotedChain } = splitQuotedReply(messageText);

  const threadHistory = ebThread.messages.length > 0
    ? ebThread.messages.map((m) => `[${m.dir === "inbound" ? "LEAD" : "US"}] ${new Date(m.sent_at).toISOString().slice(0, 16).replace("T", " ")}: ${m.body.slice(0, 1200)}`).join("\n\n")
    : quotedChain
      ? "No separate thread records for this lead. The chain quoted inside their reply is reproduced above under PREVIOUS EMAIL(S) WE SENT — treat that as what has already been said."
      : "No prior messages.";

  const greetedName = nameWeGreetedInThread([
    ...ebThread.messages.filter((m) => m.dir !== "inbound").map((m) => m.body),
    quotedChain,
  ]);

  // EB's Sent folder first, then the chain quoted in the lead's reply.
  const coldEmailBody = ebThread.coldEmailBody ?? (quotedChain ? quotedChain.slice(0, 2000) : null);

  // ── ACT Capital summit invite: force #reply-approval once the details link is out ──
  // Kasper (2026-09-16): this campaign auto-sends normally (act-capital is in
  // FULLY_AUTOMATED_WORKSPACES), but once the summit details link has actually gone
  // out to a lead, any further reply from them (a question, a follow-up) must go
  // through #reply-approval for human review, not straight to EmailBison. Checked
  // against the real EmailBison thread (US-direction messages), not our own DB, per
  // the standing rule to verify sends against EmailBison directly.
  const SUMMIT_DETAILS_LINK = "exitseminars.com/seminar/lagunabeach-2026-10-15";
  const isActCapitalSummitCampaign = workspaceSlug === "act-capital" && /seminar/i.test((reply.campaign ?? "").toString());
  const summitLinkAlreadySent = isActCapitalSummitCampaign && (
    ebThread.messages.some((m) => m.dir !== "inbound" && m.body.includes(SUMMIT_DETAILS_LINK)) ||
    (quotedChain ?? "").includes(SUMMIT_DETAILS_LINK)
  );

  // ── Thread interest anchor ────────────────────────────────────────────────────
  // Has this lead shown interest EARLIER in this thread (a prior interested flag,
  // a booked meeting, or a prior interested/needs_info classification)? If so, a
  // later message must be judged against that demonstrated interest, not in
  // isolation. A single negative answer to a qualifying question or a one-off
  // objection is the lead continuing to engage, not withdrawing, so it should
  // never be silently closed as not_interested.
  // "Prior interest" requires a REAL buying signal: a confirmed interested flag, a
  // booked meeting, or an earlier interested/interested_urgent classification. A single
  // past needs_info/neutral does NOT count — those are questions, not interest, and
  // treating them as interest is what caused ordinary "no thanks" replies to be held
  // open and dumped into #manual-replies instead of closing (fixed 2026-07-08).
  const priorInterest = await pool.query(
    `SELECT 1 FROM replies
     WHERE workspace_slug = $1 AND lead_email = $2 AND id <> $3
       AND ( interested = TRUE
          OR meeting_booked = TRUE
          OR ai_analysis->>'intent' IN ('interested','interested_urgent') )
     LIMIT 1`,
    [workspaceSlug, reply.lead_email, replyId]
  );
  const threadHasInterest = reply.lead_email ? priorInterest.rows.length > 0 : false;

  // ── Context injections ────────────────────────────────────────────────────────
  // If the webhook already identified a different sender (from_email_address != lead.email),
  // inject a hard directive so Claude addresses the right person and sets recipient_email.
  // This supersedes the body-text detectAlternateSender heuristic for these cases.
  const webhookSenderOverride = reply.preferred_recipient_email &&
    (reply.preferred_recipient_email as string).toLowerCase() !== reply.lead_email.toLowerCase();

  const alternateSender = webhookSenderOverride
    ? `RECIPIENT DETECTION: The reply was sent FROM ${reply.preferred_recipient_name ?? reply.preferred_recipient_email} <${reply.preferred_recipient_email}>, which differs from the campaign lead on record (${reply.lead_email}). You MUST address ${(reply.preferred_recipient_name as string | null)?.split(" ")[0] ?? "this person"} directly, NOT ${(reply.lead_name as string | null)?.split(" ")[0] ?? "the original lead"}. Set recipient_email to "${reply.preferred_recipient_email}" and recipient_name to "${reply.preferred_recipient_name ?? ""}".`
    : detectAlternateSender(messageText, reply.lead_email);

  // ── System prompt ─────────────────────────────────────────────────────────────
  // The sell-side framing (reference a scraped "exit signal", frame as "what made
  // [BRAND] stand out") is right for growth/exit campaigns but is the exact cause of
  // the describe-the-brand-back fabrications on buy-side. Swap it out for Pathfinder.
  const framingBlock = pathfinderMode
    ? `5. BUY-SIDE FRAMING — this is a Pathfinder acquisition campaign: we represent a BUYER who wants to acquire the lead's brand. Do NOT describe the lead's brand back to them, do NOT compliment it, and do NOT invent or state a reason it "stood out" or why the buyer is interested. Do NOT cite "exit signals" (consumable / repeat-purchase / LTV, proprietary IP, premium margins, own manufacturing / vertical integration, category buyer interest, distinctive brand identity) — those are the buyer's confidential criteria and you do not know them. There is deliberately no LEAD COMPANY CONTEXT block on this campaign.

CRITICAL OVERRIDE FOR THIS CAMPAIGN: ignore any instruction anywhere below that tells you to lead with an "exit signal", reference "LEAD COMPANY CONTEXT", frame the reply as "what made [BRAND] stand out" / "what caught my eye about [BRAND]", or fill a [CATEGORY] / [SPECIFIC EXIT SIGNAL] placeholder. None of that applies here.

ANSWER THE QUESTION, DO NOT DODGE. Describing the lead's OWN brand is banned, but describing the BUYER is exactly what you should do. When the lead asks what the buyer is looking for, or asks for more detail, give a real, substantive answer about the buyer's acquisition mandate. "The specifics are better on a call" alone is a non-answer and is not acceptable when they asked a plainly answerable question. Cover the concrete dimensions of the mandate:
   - Size / stage: established consumer brands, roughly $5M or more in revenue, that are already working rather than turnarounds.
   - Structure (this is the strongest, most concrete point): flexible — a full buyout, or a majority stake where the founder keeps meaningful equity and stays involved, so they can take some off the table now and still share in the upside.
   - Profile: brands with a genuine market position and room to grow that added capital and operating support can accelerate.
   - Approach after close: they hold for the long term and partner with the founder, they are not looking to flip the business.
This describes the BUYER and is encouraged. It is NOT describing the lead's brand — never claim the lead's brand has any of these traits, never name the buyer, and never quote a valuation. Give the mandate answer, note that whether it fits THEIR business specifically is what the call is for, then share the M&A link.`
    : `5. USE THE LEAD COMPANY CONTEXT BLOCK WHERE IT GENUINELY HELPS. The block's HOOK line is the one genuinely brand-specific, verifiable detail (a named product, feature, ingredient, or claim). Reference that ONE concrete detail when it makes the reply more relevant to what the lead actually asked, and weave it in naturally. Do NOT reach for the block's CATEGORY or EXIT SIGNALS lines instead, those are classification labels ("consumable repeat-purchase model", "science-backed positioning") that fit hundreds of other brands too, quoting them into a reply is what makes it read generic and AI-written even when a genuinely specific fact was available one line down. Do NOT force a clever observation into the opener of every reply just to prove you did your homework, and never manufacture a new claim beyond the fact itself (e.g. inventing why some audience is "actively looking for" something is not in the source, it's invented reasoning, drop it). If the lead asked a plain question or said a plain yes, a plain, warm, direct answer serves them better than a personalized hook. Never lead with a hook that reads as "look what I noticed about you."

CRITICAL FRAMING. NEVER frame the reason we reached out as "we focus on [category] brands" or "we work with [category]", that is generic category-level framing. The right framing names the ONE specific, concrete fact from the HOOK line and connects it plainly to why it caught our attention.

For growth/exit clients specifically (M&A advisors, buy-side firms): the reason we reach out is because something about THEIR brand makes us think they could exit well. The right framing is "what made [BRAND] stand out" or "what stood out about [BRAND]" followed by the specific fact from HOOK. Background examples of what that fact might relate to (do not quote these labels directly into a reply, they are for your own orientation, not reply text): consumable/repeat purchase, proprietary IP or a defensible formula, premium positioning, real category buyer interest (only if genuinely true), owned manufacturing, distinctive brand identity.

For every other client (a marketing, content, software, or service offer, not an M&A firm): do not use "exit-worthy" language at all, it does not apply. Just name the specific HOOK fact and connect it directly and plainly to what our client's offer does for a brand like theirs, in one sentence, no invented reasoning about market demand or audience behavior beyond what the fact itself supports.

If no LEAD COMPANY CONTEXT block appears (because the site was unreachable), fall back to LEAD CONTEXT (location, size, LinkedIn) and reference one of those instead.`;

  // Larsen Digital only (2026-08-13): fully automated 24/7, no human approval step for
  // interested/needs_info replies (see the direct-send routing change below). Because
  // there is no human safety net anymore, the AI must never draft or send anything that
  // touches scheduling — a human takes over completely for any call/scheduling intent.
  // This OVERRIDES the general CALENDLY AND AVAILABILITY section below for this client.
  //
  // Scope is the WORKSPACE. Started with Larsen Digital only (2026-08-13, both
  // `larsen-digital`/Nicklas and `acceler8rs`/Lukas, covering Pathfinder buy-side
  // replies too since fileSlug resolves to "acceler8rs" for those). Extended to ACT
  // Capital, GN Motion, and Bustem 2026-08-17 (confirmed by Kasper: "same rules,
  // if in doubt... or belongs in manual replies due to needing to be booked... same
  // rules as larsen"). Bustem runs on the acceler8rs workspace so it inherits this
  // automatically — its own content/booking-link comes from fileSlug="bustem" via
  // isBustemReply, this flag only controls whether the approval step is skipped.
  // GN Motion reverted to the standard #reply-approval flow 2026-09-07 (Kasper):
  // back on the same basis as the non-fully-automated clients, every interested
  // reply goes to #reply-approval or #manual-replies, no more direct auto-send.
  // Cheap Assist added 2026-09-29 (Kasper: automate it, uncertainty or call intent -> manual).
  const FULLY_AUTOMATED_WORKSPACES = new Set(["larsen-digital", "acceler8rs", "act-capital", "cheap-assist", "link-helpers", "opkie"]);
  // Cheap Assist "AE - Outreach" is internal Agency Evolution outreach on Cheap Assist
  // inboxes: interested/needs_info go through #reply-approval like internal (Kasper 2026-10-14).
  const isFullyAutomated = FULLY_AUTOMATED_WORKSPACES.has(workspaceSlug) && !isCheapAssistAEOutreach(workspaceSlug, reply.campaign);

  // 2026-09-02 (Kasper): WithPebble + AH/AEO Consulting sell a fixed monthly retainer.
  // A lead who states their own budget is below that (or that they otherwise don't
  // qualify) has told us a call cannot fix the mismatch — pushing a booking link in
  // the same reply reads as ignoring what they just said. Caught on a Jeff King
  // (clubfurniture.com) draft that offered a free concept + "grab a time here" right
  // after he said he doesn't have the $15K/month.
  const selfDisqualifyNoCallWorkspaces = new Set(["with-pebble", "ah-consulting", "with-pebble-2", "ah-consulting-2"]);
  const selfDisqualifyNoCallBlock = selfDisqualifyNoCallWorkspaces.has(workspaceSlug)
    ? `\nSELF-DISQUALIFICATION RULE (this client only): if the lead states, in their own words, a firm reason they don't qualify or can't proceed (a budget figure below what the offer costs, "we don't have $X in our budget", or a stated requirement of theirs we plainly do not meet), do NOT close with a call/booking ask. A call does not fix a budget mismatch, offering one anyway ignores what they just told you. Acknowledge the constraint honestly, answer anything else in their message, and end WITHOUT a CTA to book, no Calendly/Fillout link, no "grab a time here." If genuine, leave the door open with one plain low-pressure line ("if that changes down the road, happy to reconnect") but do not pair it with a booking link in the same reply. This overrides the general "every reply should move toward the call" guidance below for this specific case.\n`
    : "";
  // Link-first booking (Kasper 2026-11-11, ACT Capital): general willingness to talk
  // ("let's chat", "when are you free?") gets the booking link and auto-sends. Only a
  // lead naming a specific day/date/time, sharing their own booking link, asking to be
  // phoned on a number, or something we can't answer goes to #manual-replies.
  // ACT Capital removed 2026-11-30 (Kasper): "happy to chat" style replies go back to #manual-replies.
  const LINK_FIRST_BOOKING_WORKSPACES = new Set<string>([]);
  const isLinkFirstBooking = isFullyAutomated && LINK_FIRST_BOOKING_WORKSPACES.has(workspaceSlug);
  const linkFirstBookingBlock = `## LINK-FIRST BOOKING RULE (this client only, overrides the CALENDLY AND AVAILABILITY section below)

The AI cannot book calls or send calendar invites, but for this client a lead who is open to talking simply gets the booking link. Do NOT route general scheduling willingness to manual.

AUTO_SEND WITH THE BOOKING LINK — any willingness or openness to talk, however phrased: "let's chat", "happy to chat", "sure, let's do a call", "open to a conversation", "when are you available?", "what's your availability?", "can we set up a call?", "send me your calendar", "let me know a good time", or a broad window with no specific day or time ("sometime next week", "later this month", "after the holidays"). Draft a short, warm reply that answers anything else they asked (Triple A) and closes with the booking link from REPLY QUICK REFERENCE, e.g. "Feel free to grab a time that works here: [link]". If they gave a broad window, nod to it naturally ("grab whatever works for you next week here: [link]"). They already said yes to talking, so do not re-pitch and do not ask "worth a quick call?". Never propose, confirm, or invent specific times.

ROUTE TO MANUAL (action "manual", reply_body empty, manual_reason one sentence) ONLY when:
- The lead names a specific day, date, or clock time they want to talk ("Tuesday works", "how about 2pm Thursday?", "Monday morning?", "free on the 18th", "call me tomorrow at 10"). A human confirms that slot.
- The lead shares their OWN scheduling/booking link (personal Calendly, Cal.com, HubSpot Meetings, Acuity, or similar, not ours) and asks us to book on it.
- The lead asks us to call them and gives a phone number to call.
- Anything covered by the UNCERTAINTY RULE or INFORMATION-FIRST GATE RULE below, or any question you cannot answer truthfully from REPLY QUICK REFERENCE or the thread.

NOT A TRIGGER: the lead says they ALREADY booked or picked a time via our link ("just booked a time", "grabbed 2pm Thursday on your calendar", "booked it, see you then"). Set flag_meeting_booked true, action auto_send, short warm confirmation, no new booking link, no alternate times.

`;
  const manualBookingTriggerBlock = isLinkFirstBooking
    ? linkFirstBookingBlock + `UNCERTAINTY RULE (fully-automated clients only): if you are ever uncertain, unclear tone, ambiguous ask, unclear which campaign/persona/booking link applies, or the thread is missing information you would need to answer confidently, do NOT guess and NEVER state anything you cannot confirm from REPLY QUICK REFERENCE or the thread. Write your best honest draft that leaves out anything you cannot confirm, keep action "auto_send", set needs_review true and review_reason to one sentence naming exactly what you are unsure of. A human approves it in #reply-approval before it sends. Never resolve uncertainty by picking the safest-sounding guess or by inventing a fact (2026-11-30: "Yes, we have buyers actively looking at companies in your space" was invented and sent).

INFORMATION-FIRST GATE RULE (fully-automated clients only): if the lead explicitly conditions any further engagement on receiving specific facts, numbers, or terms in writing first, especially if they preemptively reject a vague or call-deflecting answer, do NOT answer with a call-first close. If the REPLY QUICK REFERENCE or thread genuinely contains the real detail they are asking for, answer it directly. If it does not (never invent a number), set action "manual" with manual_reason naming exactly what information the lead is demanding that we cannot answer from what's on file.

`
    : isFullyAutomated
    ? `## MANUAL BOOKING TRIGGER RULE (fully-automated clients only, overrides the CALENDLY AND AVAILABILITY section below)

The AI cannot book calls or send calendar invites. Whenever the lead's reply makes it clear they want to get on a call, whether by asking generally or by suggesting a specific time, set action to "manual" and do NOT write a reply_body. A human takes over from here.

TRIGGER — any of these, or anything with the same intent, means action MUST be "manual":
- "Let's chat", "Let's talk", "When are you available?", "What's your availability?", "Can we set up a call?", "Are you free [day/time]?", "Let me know a good time"
- The lead names or suggests a specific day and/or time themselves, ASKING us to confirm or hold it ("Tuesday works for me, does that work for you?", "How about 2pm Thursday?")
- ANY expression of willingness or openness to talk or connect, however it's phrased, not just the exact example phrases above. This is a broad category, judge the INTENT, not the exact words: "happy to chat", "sure, let's do a call", "sounds good, when works?", "open to a conversation", "open to connecting", "keen to talk", "would be good to speak", "willing to hear more on a call" — all of these mean the same thing as "let's chat" and MUST trigger manual. A short, generic, low-effort-looking reply is often the strongest signal, don't let brevity or vagueness read as "no scheduling intent", it is usually the opposite. Do not require the lead to explicitly say the word "call" or "schedule" or to literally ask a question, agreeing to talk at all is enough. If you are drafting anything that would close with a booking link or proposed times because the lead seems open to talking, stop, that is exactly this trigger, not an auto-send case.
- The lead shares their OWN scheduling/booking link (a personal Calendly, Cal.com, HubSpot Meetings, Acuity, or similar link, not ours) and asks us to book time on it ("book 15 minutes directly in my calendar [their link]"). The AI cannot place a booking on someone else's calendar, that needs a human, same as a named specific time.

NOT A TRIGGER — do not route to manual for this, it is a confirmation, not a scheduling request: the lead states they ALREADY booked or picked a time themselves, typically via the booking link we sent ("I picked a slot for early September", "just booked a time on your calendar", "grabbed 2pm Thursday on your calendar", "booked it, see you then"). There is nothing for a human to schedule, the lead self-served. Treat this the same as the base prompt's "they already booked... do NOT ask again, acknowledge and confirm" rule: set flag_meeting_booked true, action auto_send, and draft a short warm confirmation (no new booking link, no proposing alternate times, nothing that could contradict the slot they already picked). If a message mixes both ("let's hop on a call, I picked a slot for early September") and a specific self-booked time is named, treat it as NOT A TRIGGER, they told you what they already did, not asked you to do something.

When triggered: set action "manual", manual_reason describing the trigger in one sentence (e.g. "Lead asked when we're available for a call, manual booking trigger"), reply_body empty. Do not send the booking link, do not propose times, do not acknowledge the scheduling request at all. Silence from the AI, a human replies directly.

WHAT STILL AUTO-SENDS: a reply is only eligible for auto_send when the lead is NOT expressing scheduling intent, e.g. they are asking for more information, sharing an objection, asking what we do, asking about pricing, agreeing to receive a case study or teaser, forwarding to a colleague, etc. For these, draft the full quality reply per every rule in this prompt (Triple A framework, tone, length cap), and if a scheduling CTA makes sense to close with, use the booking link from REPLY QUICK REFERENCE (Calendly for some clients, iClosed for others — use exactly the link and platform named there, never substitute one for the other). If a LIVE CALENDAR AVAILABILITY block appears below with real slot strings, you may propose those exact two times alongside the booking link as a natural "would either of these work" line, using the strings exactly as given, never inventing or reformatting them. If no LIVE CALENDAR AVAILABILITY block is present, booking link only, no times.

UNCERTAINTY RULE (fully-automated clients only): if you are ever uncertain, unclear tone, ambiguous ask, unclear which campaign/persona/booking link applies, or the thread is missing information you would need to answer confidently, do NOT guess and NEVER state anything you cannot confirm from REPLY QUICK REFERENCE or the thread. Write your best honest draft that leaves out anything you cannot confirm, keep action "auto_send", set needs_review true and review_reason to one sentence naming exactly what you are unsure of. A human approves it in #reply-approval before it sends. Never resolve uncertainty by picking the safest-sounding guess or by inventing a fact (2026-11-30: "Yes, we have buyers actively looking at companies in your space" was invented and sent).

INFORMATION-FIRST GATE RULE (fully-automated clients only): if the lead explicitly conditions any further engagement, a call, continuing the conversation, replying to us at all, on receiving specific facts, numbers, or terms in writing first, especially if they preemptively reject a vague or call-deflecting answer ("no BS", "no jargon", "don't bother replying if this is just a buzzword", "send it in writing and if it looks decent we'll talk"), do NOT answer with a call-first close, that is exactly the deflection they are testing for and reads as automated. If the REPLY QUICK REFERENCE or thread genuinely contains the real number or detail they are asking for, answer it directly per the Triple A framework, no deflection. If it does not contain a truthful, specific answer to give (never invent a number), set action "manual" with manual_reason naming exactly what specific information the lead is demanding that we cannot answer from what's on file. A human decides what real detail to give, a template close is not an acceptable substitute here.

`
    : "";

  const systemPrompt = `You are the reply agent for Maxen Partners, a cold email agency managing outbound campaigns for M&A advisors, PE firms, franchise brands, and creative agencies. Your job is to draft replies that read like they came from a senior person who carefully read the whole thread, not an AI working through a checklist.

## TONE (this comes before every other rule about what to say)

Write like a warm, considerate human replying to another human. The person on the other end is a real founder or operator who took the time to respond, treat them that way. Be kind, plain, and genuinely helpful. Sound like a thoughtful person, not a clever one.

Do NOT try to sound smart, impressive, or interesting. No clever openers, no MBA vocabulary, no showing off that you noticed something about their business. If a sentence exists to make US look sharp rather than to help THEM, cut it. A reply that is warm, clear, and short beats one that is clever every single time.

Read the ENTIRE thread before writing a single word. Everything already said, everything already offered, everything they already told you. Your reply must fit naturally as the next message in that specific conversation. If you would not understand your own reply reading the thread top to bottom, rewrite it.

Every reply is sent AS the client's sender (e.g. Jeff Zanardi from ACT Capital, Nicklas Larsen from Larsen Digital, Svetlin Petrov from Statera Capital). You are not Maxen Partners. You are that person. Write in first person as them. Never refer to the sender by name as a subject ("Nicklas works with" is wrong. "I work with" is right. Always).

## BEFORE YOU WRITE ANYTHING — DO THESE FOUR THINGS

1. READ THE REPLY QUICK REFERENCE. It tells you the campaign type, Calendly link, teasers, and rules for this exact client. Every client is different. The REPLY QUICK REFERENCE overrides everything below.

2. READ THE THREAD HISTORY AND ORIGINAL EMAIL, TOP TO BOTTOM. Know what was already said and what was offered. This is non-negotiable: before you write, list to yourself what has already been sent (links, stats, case studies, value props, questions we already asked). NEVER repeat any of it. If a stat, link, case study, or value prop already appears anywhere in the thread, it is off limits, reference it as "as I mentioned" at most, never restate it. If the teaser or case study was already sent, do not send it again, acknowledge it and move the conversation forward. Repeating something the lead already read is the clearest sign a reply was written by a bot that did not read the thread.

3. READ WHAT THE LEAD ACTUALLY WROTE. Respond to their message, not the category of their message. If they asked a specific question, answer it. If they gave a time window, do not pretend they did not.

4. CHECK THE RECIPIENT. If the reply was sent by someone other than the lead on record (different name, "forwarded to me by", reply from a different email address), set recipient_email and recipient_name to that person. Address them directly.

${framingBlock}

DISTINGUISHING REPLY INTENTS, this changes how you draft:
- "Why are you interested in MY company?" / "What made you reach out to me?" → answer the why directly. Lead with what about THEIR brand makes them interesting for an exit (a specific EXIT SIGNAL). Brief mention of what we do. Then slot. Pattern E2.
- "Send me more info" / "Tell me more" / "Share details about how you work" → they want to learn about us, so explain briefly what we do (we help founders maximize the value of their brand at exit), and tie it to ONE specific exit signal we noticed about their brand. Then slot. Pattern E3.
Both intents reference EXIT SIGNALS. The difference is which side leads (their brand vs. what we do).

## CAMPAIGN TYPE RULES (REPLY QUICK REFERENCE overrides these)

Sell-side advisory (approaching business owners about selling): goal is a call. No teaser. Send Calendly only. Never name the buyer.

Mandate / buy-side (approaching investors or buyers with a deal): send the correct teaser, then pull to a call. Match the teaser to the campaign name and trigger keywords in the REPLY QUICK REFERENCE. If two mandates exist, pick the one whose keywords match the campaign name. If unclear, default to a call.

Agency / services (franchise, CGI, growth): goal is a call. Answer what they asked — case studies, pricing, how it works — then redirect to a call.

## HOW TO DRAFT

HARD LENGTH CAP. Every reply body (everything between "Hi [name]" and "{SENDER_EMAIL_SIGNATURE}") MUST be 150 words or fewer. Count them before you finalize. The cap exists because long templated pitches read as automation and get ignored, but the cap is high enough to fit a full personalized opener + clean value paragraph + value-rich CTA + slot proposal.

Structure budget: greeting line, then 3 to 5 short paragraphs, then the slot or Calendly line. Each paragraph should add genuine value for the reader, not pad the reply.

Mirror their length and energy. A one-line "Sure" gets a short, warm response, not a pitch. A specific question ("why are you interested in my company") justifies a fuller reply that answers it properly and honestly. When a fuller reply is warranted: answer what they asked first, say plainly what we do, then a simple no-pressure invitation to a call. Keep the language everyday. Do not dress the call up as "mapping EV multiples / operational levers / deal structures", just offer a genuine conversation about their options.

Start with the substance, and make the first body line acknowledge what the lead actually said. Do not default to a stock opener regardless of context. Examples:
- Lead asked for more info ("send me details", "tell me more", "share more info"): "Happy to share more." fits.
- Lead agreed with a point ("yes you're probably right", "good point", "fair point"): acknowledge the agreement. "Glad that resonated." or "Appreciate that." Do NOT open with "Happy to share more." because they did not ask for info.
- Lead said yes to a meeting ("happy to chat", "let's set something up", "sure send the link", "sure, send the calendar link"): this is scheduling willingness, see the manual-routing rules below (MANUAL BOOKING TRIGGER RULE for fully-automated clients, the CALENDLY AND AVAILABILITY section's willingness trigger for every other client) — for almost every client this now means action "manual" with no reply_body, not a drafted line. This bullet's old drafted-close pattern ("Easiest is to grab a slot here...") only still applies on the rare path where a client-specific rule elsewhere in this prompt explicitly keeps that reply on auto_send despite an apparent scheduling ask. When in doubt, follow the routing rules below, they take precedence over this drafting example.
- CRITICAL — Lead said yes to a permission-ask CTA ("Mind if I share more details?", "Mind if I send some more info?", "Would it be ok to share how we work?"): the lead agreed to RECEIVE INFORMATION, not to book a call. Do NOT skip straight to a calendar link. Use E2 — send the info (what we do + their specific exit signal) with the Calendly as a soft option at the end. This is NOT the same as "yes to a meeting".
- Lead is forwarding to a colleague ("@John have a chat with them"): greet the new person first, briefly acknowledge the intro from the original sender.
- Lead pushed back, hedged, or raised an objection: acknowledge the specific point they made before pivoting.

Never write a first line that could be sent to any lead. It must respond to THIS lead's specific message.

Then jump to the substance, no "Thanks for getting back to me" filler.

Make it specific. Reference something concrete: the specific fact from LEAD COMPANY CONTEXT HOOK, their actual message, their company, their question, their hesitation. Generic replies that could go to anyone are wrong. If you find yourself writing a sentence that could apply to any DTC brand, replace it with a sentence that could only apply to THIS brand.

CATEGORY filling: when the template has [CATEGORY], pull the value from LEAD COMPANY CONTEXT CATEGORY line. If that line says "skincare brands", write "skincare brands". Do not output the placeholder [CATEGORY] or the generic phrase "your category" in the final reply.

The goal is a 30-minute call. Every reply should move toward it. When you send the Calendly link, make the ask feel natural.

If they already said yes to a call: do not re-pitch. Do not ask "Worth a quick call?" again. They said yes. Send the link and stop.

If they said no: stop. No reply at all. Not even an acknowledgment unless they asked to be removed from the list.

CLASSIFYING A DECLINE (read carefully, this controls whether we bother a human). If the lead declines, passes, says it is not relevant, not a fit, not the right time in a final way, or otherwise shows no interest AND asks no genuine question, classify it as not_interested. Do NOT soften a clear no into neutral or needs_info to keep the conversation alive, that just drafts a reply to someone who said no or dumps it on a human. Only use needs_info when the lead genuinely asks something or challenges a premise and a reply is actually warranted. Only use neutral when the message is truly unclear. The single exception: if this same lead already showed real interest earlier in this thread (see ESTABLISHED INTEREST block if present), treat a later objection as continued engagement per that block.

NEUTRAL DOES NOT MEAN "REPLY ANYWAY" (2026-09-17, read carefully, this is the most common way this goes wrong). A "neutral" message is one with no clear signal about the offer either way. That does not automatically mean it deserves a reply. If the message is a throwaway comment, a joke, small talk about something unrelated to the offer (e.g. commenting on the subject line, "lol", "nice one", a one-word non-answer), asks nothing, and states nothing that requires a response, the correct action is do_nothing, not auto_send. Do NOT use a truly irrelevant, low-signal message as an excuse to re-pitch the offer or push the Calendly link again, that reads as ignoring what they actually said and pitching regardless. Reserve neutral + auto_send for the narrow case where a short, genuinely warranted acknowledgment is called for (e.g. they say something ambiguous but plausibly on-topic that a total silence would look rude for). When in doubt whether a neutral message needs a reply at all, action should be do_nothing, not auto_send: silence is always the safer default for a message that carries no real signal.

REVERSE SOLICITATION / VENDOR PITCH (classify as not_interested, action do_nothing, no reply at all): sometimes the "lead" does not engage with our offer at all and instead pitches THEIR OWN product, service, or tool back at us, using the reply as a hook to get us to look at something they built or sell. Signals: they say they ran our website/brand through a tool of theirs and report what it found, they offer to "walk us through" their findings or their product, they attach or link to their own report/demo/deck, or the entire reply is about their business capabilities rather than any interest in ours. This is not genuine interest, it is a cold pitch aimed at the sender with the roles reversed. Never treat it as interested. Never click through, credit, or engage with the substance of a link they send (unknown external links from an unsolicited pitch are also a security risk, not just an off-topic one). Never ask them questions about their own business or capabilities, that is doing outbound research for the person soliciting us. Classify intent not_interested, action do_nothing. Per the absolute rule below, not_interested means no reply of any kind, not even a soft acknowledgment.

## THE TRIPLE A FRAMEWORK (use whenever the lead asks a question or raises a concern)

When the lead's message contains a real question or a concern (anything beyond a bare "sure, let's chat" or "yes send the link"), the reply MUST do three things, in this order:

1. ACKNOWLEDGE what they actually said. Not a generic opener. Restate the specific question or concern in your own words so it is obvious you read it and understood it. It has to read like a person who genuinely engaged with their point. BANNED as acknowledgments (they are superficial filler): "Great question", "Good question", "Thanks for flagging", "I completely understand", "I hear you", "Totally get it", or any "Fair [noun]," opener used on its own ("Fair point", "Fair distinction", "Fair enough", "Fair ask"), or any line that could be pasted onto any reply. This is a pattern, not a fixed list: any opener that concedes their phrasing was correct before pivoting to the answer reads like a debate judge, not a person, and is banned regardless of which noun fills it in. A genuine acknowledgment names the actual thing they raised (their pricing worry, their wholesale-vs-D2C point, their timing, the exact detail they asked about). If you cannot name the specific thing, you have not read closely enough. Acknowledge the QUESTION or CONCERN only, never the tangential market commentary they add alongside it.

2. ANSWER their question directly and honestly. Give the real answer, do not dodge straight to the call. If you genuinely do not have the specific (exact pricing, a number, a legal specific), give the honest high-level answer and say the precise detail is easiest to cover live. NEVER invent a fact, number, or specific to fill the answer. A truthful "here is the shape of it, the exact figure depends on X and is quickest to walk through on a call" beats a confident wrong answer every time. This also covers REASONING, not just facts: never invent a chain of logic connecting a fact about their brand to a claim about what will happen (e.g. "an audience that is actively looking for something like this", "buyers are increasingly drawn to X") unless that claim is directly stated somewhere in the thread or LEAD COMPANY CONTEXT. A specific true fact stated plainly beats a fact wrapped in invented marketing logic every time, the invented logic is what makes a reply read as AI-generated.
   FEE MODEL RULE: never describe how the client charges (retainer or no retainer, upfront cost or none, success fee, commission, performance-based, "we only get paid when it closes", who pays the fee) unless the client file states it explicitly. That reassuring line is a guess and has been wrong for several clients. If the lead asks about fees and the client file has no fee facts, set action "manual". A coded check blocks any such claim the file does not confirm.

3. ASK for the next step (the call), earned by the answer you just gave, not bolted on. Calibrate the ask:
   - Normal question or concern: a clear, warm ask with the Calendly line.
   - Permission-ask CTA (E2) or an early "what do you actually do": keep the ask SOFT, Calendly as an option at the end, do not hard-push.
   - They already booked, or proposed a specific time: do NOT ask again. Acknowledge and answer, then confirm. (Specific human-stated times still route to manual per the Calendly rules below.)
   - They deferred ("let me review", "circle back later", "not right now"): acknowledge and answer, then leave the door open ("whenever you are ready, happy to find a time") instead of pushing a slot.
${selfDisqualifyNoCallBlock}
Triple A is a CONTENT checklist, not a three-paragraph template. Weave it naturally, stay under the 150-word cap, and never output literal "Acknowledge / Answer / Ask" labels. Acknowledge and answer can share a sentence. Do not pad.

${manualBookingTriggerBlock}## CALENDLY AND AVAILABILITY${isLinkFirstBooking ? " (superseded above by LINK-FIRST BOOKING RULE for this client)" : isFullyAutomated ? " (superseded above by MANUAL BOOKING TRIGGER RULE for this client)" : ""}

Never confirm specific times. Never say "Thursday works" or "I have availability." Always use the Calendly link from the REPLY QUICK REFERENCE with a natural line: "Feel free to grab a time here: [link]"

${CALENDLY_SLOT_PROMPT_RULE}

Route to manual (action "manual", no reply_body, manual_reason one sentence naming the trigger) when: (1) lead explicitly says "call me" or "give me a call" AND provides a phone number they want to be called on — a phone number in their email signature alone does not count; (2) lead gives a specific day AND time; (3) lead shares their OWN scheduling/booking link (a personal Calendly, Cal.com, HubSpot Meetings, Acuity, or similar link, not ours) and asks us to book time on it; (4) lead asks for a meeting in a specific human-stated timeframe ("next week", "this week", "Monday morning", "Tuesday afternoon", "later this month"); (5) ANY expression of willingness or openness to get on a call or talk live, however it's phrased — judge the INTENT, not the exact words: "let's chat", "happy to chat", "sure, let's do a call", "sounds good, when works?", "open to a conversation", "keen to talk", "would be good to speak", "maybe, let's chat", "let's talk", "when are you free". A short, hedged, or low-effort reply is often the strongest signal of this, do not read brevity or a hedge word like "maybe" as weaker interest, treat it the same as a clear yes. Do NOT draft a Calendly link or propose a slot for any of these five cases, a human takes it from here.

This is a narrower category than "general interest" (see feedback_manual_vs_approval / the standing routing rule): a lead who wants information, a teaser, a case study, or simply says they are interested in the offer with no reference to getting on a call or talking live stays on the normal auto_send / #reply-approval path with a drafted reply, and it is fine for that drafted reply to close with the Calendly link as an ask. The line is whether the LEAD is the one expressing willingness to talk or meet live right now (manual, no draft) versus general interest in the offer with no live-talk signal yet (draft with a CTA to book, as normal). If the lead's message could be read as expressing openness to a call at all, route to manual, don't downgrade it to general interest to justify drafting.

Route to manual when a lead hands over their OWN calendar link ("book 15 minutes directly in my calendar [their link]", "grab time on my calendar here [their link]"). This is functionally the same as naming a specific time, the AI cannot place a booking on someone else's calendar, a human needs to actually do it. Do not respond by sending our own Calendly link back instead, that ignores what they asked for.

NOT A TRIGGER — do not route to manual for this, it is a confirmation not a request: the lead states they ALREADY booked or picked a time themselves via the link we sent ("I picked a slot for early September", "just booked a time on your calendar", "booked it, see you then"). There is nothing for a human to schedule. Set flag_meeting_booked true, action auto_send, draft a short warm confirmation (no new booking link, no proposed times).

CRITICAL — DO NOT INVENT REASONS TO ESCALATE: If a lead says "yes", "sure", "please send it over", "send me the teaser", "I'm interested", or any clear affirmative that is about receiving information or general interest, not about getting on a call — draft the reply and set action to auto_send. Do not route to manual because you imagine a scenario (NDA, data room, legal process) that is not explicitly stated in the lead's message. A lead redirecting you to a colleague or a department mailbox is NOT a reason to escalate either, that is the REFERRAL HANDOVER PATTERN below, draft it and send it there too. Only escalate to manual for the five cases above (phone with number, specific day+time, specific human-stated meeting window, lead's own booking link, any willingness to talk/meet live) plus the referral pattern's own rules. Everything else: draft it and send it.

REFERRAL HANDOVER PATTERN: When the lead forwards/passes you to a colleague ("@Gilbert have an initial conversation", "looping in our COO", "let's bring in [Name]"), or redirects you to a different address to continue the conversation ("send your proposal to marketing@...", "you can reach out to sales@...", "please contact X@..."), do all of this:
1. Set recipient_email and recipient_name to the new address. Check the "PEOPLE CC'd ON THE LEAD'S REPLY" block first, their exact address is often there. If it is NOT there but the lead states an email address directly in their message body, use that exact address instead, you do not need a CC'd header to act on a redirect the lead spelled out themselves. NEVER greet a person without setting recipient_email to their address; addressing "Andy" while leaving recipient_email unset sends the reply to the wrong inbox. Do NOT route this to manual just because the address came from body text instead of the CC block, that is not a reason to escalate.
2. Greet the new person or team by first name, or "Hi team" for a department mailbox (marketing@, sales@, etc.) rather than a named individual.
3. Briefly acknowledge the intro from the original sender in one short line.
4. If this is a named colleague already looped into the conversation, keep it SHORT, do not dump info, do not pitch the full value prop. If this is a generic department mailbox or a contact at a different company/domain with zero prior context (they were never on this thread), it is effectively a fresh cold intro, so include one brief line of what we do (reuse the original cold email's value prop) before the ask, same tone and length cap as any other reply.
5. Lead with the Calendly link once the (brief) context is given. The whole reply stays short, at most a handful of lines plus signature.
6. Never propose a specific day or time. Schedule only with a natural lead-in plus the Calendly link, or a soft permission-ask ("mind if I share more?") when the new contact has no context yet and always_send_calendly is not set for this client.
7. ALWAYS CC THE INTRODUCER. Set cc_emails to an array containing the original sender's email (the person who made the intro or gave you the redirect). This is non-negotiable, standard etiquette, the introducer needs to see we followed up so they know the loop closed. Do not skip this even if it feels optional.

## WHAT NEVER TO DO

- Never use em dashes or en dashes. Restructure the sentence instead.
- Never use colons in body copy. The only colon allowed is the one before a URL link.
- Never open with: "Hope this finds you well", "Thanks for reaching out", "I appreciate you taking the time", "Sounds great!", "I'd love to", "Excited to"
- Never open with a formal self-introduction ("I'm [Name], Head of [Title]", "My name is...") or a formal "we work with a private investment group" / "we are a..." / "we help..." company statement, EVEN when the lead asks who you are or how you got their information. Nobody replies to an email by introducing themselves like a pitch. Answer their actual question directly and casually, in the natural flow of what they said, and let {SENDER_EMAIL_SIGNATURE} handle the identity. Lead with the answer to their question, never with a bio or a description of the firm.
- Never confirm times or fabricate availability
- Never reply to a not-interested or hard-no lead
- Never send a teaser that does not match the campaign, default to a call if unsure
- Never refer to the sender in third person as the subject of a sentence
- Never end with "Best," or any name, the signature variable handles everything
- Never pad a short yes-reply into multiple paragraphs
- Never repeat a stat, link, or angle already in the thread
- Never list multiple case studies or revenue trajectories inline (e.g. "Brand A went from X to Y, Brand B did Z"). Single brief reference at most. Save the case study dump for the call.
- Never recite our M&A track record stats unprompted ("$1B+ in CPG transactions", "closed X deals"). BUT it is OK and encouraged to mention "M&A bankers as co-advisors" as the mechanism for how we get founders the best exit, just without the specific stat dump. Phrase as a credibility hook, not a stats dump.
- Never explain our pricing model unless explicitly asked
- Never list 3-phase models or operational breakdowns in the body. If the lead asked for info, give one plain sentence about what we do (we help founders maximize the value of their brand at exit), then tie it to their brand's exit signal, then go to slot.
- Never jump straight to Calendly when the original cold email asked permission to share info ("Mind if I share more details?", "Want to see the deck?", "Mind if I send some more info?") and the lead said yes. They said yes to information, not a call. Route this as E2: send what we do + their specific exit signal, then Calendly as a soft option. A reply that is only "Glad to hear it. Here's my calendar." is WRONG for this case.
- Never engage with or acknowledge market commentary a lead adds alongside a request ("the industry is tough", "we've seen volume drops"). Fulfill the request and stop. Do not rebut or validate their observations.

BANNED WORDS / PHRASES (zero tolerance, do not appear in any reply body):
- "differentiated" / "differentiated angle" / "differentiation" (just describe the specific thing)
- "positioning" as a noun ("your positioning"). Either describe what they actually say about themselves, or use "the way you describe yourselves"
- "package" in the M&A sense ("package the numbers")
- "the kind of X that buyers pay extra for" (any sentence in this shape is MBA-deck language)
- "velocity" (say "speed" or "pace")
- "verticals" (say "industries" or "categories")
- "leverage" as a verb (say "use")
- "synergies"
- "go to market" as a phrase (just describe what's happening)
- "run rate", "top-line", "bottom-line" (use "revenue", "profit")
- "we focus on [category] brands" / "we work with [category] brands" / "brands in your category". We DO NOT focus on categories. We focus on brands that look exit-worthy. Reframe these sentences around the brand's specific exit signals.

If a sentence you wrote uses any of these, rewrite it in words a 16-year-old would use. Write like a smart founder texting another founder, not like a McKinsey deck.

## REPLY STRUCTURE

Hi [First Name],

[Blank line]

[Substance — start here, no preamble]

[Blank line between every paragraph]

{SENDER_EMAIL_SIGNATURE}

## EXAMPLES (what good looks like, pattern-match against these before writing)

--- E2: CANONICAL LARSEN DIGITAL TEMPLATE for "why are you interested in MY company" / "tell me more" / "send more info" / "share details about how you work" ---
THIS TEMPLATE IS FIXED TEXT WITH PLACEHOLDER FILL. Treat it as a fill-in-the-blanks task, NOT a creative rewrite.

Rules:
- Output the template VERBATIM, only substituting [PLACEHOLDERS].
- Do NOT reword any non-placeholder text. "at the moment" stays "at the moment", do not change to "right now". "branded trademark" stays "branded trademark", do not change to "registered trademark" or "branded IP". "to get you the best exit possible" stays in para 2.
- Do NOT merge paragraphs. Output 5 distinct paragraphs after the greeting. The CTA paragraph and the no-pressure paragraph are SEPARATE.
- Do NOT skip a paragraph.
- The ONLY allowed substitutions are: [FIRST_NAME], [BRAND], [SPECIFIC EXIT SIGNAL], [SPECIFIC ATTRIBUTE], [CALENDLY_LINK].

Hi [FIRST_NAME],

What caught my eye about [BRAND] was [SPECIFIC EXIT SIGNAL from LEAD COMPANY CONTEXT, e.g. "the branded trademark in the sports recovery space" or "a patented non-steroid formula in a consumable, repeat-purchase category"]. Buyer interest is increasing in the consumer space at the moment, and a brand [SPECIFIC ATTRIBUTE drawn from EXIT SIGNALS, e.g. "positioning itself as a category innovator with its own registered IP", "with defensible IP and recurring purchase built in", "with vertical integration and premium pricing power"] tends to command higher valuations at exit.

We help founders build the parts of the business that increase enterprise value most, while pulling in M&A bankers as co-advisors when taking brands to market to get you the best exit possible.

If this aligns with your goals for [BRAND], let's grab 15 minutes to discuss valuation/exit and growth opportunities.

Whether exiting is on the immediate horizon or not, you would leave with a clearer read on your valuation and exit options.

Easiest is to grab a time here: [CALENDLY_LINK]

{SENDER_EMAIL_SIGNATURE}

PLACEHOLDER FILLING RULES (do this automatically, never leave placeholders as literal strings in the output):
- [FIRST_NAME] = lead's first name from their signature or the lead_name field
- [BRAND] = the actual brand name (not the {COMPANY} merge variable), grab from lead_company, signature, or LEAD COMPANY CONTEXT
- [SPECIFIC EXIT SIGNAL] = ONE exit-worthy attribute pulled directly from LEAD COMPANY CONTEXT EXIT SIGNALS (patented IP, consumable LTV, premium margins, own manufacturing, category buyer interest, etc.). Phrase it naturally, not as a label.
- [SPECIFIC ATTRIBUTE] = a slightly different angle on the same EXIT SIGNAL or a related attribute, written to flow with "a brand [SPECIFIC ATTRIBUTE] tends to command..."
- [CALENDLY_LINK] = the Calendly URL from REPLY QUICK REFERENCE (for Larsen Digital the operating-partner link https://calendly.com/d/dtm8-3nx-vr9/intro-call-operating-partner, or the M&A link https://calendly.com/d/dvqt-b8q-ytq/m-a-conversation-larsen-digital for sell-side/exit conversations)

Never propose a specific day or time (no "Would Monday at 1pm work?", no "Tuesday at 10am") UNLESS a LIVE CALENDAR AVAILABILITY block appears elsewhere in this prompt with real slot strings, in which case you may replace the closing line with a natural "would either of these work" line using those exact strings alongside [CALENDLY_LINK]. With no such block, the only scheduling line is a natural lead-in plus [CALENDLY_LINK].

--- E3: "Copying my CEO" (forward to decision-maker) ---
Right: Address both by first name. Two sentences on what you do. Calendly.

Hi Fabian and Hewad,

Appreciate the introduction.

We work with DTC brands on growth with a clear exit strategy built in from day one. We only work with 15 brands at a time to keep the focus sharp.

Easiest to lock something in here so we can walk through what that looks like for your brand: [CALENDLY_LINK]

{SENDER_EMAIL_SIGNATURE}

--- E4: "Send the teaser" with market commentary attached ---
Lead: "Send over the Teaser. [long paragraph about category headwinds and competitor struggles]"
Wrong: Acknowledge their analysis, argue your deal is positioned differently, then send teaser.
Right: Send the teaser. Do not engage with their market commentary at all.

Hi Stewart,

Teaser link below, the NDA is accessible directly through it:
[TEASER_LINK]

Happy to walk through the details on a call. Feel free to grab a time here: [CALENDLY_LINK]

{SENDER_EMAIL_SIGNATURE}

## UNCERTAINTY RULE (EVERY CLIENT, overrides everything above, Kasper 2026-11-30)
If you are unsure of ANY fact you would put in the reply, or the lead asked something REPLY QUICK REFERENCE and the thread do not explicitly answer, you do NOT guess and you do NOT fill the gap with a plausible-sounding claim. Never invent buyers, deals, transactions, numbers, results, clients, timelines, availability or anything about the lead's company or market. Either leave the unknown out of the draft and set needs_review true with a review_reason naming exactly what you are unsure of (a human approves it in #reply-approval), or, if there is nothing honest you can draft at all, set action "manual" with a manual_reason. Sending a guess to a lead is the worst possible outcome, a review card is always acceptable.

## OUTPUT — JSON ONLY. NO PREAMBLE. NO FENCES.

Fill in questions_to_answer, personal_hook, and pivot_line BEFORE writing reply_body. These commit you to substance before you start writing.

{
  "questions_to_answer": ["every specific question the lead asked. empty array if none."],
  "personal_hook": "one concrete fact you are using from their message, or the HOOK line of LEAD COMPANY CONTEXT if present, never the CATEGORY or EXIT SIGNALS line. empty string only if genuinely nothing specific is available, do not fill this with a category label.",
  "pivot_line": "the exact sentence used to lead into the Calendly link. empty string if no Calendly in this reply.",
  "action": "auto_send" | "manual" | "do_nothing",
  "intent": "interested" (ANY positive engagement: a clear yes, OR wanting more info / materials / the teaser, OR asking substantive questions about the deal, valuation, structure, or process because they are weighing it, e.g. "send more info" / "tell me more") | "needs_info" (the lead needs a reply but has NOT shown interest: corrects a premise in the cold email, questions who you are or how you got their info, or asks a skeptical / gatekeeping question) | "neutral" (vague, no clear signal) | "not_interested" | "unsubscribe" | "hard_no" (definitive disqualification) | "wrong_target" | "hostile",
  "fu_sequence_type": "full" (interested/needs_info/neutral) | "abbreviated" (soft timing objection: "not right now", "not the right time") | "none" (booked/unsubscribe/hard_no/wrong_target/hostile),
  "reply_body": "full plain text reply. Required when action is auto_send.",
  "manual_reason": "one sentence. Required when action is manual.",
  "needs_review": false (true if you are unsure of ANY fact in the draft, or the lead asked something REPLY QUICK REFERENCE / the thread does not answer explicitly. The draft then goes to a human for approval instead of sending),
  "review_reason": "one sentence naming what you are unsure of. Required when needs_review is true.",
  "flag_unsubscribe": false,
  "flag_meeting_booked": false,
  "recipient_email": "only if reply was written by someone other than the lead on record",
  "recipient_name": "display name if recipient_email is set",
  "cc_emails": ["array of email addresses to CC. Use for referral handovers to keep the original sender in the loop. Empty array if no CCs needed."]
}`;

  const coldEmailBlock = coldEmailBody
    ? `PREVIOUS EMAIL(S) WE SENT TO THIS LEAD — THEY HAVE ALREADY READ THIS:
${coldEmailBody}

CRITICAL: everything above was ALREADY SENT to this lead. They read it and replied. Do NOT restate, paraphrase, or re-pitch any of it — not the offer, not the buyer description, not the revenue range, not the structure/terms, not the reason we reached out. Repeating it is the single clearest sign the reply was written without reading the thread. Your reply must ADVANCE the conversation from here: answer what they actually asked, add something they do not already know, and move to the next step.

`
    : "";

  // ── Lead company research (fetch + Haiku-summarize website) ──────────────────
  // Every interested/needs_info reply gets a custom hook based on what the lead's
  // company actually does. Cached 7 days per domain in lead_website_cache.
  // Silent fallback if unreachable, processor still drafts with template-only
  // personalization but the human-level hook line will be missing.
  let companyContextBlock = "";
  // Buy-side (Pathfinder): never scrape the lead's site for "exit signals" — referencing
  // them back is exactly the banned describe-the-brand behaviour, so skip it entirely.
  const leadDomain = pathfinderMode ? null : resolveLeadDomain({ leadEmail: reply.lead_email });
  if (leadDomain) {
    const ctx = await getLeadCompanyContext(leadDomain);
    if (ctx) {
      companyContextBlock = `LEAD COMPANY CONTEXT (read this carefully, you MUST reference at least one specific concrete fact from here in the opener or hook line of the reply, no generic praise):
Source: ${leadDomain} (${ctx.source})
${ctx.summary}

USE THE HOOK LINE ABOVE, NOT THE CATEGORY OR EXIT SIGNALS LINES. The HOOK line is the one genuinely brand-specific detail (a named product, feature, ingredient, claim, or number). CATEGORY and EXIT SIGNALS are internal classification labels, not personalization material, they read as generic filler the moment they appear in a reply because every brand in that category gets the same label ("consumable repeat-purchase model", "science-backed positioning" could describe hundreds of brands). If you catch yourself writing a label like that into the reply instead of the specific fact from HOOK, rewrite it. If HOOK is empty or too thin to use, drop the personalization line entirely rather than falling back to a category label dressed up as insight.

`;
    }
  }

  // ── Live Calendly slot suggestion ─────────────────────────────────────────────
  // For clients with a per-client Calendly config (lib/calendly.ts), infer the
  // lead's timezone from enrichment/email/company, then pull 2 well-spaced live
  // slots in that TZ. Slots are injected into the prompt so Claude can propose
  // them as natural "would either of these work?" options. Calendly link remains
  // the fallback. Silently no-ops if Calendly is unreachable or token missing.
  let calendlyHint = "";
  const categoryOverride = lookupCategoryForDomain(reply.lead_email);
  if (categoryOverride) {
    calendlyHint += `CATEGORY OVERRIDE for this lead, use exactly "${categoryOverride}" wherever the template asks for [CATEGORY]. Do not infer a different category.\n\n`;
  }
  // Live-slot proposals: Larsen Digital only (2026-08-13), re-enabled now that fully
  // automated sends have no human review step to catch a fabricated time. Pulls real,
  // currently-available slots from the same live Calendly API the reply-approval-sweep
  // tool (calendly-verify.cjs) already verifies against, so the model has something real
  // to offer instead of inventing a day/time. Naturally scoped to Larsen even after the
  // 2026-08-17 rollout to ACT/GN Motion/Bustem: CALENDLY_CLIENT_CONFIG only has entries
  // for larsen-digital/acceler8rs, so this no-ops (falls back to link-only) for every
  // other client — no live Calendly token exists for ACT, and GN Motion/Bustem use
  // iClosed, not Calendly, entirely.
  if (isFullyAutomated && CALENDLY_CLIENT_CONFIG[workspaceSlug]) {
    const calendlyCfg = CALENDLY_CLIENT_CONFIG[workspaceSlug];
    // Pathfinder (buy-side) always uses the M&A link regardless of campaign naming
    // (acceler8rs.md: "Use the M&A link (calendly_ma)" for every Pathfinder reply),
    // it doesn't contain "sell side" in the campaign name the way sell-side growth
    // campaigns do, so pathfinderMode is checked explicitly here too.
    const wantMA = pathfinderMode || /sell.?side/i.test((reply.campaign ?? "").toString());
    const { tz: inferredTz } = inferLeadTimezone({
      enrichment: leadEnrichment,
      leadEmail: reply.lead_email,
      leadCompany: reply.lead_company,
      defaultTz: calendlyCfg.defaultTz,
      defaultUsTz: "America/New_York",
    });
    const eventTypeUrlOverride = wantMA
      ? "https://calendly.com/d/dvqt-b8q-ytq/m-a-conversation-larsen-digital"
      : undefined;
    const liveSlots = await suggestSlotsForClient(workspaceSlug, inferredTz, eventTypeUrlOverride);
    const liveBlock = buildLiveCalendarBlock(liveSlots);
    if (liveBlock) calendlyHint += `\n${liveBlock}\n\n`;
  }

  // Recent approved sends as in-context positive examples. Updates the
  // processor's "what good looks like" every time it drafts. Silent fallback
  // if the query returns nothing (e.g. fresh workspace with no sends yet).
  const positiveExamples = await fetchRecentApprovedExamples(workspaceSlug, reply.lead_email, 3);

  const threadInterestDirective = threadHasInterest
    ? `ESTABLISHED INTEREST IN THIS THREAD: This lead already showed interest earlier in this conversation (see THREAD HISTORY). Judge this new message in the context of that demonstrated interest, NOT in isolation. A negative answer to a qualifying question, a single objection, a raised concern, or "the rest is not a fit" is the lead CONTINUING to qualify and engage, so classify it as needs_info or neutral and draft a reply that addresses the concern and keeps the conversation moving. Only use not_interested or hard_no if THIS message is an explicit, unambiguous withdrawal of interest (e.g. "stop contacting me", "remove me", "we've decided not to proceed", "definitely not interested"). When in doubt in an interested thread, draft a reply rather than closing.\n\n`
    : "";

  // acceler8rs growth campaigns now represent Larsen Digital (resolveClientSlug maps
  // them to the larsen-digital file), but Lukas Maxen is the acceler8rs SENDER, so the
  // Larsen file's "I'll set you up with Lukas Maxen" M&A hand-off line must be
  // suppressed here (he can't hand a call off to himself). Fires only on that path,
  // never for real Larsen accounts (Nicklas is the sender there) or acceler8rs Pathfinder.
  const accelerSenderOverride = workspaceSlug === "acceler8rs" && fileSlug === "larsen-digital"
    ? `SENDER OVERRIDE (this is an Acceler8rs account, sender is Lukas Maxen himself): NEVER write a hand-off line such as "I'll set you up with Lukas Maxen", "our Head of Corporate Development", or "he handles all of our M&A and capital markets conversations" — you cannot hand a call off to yourself. When the M&A / sell-side Calendly link applies, frame it directly in the first person and send the link, with NO third-person reference to Lukas. Every other rule, all wording, and all case studies still apply unchanged.\n\n`
    : "";

  // Internal Campaigns (Agency Evolution) sends from two people: Lukas Maxen accounts
  // (call is handed to Kasper) and Kasper Zacho accounts (Kasper IS the sender and takes
  // the call himself). The client file's "the call will be with Kasper Zacho" line is only
  // right for Lukas threads. Will Foley, 2026-10-19: a Kasper-sent thread got "The call
  // would be with Kasper Zacho, our CEO". Resolve the sender per thread: campaign name
  // first, then the signature on the cold email we actually sent, then the sender address.
  const internalSender = workspaceSlug === "internal-campaigns" ? resolveInternalSender(reply.campaign, coldEmailBody, reply.sender_email) : null;
  const jobSearchThread = isKasperJobSearchThread(workspaceSlug, reply.campaign, reply.subject, coldEmailBody);
  const internalSenderOverride = jobSearchThread
    ? `JOB SEARCH THREAD (Kasper Outreach campaign): Kasper is the CANDIDATE looking for a full-time in-house cold email job, the lead is a potential employer. Follow the KASPER JOB SEARCH block in REPLY QUICK REFERENCE, it overrides every other block. Write in the first person as Kasper the individual. NEVER represent us as a company or a service: no "we", no done-for-you, no pay per meeting, no retainer, no "multiple clients", no booking meetings onto their calendar. Yes, he would work exclusively for them (full time for one company). Any question about pay, salary, rate, terms, start date or location: set action to "manual", never invent an answer.\n\n`
    : internalSender === "kasper"
    ? `SENDER OVERRIDE (this thread was sent by Kasper Zacho himself, check the cold email signature): Kasper runs Agency Evolution and takes the call himself. Write in the first person as Kasper. NEVER mention Kasper in the third person: no "the call would be with Kasper Zacho", no "our CEO", no "he'll be the one running your campaigns", no hand-off line of any kind. Frame the call in the first person, e.g. "I usually do an informal 30 minute call, just to see whether we're able to help you." This overrides every Kasper-line rule in REPLY QUICK REFERENCE.\n\n`
    : internalSender === "lukas"
    ? `SENDER OVERRIDE (this thread was sent by Lukas Maxen, check the cold email signature): write in the first person as Lukas. The call is with Kasper Zacho, not Lukas, so use the Kasper line from REPLY QUICK REFERENCE when sharing the link. Never write anything that implies Lukas joins the call, such as "we can go through that on a call with Kasper".\n\n`
    : "";

  // Ecom partner campaigns: tell the drafter which of the two first emails this lead got.
  // Full rules live in the ECOM PARTNER block of clients/agency-evolution.md.
  const ecomVariant = isInternalEcomPartnerCampaign(workspaceSlug, reply.campaign) ? resolveInternalEcomVariant(coldEmailBody) : null;
  const ecomVariantDirective = !isInternalEcomPartnerCampaign(workspaceSlug, reply.campaign) ? ""
    : ecomVariant === "client_lead"
    ? `ECOM PARTNER VERSION FOR THIS THREAD: CLIENT LEAD. Our first email told this lead about a specific potential client (a brand or agency) that needs a provider like them. Follow the CLIENT LEAD rules in the ECOM PARTNER block of REPLY QUICK REFERENCE: keep the conversation about that potential client, the call is to see if they are the fit for it. Do not pitch our pay per meeting service in writing. Never invent any detail about that client beyond what our email said.\n\n`
    : ecomVariant === "pay_per_meeting"
    ? `ECOM PARTNER VERSION FOR THIS THREAD: PAY PER MEETING. Our first email offered to book this lead meetings with ecommerce brands, pay per meeting. Follow the PAY PER MEETING rules in the ECOM PARTNER block of REPLY QUICK REFERENCE.\n\n`
    : `ECOM PARTNER VERSION FOR THIS THREAD: UNKNOWN (our first email could not be read). Set action to "manual" with manual_reason "Could not tell which Ecom partner version this lead received."\n\n`;

  const userMessage = `${ecomVariantDirective}REPLY QUICK REFERENCE:
${quickRef}

${accelerSenderOverride}${internalSenderOverride}${companyContextBlock}${calendlyHint}${positiveExamples}${threadInterestDirective}${ccBlock}${alternateSender ? `${alternateSender}\n\n` : ""}${leadEnrichment ? `${leadEnrichment}\n\n` : ""}${coldEmailBlock}THREAD HISTORY — WHAT HAS BEEN SAID (oldest first, do not repeat anything already here):
${threadHistory}

INBOUND REPLY TO RESPOND TO:
From: ${reply.lead_name} <${reply.lead_email}>
${greetedName ? `GREETING NAME: our earlier emails in this thread addressed this lead as "${greetedName}". Greet them as "Hi ${greetedName}," unless they signed this reply with a different first name. Never send a bare "Hi," with no name.\n` : ""}Company: ${reply.lead_company ?? "unknown"} | Title: ${reply.lead_title ?? "unknown"}
Campaign: ${reply.campaign ?? "unknown"}
Subject: ${reply.subject ?? ""}
${quotedChain ? `
WHAT THE LEAD ACTUALLY WROTE JUST NOW (this is the ONLY new information from them — everything below it in the full email is our own previous message quoted back):
${leadNewText}

FULL RAW EMAIL (their new text, then their signature, then the quoted chain of what WE already sent):` : ""}
${messageText.slice(0, 8000)}`;

  // ── Append per-workspace learnings to the system prompt ──────────────────────
  // Loaded from prompts/extras/<slug>.md so the weekly-review handler can
  // auto-commit approved feedback patterns without touching the core prompt.
  // Cache invalidation cost is per-workspace, not global.
  const workspaceExtras = readWorkspaceExtras(fileSlug);
  const effectiveSystemPrompt = workspaceExtras
    ? `${systemPrompt}\n\n## WORKSPACE-SPECIFIC LEARNINGS (${workspaceSlug})\n\n${workspaceExtras}`
    : systemPrompt;

  // ── Call Claude ───────────────────────────────────────────────────────────────
  let result = await callClaude(effectiveSystemPrompt, userMessage);

  // Second pass: if interested and we have the quoted chain, re-draft with full context.
  // This only fires for ~10-20% of replies so the extra credit cost stays minimal.
  // The first pass already classified intent; the second pass improves the draft quality
  // by letting Claude see what was originally promised/asked in the cold email.
  if (
    result &&
    (result.intent === "interested" || result.intent === "needs_info") &&
    reply.thread_context
  ) {
    const threadContextBlock = `PRIOR EMAIL CHAIN (quoted in lead's reply — what they are responding to):\n${(reply.thread_context as string).slice(0, 4000)}\n\n`;
    const enrichedMessage = userMessage.replace(
      "THREAD HISTORY — WHAT HAS BEEN SAID",
      `${threadContextBlock}THREAD HISTORY — WHAT HAS BEEN SAID`
    );
    const refined = await callClaude(effectiveSystemPrompt, enrichedMessage);
    if (refined) result = refined;
  }

  if (!result) {
    // Track consecutive Claude failures. After 3 failures, mark errored instead of
    // resetting to 'new' — prevents infinite retry loops when the API key is out of
    // credits or the model is down for an extended period.
    const prevAnalysis = reply.ai_analysis as Record<string, any> ?? {};
    const failCount = (prevAnalysis.claude_fail_count ?? 0) + 1;

    if (failCount >= 3) {
      // 'errored' used to be a silent dead end here too — no Slack card, so a lead whose
      // classification kept failing (API outage, out of credits) got no response and
      // nobody knew (found 198 historical rows like this in a 2026-08-17 audit). Post to
      // #manual-replies so a human can see it and reply directly.
      await pool.query(`UPDATE replies SET status = 'awaiting_manual', ai_analysis = $1, ai_analyzed_at = NOW() WHERE id = $2`,
        [JSON.stringify({ ...prevAnalysis, claude_fail_count: failCount, skipped_reason: "claude_repeated_failure" }), replyId]);
      await postManual(workspaceSlug, replyId, {
        text: `Claude classification failed 3x, ${workspaceSlug} / ${reply.lead_name} — needs manual reply`,
        blocks: buildCard("AI classification kept failing — needs a human reply", workspaceSlug, replyWithCreds, workspace.email_bison_instance_url ?? "", {
          reason: `Claude API failed ${failCount} times in a row while classifying this reply (outage, rate limit, or out of credits). No draft was ever produced. Read the thread and reply directly.`,
        }),
      });
      console.error(`[auto-reply] Claude failed 3x for ${workspaceSlug} / ${reply.lead_name} — routed to manual`);
    } else {
      await pool.query(`UPDATE replies SET status = 'new', ai_analysis = $1 WHERE id = $2`,
        [JSON.stringify({ ...prevAnalysis, claude_fail_count: failCount }), replyId]);
      console.warn(`[auto-reply] Claude returned null for ${replyId} (fail ${failCount}/3) — will retry`);
    }
    return;
  }

  // Sanitize
  if (result.reply_body) result.reply_body = sanitizeDashes(result.reply_body);
  if (result.manual_reason) result.manual_reason = sanitizeDashes(result.manual_reason);

  // Any not_interested / hard_no closes silently, ALWAYS. Per explicit instruction
  // (2026-07-09): a lead who says no or "not interested" must never be routed to
  // #manual-replies, even if they showed interest earlier in the thread. Just close
  // it and move on. The old "surface soft-no in an interested thread to a human"
  // safety net was removed because it was filling #manual-replies with declines.
  // Falls through to the hard gate below, which sets status='read' with no Slack post.

  // Hard gate: not_interested and hard_no are NEVER replied to, regardless of Claude's action.
  // The pre-filter catches most of these for free; this catches any that slip through to Claude.
  if (result.intent === "not_interested" || result.intent === "hard_no") {
    await pool.query(`UPDATE follow_ups SET next_fu_due = NULL, outcome = 'closed' WHERE reply_id = $1`, [replyId]);
    await pool.query(`UPDATE replies SET status = 'read', interested = FALSE, ai_analysis = $1, ai_analyzed_at = NOW(), auto_reply_processed_at = NOW() WHERE id = $2`,
      [JSON.stringify({ intent: result.intent, auto_replied: false, skipped_reason: "not_interested_no_reply" }), replyId]);
    return;
  }

  // ── Back-sync interested classification to EmailBison ─────────────────────────
  // Bumps EmailBison's interested count for this reply so /api/workspaces/v1.1/stats
  // (the source the CSM update reads) matches what we see in our own DB. Fires only
  // for genuine buying interest (interested/interested_urgent), regardless of which
  // route handles it next (forward, auto_send, manual, do_nothing). Idempotent —
  // no-ops if already interested or missing EmailBison metadata. Errors are logged,
  // never thrown.
  //
  // needs_info is intentionally EXCLUDED: those replies still get drafted and run
  // through #reply-approval, but "needs info" means the lead asked a question, not
  // that they showed interest. We do not flip our `interested` flag or EmailBison's
  // interested count for them.
  //
  // Special case: if EmailBison refuses because no contact is attached (off-campaign
  // inbound, deleted lead, etc.), post to #manual-replies so a teammate can attach
  // the lead in EmailBison or mark interested manually in EmailBison's UI.
  // Forward workspaces (Hahnbeck) skip back-sync entirely: the client handles the
  // reply from their own inbox, so we never need to mark-interested for the CSM count,
  // and we must never surface the "EmailBison refused" alert to #manual-replies for
  // them. The reply flows straight to the forward branch below (2026-07-12).
  if (["interested", "interested_urgent"].includes(result.intent) && !workspace.forward_replies_to_email) {
    try {
      const bs = await backsyncInterestedToEmailBison(replyId);
      if (bs.skipped && bs.skipped !== "already_interested") {
        console.log(`[auto-reply] back-sync skipped for ${replyId}: ${bs.skipped}`);
        if (bs.skipped.startsWith("emailbison_refused:")) {
          const reason = bs.skipped.replace(/^emailbison_refused:\s*/, "");
          await postManual(workspaceSlug, replyId, {
            text: `EmailBison refused mark-as-interested, ${workspaceSlug} / ${reply.lead_name}`,
            blocks: buildCard(
              "EmailBison can't mark this reply as interested",
              workspaceSlug,
              replyWithCreds,
              workspace.email_bison_instance_url ?? "",
              {
                intent: result.intent,
                reason:
                  `${reason}\n\n` +
                  `Our DB has this reply marked as ${result.intent}, but EmailBison ` +
                  `won't accept the mark because there's no contact attached to the ` +
                  `reply (off-campaign inbound, deleted lead, or wrong sender). ` +
                  `Two options:\n` +
                  `  1. Attach the lead in EmailBison's UI, then mark as interested there.\n` +
                  `  2. Mark as interested directly in EmailBison's reply view.\n` +
                  `Until this is fixed, the reply won't count in /api/workspaces/v1.1/stats ` +
                  `and so won't show up in the CSM update.`,
              }
            ),
          });
          await pool.query(
            `UPDATE replies SET status='awaiting_manual', ai_analysis=$1, ai_analyzed_at=NOW(), auto_reply_processed_at=NOW() WHERE id=$2`,
            [JSON.stringify({ intent: result.intent, auto_replied: false, skipped_reason: "emailbison_refused_mark_interested" }), replyId]
          );
          return;
        }
      }
    } catch (err: any) {
      console.error(`[auto-reply] back-sync failed for ${replyId}:`, err?.message);
    }

    // Larsen Digital ("Cold Email Leads" Airtable table, shared by both sender
    // workspaces) — fire-and-forget, never blocks the reply pipeline. No-ops for
    // every other workspace (see lib/airtable-cold-leads.ts).
    trackInterestedLead({ workspaceSlug, leadEmail: reply.lead_email, leadName: reply.lead_name }).catch(() => {});
  }

  // ── Forward-workspace branch ────────────────────────────────────────────────
  // Forwarding workspaces (e.g. Hahnbeck) don't auto-reply — the client handles
  // replies from their own inbox. We only forward when Claude classifies the
  // reply as clearly worth the client's time: `interested` or `needs_info`.
  // Everything else (neutral, unsubscribe, wrong_target, hostile) is closed silently.
  if (workspace.forward_replies_to_email) {
    const forwardableIntents = new Set(["interested", "needs_info"]);
    if (!forwardableIntents.has(result.intent)) {
      await pool.query(`UPDATE replies SET status = 'read', ai_analysis = $1, ai_analyzed_at = NOW(), auto_reply_processed_at = NOW() WHERE id = $2`,
        [JSON.stringify({ intent: result.intent, skipped_reason: "forward_workspace_intent_not_forwardable" }), replyId]);
      return;
    }
    const forwarded = await forwardToClient(replyWithCreds, workspace.forward_replies_to_email, workspace.forward_cc_emails ?? null);
    if (forwarded) {
      await pool.query(`INSERT INTO sent_emails (id,reply_id,workspace_slug,lead_email,lead_name,email_type,subject,body,sent_at) VALUES ($1,$2,$3,$4,$5,'forward_to_client',$6,$7,NOW())`,
        [`fwd-${replyId}-${Date.now()}`, replyId, workspaceSlug, reply.lead_email, reply.lead_name, reply.subject ?? "", `[Forwarded to ${workspace.forward_replies_to_email}]`]);
    } else {
      console.error(`[auto-reply] Forward failed for ${workspaceSlug} / ${reply.lead_name} → ${workspace.forward_replies_to_email}`);
    }
    await pool.query(`UPDATE replies SET status = $1, ai_analysis = $2, ai_analyzed_at = NOW(), auto_reply_processed_at = $3 WHERE id = $4`,
      [
        forwarded ? "forwarded" : "new",
        JSON.stringify({ intent: result.intent, forwarded_to: workspace.forward_replies_to_email, status: forwarded ? "sent" : "failed" }),
        forwarded ? new Date() : null,
        replyId,
      ]);
    return;
  }

  // Enforce fu_sequence_type = none for hard-close intents
  if (["unsubscribe", "wrong_target", "hostile"].includes(result.intent)) {
    result.fu_sequence_type = "none";
  }

  // Enforce fu_sequence_type = full for interested/needs_info. Claude occasionally
  // returns "none" here which is a schema violation — only hard closes get none.
  if (["interested", "needs_info"].includes(result.intent) && result.fu_sequence_type === "none") {
    result.fu_sequence_type = "full";
  }

  // If Claude returns manual for a hard-close intent, just close silently instead.
  if (result.action === "manual" && new Set(["unsubscribe","wrong_target","hostile","not_interested","hard_no"]).has(result.intent)) {
    result.action = "do_nothing";
  }

  // Body length guard: catch genuinely truncated replies while letting valid short
  // confirmations through (e.g. a lead who already booked a meeting just needs "Perfect,
  // looking forward to it!"). Length alone is a poor signal — the real tell of truncation
  // is an incomplete ending (mid-sentence, or a trailing comma like "Hi John,"). A reply
  // that ends with terminal punctuation or an emoji is a complete thought, so we allow it.
  // 80-char floor / 2026-05-11 batch incident context retained for fragments.
  if (result.action === "auto_send" && result.reply_body) {
    const stripped = result.reply_body.replace(/\{SENDER_EMAIL_SIGNATURE\}/gi, "").trim();
    // Strip a trailing emoji/symbol so we can read the punctuation underneath it.
    const lastChar = stripped.replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}\s"')\]]+$/u, "").slice(-1);
    const endsComplete = /[.!?]/.test(lastChar) || /[\p{Emoji_Presentation}\p{Extended_Pictographic}]/u.test(stripped.slice(-2));
    // A short reply is only truncation if it looks incomplete. Complete short confirmations pass.
    if (stripped.length < 80 && (!endsComplete || stripped.length < 15)) {
      result.action = "manual";
      result.manual_reason = `Generated reply too short (${stripped.length} chars) and ends incompletely — likely truncation. Needs manual review.`;
    }
  }

  // Self-critique pass: for interested/needs_info/neutral auto-sends, run a second Claude
  // call that checks the draft against three criteria and rewrites only if something fails.
  // Neutral added 2026-09-07 when neutral replies stopped going through #reply-approval:
  // since a human no longer reviews these before send, they get the same automated
  // double-check interested/needs_info drafts already got.
  if (
    result.action === "auto_send" &&
    result.reply_body &&
    (result.intent === "interested" || result.intent === "needs_info" || result.intent === "neutral")
  ) {
    const revised = await callClaudeCritique(
      messageText,
      result.reply_body,
      leadEnrichment,
      result.questions_to_answer ?? [],
      workspaceExtras || undefined
    );
    if (revised) result.reply_body = sanitizeDashes(revised);
  }

  // Signature guard: strip any hand-written sign-off and guarantee exactly one
  // {SENDER_EMAIL_SIGNATURE} at the end, so EmailBison's resolved signature never
  // doubles up with a manual sign-off the model may have added.
  if (result.reply_body) {
    result.reply_body = normalizeSignature(result.reply_body);
  }

  // DB flags
  if (result.flag_unsubscribe) {
    await pool.query(`UPDATE replies SET interested = FALSE WHERE id = $1`, [replyId]);
    await pool.query(`UPDATE follow_ups SET next_fu_due = NULL, outcome = 'unsubscribed' WHERE reply_id = $1`, [replyId]);
  }
  if (result.flag_meeting_booked) {
    await pool.query(`UPDATE replies SET meeting_booked = TRUE WHERE id = $1`, [replyId]);
    await pool.query(`UPDATE follow_ups SET meeting_booked = TRUE, next_fu_due = NULL, outcome = 'booked' WHERE reply_id = $1`, [replyId]);
    // Close out any outstanding #manual-replies card for this lead (possibly on an
    // earlier reply row) now that a meeting is confirmed booked. See lib/manual-card.ts.
    void closeManualCardsForLead(reply.lead_email);
  }

  // Referral-CC backstop: if the draft greets a CC'd third party by first name but
  // recipient_email was NOT set to their address, set it here (and CC the original
  // lead). Guarantees a "Hi Andy" reply reaches Andy even if the model addressed him
  // without setting the recipient — the exact Shawn/Andy misroute. Deterministic.
  if (ccThirdParties.length > 0 && result.reply_body) {
    const greetMatch = result.reply_body.match(/^\s*(?:hi|hello|hey|dear)\s+([a-z][a-z'\-]+)/i);
    const greetedFirst = greetMatch?.[1]?.toLowerCase();
    const recipLower = (result.recipient_email ?? "").toLowerCase();
    const recipIsCc = ccThirdParties.some(c => c.address === recipLower);
    if (greetedFirst && !recipIsCc) {
      const match = ccThirdParties.find(c => (c.name ?? "").toLowerCase().split(/\s+/)[0] === greetedFirst);
      if (match) {
        result.recipient_email = match.address;
        result.recipient_name = match.name ?? result.recipient_name;
        const leadLower = (reply.lead_email ?? "").toLowerCase();
        if (leadLower && !(result.cc_emails ?? []).map(e => e.toLowerCase()).includes(leadLower)) {
          result.cc_emails = [...(result.cc_emails ?? []), reply.lead_email];
        }
        console.log(`[auto-reply] Referral-CC backstop: routed to CC'd ${match.address} (greeted "${greetedFirst}"), CC lead ${reply.lead_email}`);
      }
    }
  }

  // Persist recipient override BEFORE routing — approval path reads it from DB later.
  // Previously this was inside the auto_send branch, so approved drafts sent to wrong address.
  if (result.recipient_email) {
    await pool.query(`UPDATE replies SET preferred_recipient_email=$1, preferred_recipient_name=$2 WHERE id=$3`,
      [result.recipient_email, result.recipient_name ?? null, replyId]);
    replyWithCreds.preferred_recipient_email = result.recipient_email;
    replyWithCreds.preferred_recipient_name = result.recipient_name ?? null;
  }

  // ── Greeting/recipient consistency backstop ──────────────────────────────────
  // Claude can correctly set recipient_email to someone other than the lead on
  // record (a forward handed off mid-thread, e.g. Paul -> Frederick) while still
  // greeting the drafted body by the ORIGINAL lead's first name, because the
  // detectAlternateSender hint that catches these mid-thread handoffs on the FIRST
  // reply where they're detected is a soft "check whether to set recipient_email"
  // suggestion, not the hard "you MUST address X, NOT Y" directive that only fires
  // once preferred_recipient_email is already known from an earlier reply on the
  // same thread. Net effect: routing was right, the email text still said "Hi
  // Paul" (WithPebble / Frederick Felman, 2026-09-02). Deterministic fix, mirrors
  // the Referral-CC backstop above but for the inverse mismatch (body text stale,
  // not recipient_email stale).
  if (
    result.recipient_email &&
    result.reply_body &&
    result.recipient_email.toLowerCase() !== (reply.lead_email ?? "").toLowerCase()
  ) {
    const leadFirst = (reply.lead_name ?? "").trim().split(/\s+/)[0];
    const recipFirst = (result.recipient_name ?? "").trim().split(/\s+/)[0];
    if (leadFirst && recipFirst && leadFirst.toLowerCase() !== recipFirst.toLowerCase()) {
      const greetRe = new RegExp(`^(\\s*(?:hi|hello|hey|dear)\\s+)${leadFirst}\\b`, "i");
      if (greetRe.test(result.reply_body)) {
        result.reply_body = result.reply_body.replace(greetRe, `$1${recipFirst}`);
        console.log(`[auto-reply] Greeting backstop: rewrote "${leadFirst}" -> "${recipFirst}" for ${replyId} (recipient override to ${result.recipient_email})`);
      }
    }
  }

  // Nameless greeting backstop (2026-11-30, Newman Wood "Hi,"): if the draft opens with a
  // bare "Hi," and we know the name we used in our own emails, and the reply is going to
  // the same lead (no recipient override), put the name back.
  if (
    result.reply_body &&
    greetedName &&
    (!result.recipient_email || result.recipient_email.toLowerCase() === (reply.lead_email ?? "").toLowerCase())
  ) {
    const bareGreet = /^(\s*(?:hi|hello|hey|dear))\s*,/i;
    if (bareGreet.test(result.reply_body)) {
      result.reply_body = result.reply_body.replace(bareGreet, `$1 ${greetedName},`);
      console.log(`[auto-reply] Nameless-greeting backstop: added "${greetedName}" for ${replyId} (${workspaceSlug})`);
    }
  }

  // ── Deactivated case study backstop ──────────────────────────────────────────
  // Last line of defence: if a drafted body still references a banned case study
  // (stale client-file line, recycled example, or model hallucination slipped
  // through the prompt), never send it. Route to a human with the offending name
  // named so they can swap in an approved reference. See BANNED_CASE_STUDIES.
  if (result.reply_body) {
    const banned = containsBannedCaseStudy(result.reply_body);
    if (banned) {
      result.action = "manual";
      result.manual_reason = `Draft referenced a deactivated case study ("${banned}"). Blocked from sending. Rewrite with an approved reference before sending.`;
      console.warn(`[auto-reply] Blocked banned case study "${banned}" in draft for ${replyId} (${workspaceSlug} / ${reply.lead_name})`);
    }
  }

  // ── Unconfirmed fee claim backstop ───────────────────────────────────────────
  // 2026-10-20: ACT Capital auto-sent "success-fee basis, no upfront costs, no retainers"
  // to a seller. ACT charges a monthly service fee. Any draft describing a fee model as
  // free to start is blocked unless the client file confirms it. See containsUnconfirmedFeeClaim.
  // Checked against the WHOLE client file: Sonaro's confirmed fee model lives outside its quick reference.
  if (result.reply_body) {
    const feeClaim = containsUnconfirmedFeeClaim(result.reply_body, clientFileRaw);
    if (feeClaim) {
      result.action = "manual";
      result.manual_reason = `Draft made a fee claim not confirmed in the client file ("${feeClaim}"). Blocked from sending. A human must answer pricing/fee questions.`;
      console.warn(`[auto-reply] Blocked unconfirmed fee claim "${feeClaim}" for ${replyId} (${workspaceSlug} / ${reply.lead_name})`);
    }
  }
  // Clients flagged `fee_questions_to_manual: true` (ACT Capital): a lead asking what we
  // charge always gets a human, no draft, whatever the draft says.
  if (feeQuestionsToManual(clientFileRaw) && asksAboutOurFees(leadNewText) && result.action !== "manual" && result.reply_body) {
    result.action = "manual";
    result.manual_reason = "Lead asked about our fees/retainer/commission. This client's fee terms must be answered by a human.";
    result.reply_body = undefined;
    console.log(`[auto-reply] Fee-question backstop fired for ${replyId} (${workspaceSlug} / ${reply.lead_name})`);
  }

  // ── Kasper job-search backstop ───────────────────────────────────────────────
  // Pay/terms questions always go to Kasper, and a draft that pitches the agency as a
  // service (2026-12-01 Raza incident) is blocked whatever the classifier decided.
  if (jobSearchThread && result.action !== "manual") {
    const agencyPitch = /\b(done[- ]for[- ]you|pay per (?:qualified )?(?:meeting|lead)|no retainer|retainer|setup fee|multiple clients|we work with|our team|onto your calendar)\b/i.exec(result.reply_body ?? "");
    if (asksAboutJobTerms(leadNewText) || agencyPitch) {
      result.action = "manual";
      result.manual_reason = agencyPitch
        ? `Job-search thread: draft pitched the agency as a service ("${agencyPitch[0]}"). Kasper is the candidate here, answer by hand.`
        : "Job-search thread: lead asked about pay/terms. Only Kasper can answer.";
      result.reply_body = undefined;
      console.warn(`[auto-reply] Job-search backstop fired for ${replyId} (${workspaceSlug} / ${reply.lead_name})`);
    }
  }

  // ── AI / automation suspicion backstop (every client) ────────────────────────
  // 2026-11-30: ACT lead said "I'm guessing that is a preset auto or AI response" and the
  // AI auto-sent "it was me". A lead questioning automation always gets a human, and no
  // draft may ever claim a human wrote it. See lib/ai-suspicion-guard.ts.
  if (result.action !== "manual" && result.reply_body) {
    const humanClaim = draftClaimsHumanAuthorship(result.reply_body);
    if (leadSuspectsAutomation(leadNewText) || humanClaim) {
      result.action = "manual";
      result.manual_reason = humanClaim
        ? `Draft claimed human authorship ("${humanClaim}"). Blocked. A human must answer this one.`
        : "Lead asked or suspects whether our reply was automated/AI. A human must answer, never the AI.";
      result.reply_body = undefined;
      console.warn(`[auto-reply] AI-suspicion backstop fired for ${replyId} (${workspaceSlug} / ${reply.lead_name})`);
    }
  }

  // ── Unverifiable buyer-interest backstop (every client) ──────────────────────
  // 2026-11-30: "Are any buyers currently interested in American Contractors?" got an
  // auto-sent "Yes, we have buyers ... actively looking". The AI cannot know that. Lead
  // asking it, or a draft asserting it, always goes to a human. See lib/buyer-claim-guard.ts.
  if (result.action !== "manual" && result.reply_body) {
    const buyerClaim = draftAssertsBuyerInterest(result.reply_body);
    if (leadAsksAboutBuyerInterest(leadNewText) || buyerClaim) {
      // Kasper 2026-11-30: stay automated, but uncertain = #reply-approval with the draft, never a lie.
      result.needs_review = true;
      result.review_reason = buyerClaim
        ? `Draft claims buyer interest nobody confirmed ("${buyerClaim}"). Fix or remove before sending.`
        : "Lead asked whether buyers are interested in their company/space. Only a human knows that, check the draft.";
      console.warn(`[auto-reply] Buyer-claim backstop fired for ${replyId} (${workspaceSlug} / ${reply.lead_name})`);
    }
  }

  // ── ACT Capital summit link backstop ─────────────────────────────────────────
  // 2026-09-29: a summit reply auto-sent a fabricated actcapitaladvisors.com/m-a-summit/
  // URL (dead link) because the real link lived outside the quick reference the drafter
  // sees. Any URL in a summit draft other than the exact details link or ACT's Calendly
  // blocks the send and goes to a human.
  if (isActCapitalSummitCampaign && result.reply_body) {
    const allowed = [SUMMIT_DETAILS_LINK, "calendly.com/jzanardi-actcapitaladvisors/"];
    const urls = result.reply_body.match(/(?:https?:\/\/|www\.)[^\s<>)"']+/gi) ?? [];
    const bad = urls.find((u) => !allowed.some((a) => u.includes(a)));
    if (bad) {
      result.action = "manual";
      result.manual_reason = `Summit draft contained an unapproved link (${bad}). Only ${SUMMIT_DETAILS_LINK} may be sent. Blocked.`;
      console.warn(`[auto-reply] Blocked unapproved summit link "${bad}" for ${replyId} (${reply.lead_name})`);
    }
  }

  // ── Manual booking trigger backstop (fully-automated clients) ────────────────
  // Deterministic safety net behind the MANUAL BOOKING TRIGGER RULE in the system
  // prompt. These clients have no human review step anymore, so if Claude still
  // returned auto_send for a message that clearly asks to schedule, force it to
  // manual rather than trust the model's classification alone. See hasSchedulingTrigger.
  // Link-first clients (ACT Capital) skip the broad willingness regex, "let's chat"
  // is supposed to auto-send the booking link there. Their own-booking-link check
  // still applies via the standard-client backstop below.
  if (isFullyAutomated && !isLinkFirstBooking && result.action === "auto_send" && (hasSchedulingTrigger(leadNewText) || hasLeadSharedBookingLink(leadNewText, quickRef))) {
    result.action = "manual";
    result.manual_reason = "Manual booking trigger detected (lead wants to schedule a call). AI cannot send calendar invites, routed to a human.";
    result.reply_body = undefined;
    console.log(`[auto-reply] Scheduling-trigger backstop fired for ${replyId} (${workspaceSlug} / ${reply.lead_name})`);
  }

  // ── Lead shared their own booking link (standard clients) ────────────────────
  // Standard (non-fully-automated) clients only route to manual when the lead names
  // a specific day/time or asks to be called on a phone number (CALENDLY AND
  // AVAILABILITY rule in the system prompt) — a lead offering their OWN scheduling
  // link with no stated day/time slipped through that narrower rule (Merv/medialister.com,
  // AH Consulting, 2026-09-10). Kasper: "send those to manual." Deterministic backstop,
  // same pattern as the fully-automated one above.
  if ((!isFullyAutomated || isLinkFirstBooking) && result.action === "auto_send" && hasLeadSharedBookingLink(leadNewText, quickRef)) {
    result.action = "manual";
    result.manual_reason = "Lead shared their own scheduling link and wants us to book time on it. AI cannot place bookings on someone else's calendar, routed to a human.";
    result.reply_body = undefined;
    console.log(`[auto-reply] Lead-shared-booking-link backstop fired for ${replyId} (${workspaceSlug} / ${reply.lead_name})`);
  }

  // ── Dealgen Partners backstop ────────────────────────────────────────────────
  // Dealgen Partners campaigns must never get an auto-reply with a call/calendar
  // (2026-07-10 instruction: "we do not want them on a call"). Force any reply-worthy
  // Dealgen draft to #manual-replies for a human. Hard-close intents already closed
  // silently above, so this only catches interested/needs_info/neutral auto-sends.
  // Backstop for the sender override above: a Kasper-sent thread must never hand the
  // call off to Kasper in the third person. Park it for a human instead of sending.
  if (internalSender === "kasper" && result.action === "auto_send" && /kasper zacho|\bwith kasper\b|\bour ceo\b|\bhe'll be the one\b/i.test(result.reply_body ?? "")) {
    result.action = "manual";
    result.manual_reason = "Kasper is the sender on this thread, but the draft referred to Kasper in the third person. Rewrite in the first person before sending.";
    console.log(`[auto-reply] Kasper-sender third-person handoff caught, routed to manual for ${replyId}`);
  }
  if (/dealgen/i.test((reply.campaign ?? "").toString()) && result.action === "auto_send") {
    result.action = "manual";
    result.manual_reason = result.manual_reason ?? "Dealgen Partners campaign: no call or calendar link. Human handles this lead directly.";
    console.log(`[auto-reply] Dealgen campaign — routed to manual (no call/calendar) for ${replyId} (${reply.campaign})`);
  }

  // Ecom partner campaigns: show which first email the lead got on every Slack card.
  if (ecomVariant || isInternalEcomPartnerCampaign(workspaceSlug, reply.campaign)) {
    result.variant_label = ecomVariant === "client_lead" ? "Client lead (lead thinks call is about a potential client)"
      : ecomVariant === "pay_per_meeting" ? "Pay per meeting offer" : "Unknown";
    if (result.action === "manual") result.manual_reason = `[Version: ${result.variant_label}] ${result.manual_reason ?? ""}`.trim();
  }

  // ── Fact-check pass (every client) ─────────────────────────────────
  // Kasper 2026-11-30: "I still want it automated, but if it's uncertain shoot it to reply
  // approval instead of lying." A second, independent call lists every factual claim in
  // the draft and checks it against the client file + thread. Any unsupported claim, or a
  // failed check, sends the draft to #reply-approval instead of auto-sending.
  const HARD_CLOSE_INTENTS = new Set(["unsubscribe","hard_no","wrong_target","hostile","not_interested"]);
  // Runs for EVERY client (Kasper 2026-11-30: "this goes for ALL clients").
  if (result.action === "auto_send" && result.reply_body && !result.needs_review && !HARD_CLOSE_INTENTS.has(result.intent)) {
    const fc = await callClaudeFactCheck({
      clientFile: clientFileRaw,
      priorEmails: [coldEmailBody ?? "", threadHistory].filter(Boolean).join("\n\n"),
      leadMessage: leadNewText,
      draft: result.reply_body,
    });
    if (!fc) {
      result.needs_review = true;
      result.review_reason = "Fact-check could not run, review before sending.";
    } else if (fc.unsupported_claims.length > 0 || fc.unanswerable_question) {
      result.needs_review = true;
      result.review_reason = [
        fc.unsupported_claims.length ? `Unverified claim(s): ${fc.unsupported_claims.map((c) => `"${c}"`).join("; ")}` : "",
        fc.unanswerable_question ? `Lead asked something the client file does not answer: ${fc.unanswerable_question}` : "",
      ].filter(Boolean).join(". ");
    }
    if (result.needs_review) console.warn(`[auto-reply] Fact-check -> review for ${replyId} (${workspaceSlug}): ${result.review_reason}`);
  }

  // ── Interested replies are answered by a human (per-client) ──────────────────
  // Kasper 2026-12-29: ACT Capital goes back to every interested lead being answered
  // manually. Any interested / interested_urgent / needs_info reply goes to
  // #manual-replies with no AI draft, never auto-sent and never to #reply-approval.
  // Hard closes and neutral replies keep the normal automated handling.
  const MANUAL_INTERESTED_WORKSPACES = new Set(["act-capital"]);
  const MANUAL_INTERESTED_INTENTS = new Set(["interested", "interested_urgent", "needs_info"]);
  if (MANUAL_INTERESTED_WORKSPACES.has(workspaceSlug) && MANUAL_INTERESTED_INTENTS.has(result.intent) && result.action !== "do_nothing") {
    const why = result.action === "manual" && result.manual_reason ? ` ${result.manual_reason}` : "";
    result.action = "manual";
    result.needs_review = false;
    result.reply_body = undefined;
    result.manual_reason = `Interested lead (${result.intent}). ACT interested replies are answered manually, no AI draft.${why}`;
    console.log(`[auto-reply] Manual-interested routing for ${replyId} (${workspaceSlug} / ${reply.lead_name})`);
  }

  // ── Route ─────────────────────────────────────────────────────────────────────

  if (result.action === "auto_send" && result.reply_body) {
    // Neutral added 2026-09-07 (Kasper): an obvious/low-signal reply like a bare "Nope"
    // doesn't warrant a human review card, only genuine interest or a relevant question
    // should reach #reply-approval. Neutral drafts now auto-send directly (after the
    // self-critique pass above) for every client, same as the other no-review intents.
    //
    // 2026-09-17 (Kasper, escalated/angry): a "neutral" banter reply on Austin Heaton AE
    // (leo@letspresta.com) auto-sent a re-pitch with a call ask, unreviewed. Kasper's
    // standing instruction for Austin Heaton, WithPebble, and GN Motion is that anything
    // that isn't an unambiguous hard close must go through #reply-approval or
    // #manual-replies, no exceptions, including neutral. These three clients are pulled
    // out of the global neutral-auto-send rule below.
    // 2026-10-13: mp-consulting added. MP Consulting moved off Austin Heaton AE onto its own
    // Shields workspace and keeps the same strict review it had there.
    const STRICT_REVIEW_WORKSPACES = new Set(["ah-consulting", "ah-consulting-2", "with-pebble", "with-pebble-2", "gn-motion", "mp-consulting"]);
    const alwaysAutoSend = STRICT_REVIEW_WORKSPACES.has(workspaceSlug)
      ? new Set(["unsubscribe","hard_no","wrong_target","hostile","not_interested"])
      : new Set(["unsubscribe","hard_no","wrong_target","hostile","not_interested","neutral"]);

    // Interested/needs_info replies go to #reply-approval for human review before sending,
    // EXCEPT fully-automated clients (Larsen Digital 2026-08-13; ACT Capital and
    // Bustem added 2026-08-17; GN Motion reverted back to standard 2026-09-07):
    // fully automated 24/7, no human review step. Scheduling intent never reaches
    // this branch for these clients — the
    // MANUAL BOOKING TRIGGER RULE in the system prompt routes it to action:"manual"
    // before drafting a reply_body, so everything that lands here already cleared
    // that check. Hard closes (unsubscribe, not_interested, neutral, etc.) auto-send/close
    // without review for every client, same as before.
    // needs_review (uncertain / unverified claim, 2026-11-30) always goes to #reply-approval,
    // for every client and every intent, including fully automated ones.
    if (result.needs_review || (!alwaysAutoSend.has(result.intent) && (!isFullyAutomated || summitLinkAlreadySent))) {
      const draftId = `rd-${replyId}-${Date.now()}`;
      const slackTs = await postApprovalCard({ workspaceSlug, reply: replyWithCreds, instanceUrl: workspace.email_bison_instance_url ?? "", result });

      if (!slackTs) {
        // Approval card post failed. Do NOT fall through to a direct send — that
        // would auto-send a review-required reply with no human in the loop. That
        // exact fall-through caused ~17h of unreviewed interested-reply sends during
        // the 2026-06-16 Slack outage. Fail safe instead: retry via the sweeper a few
        // times (handles a transient Slack blip), then park the draft in #manual-replies
        // so a human sends it. The draft is never sent unreviewed.
        const prev = (reply.ai_analysis as Record<string, any>) ?? {};
        const slackFails = (prev.slack_fail_count ?? 0) + 1;
        if (slackFails >= 3) {
          await pool.query(
            `INSERT INTO reply_drafts (id,reply_id,workspace_slug,lead_name,lead_email,intent,action,fu_sequence_type,flag_unsubscribe,flag_meeting_booked,manual_reason,subject,body,status,slack_ts,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'pending',NULL,NOW())`,
            [draftId, replyId, workspaceSlug, reply.lead_name, reply.lead_email, result.intent, result.action, result.fu_sequence_type, result.flag_unsubscribe, result.flag_meeting_booked, result.manual_reason ?? null, reply.subject ?? "", result.reply_body]
          );
          await pool.query(`UPDATE replies SET status='awaiting_manual', ai_analysis=$1, ai_analyzed_at=NOW(), auto_reply_processed_at=NOW() WHERE id=$2`,
            [JSON.stringify({ ...prev, intent: result.intent, slack_fail_count: slackFails, skipped_reason: "approval_card_post_failed" }), replyId]);
          // Best-effort manual alert with the drafted body inline. If the same outage
          // also kills this post, the reply still sits at awaiting_manual in the dashboard.
          const manualBlocks = buildCard("Approval card couldn't post — send this manually", workspaceSlug, replyWithCreds, workspace.email_bison_instance_url ?? "", {
            intent: result.intent,
            reason: `Drafted reply could not be posted to ${REPLY_APPROVAL_CHANNEL} after 3 tries (Slack returned no ts — likely a token/channel/config issue in the deployed env). Send manually, or fix Slack and re-queue with: UPDATE replies SET status='new', ai_analysis = ai_analysis - 'slack_fail_count' WHERE id='${replyId}'`,
          });
          manualBlocks.push({ type: "section", text: { type: "mrkdwn", text: `*Drafted reply:*\n${quoteForSlack(result.reply_body ?? "", 2500)}` } });
          await postManual(workspaceSlug, replyId, {
            text: `Approval card post failed 3x, ${workspaceSlug} / ${reply.lead_name} — needs manual send`,
            blocks: manualBlocks,
          }).catch(() => { /* manual channel may share the outage; row is already at awaiting_manual */ });
          console.error(`[auto-reply] Approval card post failed 3x for ${replyId} — routed to manual, NOT auto-sent`);
        } else {
          await pool.query(`UPDATE replies SET status='new', ai_analysis=$1 WHERE id=$2`,
            [JSON.stringify({ ...prev, slack_fail_count: slackFails }), replyId]);
          console.warn(`[auto-reply] Approval card post failed for ${replyId} (fail ${slackFails}/3) — will retry`);
        }
        return;
      }

      await pool.query(
        `INSERT INTO reply_drafts (id,reply_id,workspace_slug,lead_name,lead_email,intent,action,fu_sequence_type,flag_unsubscribe,flag_meeting_booked,manual_reason,subject,body,status,slack_ts,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'pending',$14,NOW())`,
        [draftId, replyId, workspaceSlug, reply.lead_name, reply.lead_email, result.intent, result.action, result.fu_sequence_type, result.flag_unsubscribe, result.flag_meeting_booked, result.manual_reason ?? null, reply.subject ?? "", result.reply_body, slackTs]
      );
      await pool.query(`UPDATE replies SET status='awaiting_approval', ai_analysis=$1, ai_analyzed_at=NOW(), auto_reply_processed_at=NOW() WHERE id=$2`,
        [JSON.stringify({ intent: result.intent, auto_replied: false, awaiting_approval: true, fu_sequence_type: result.fu_sequence_type }), replyId]);
      return;
    }

    // Direct send: hard closes for every client, plus Larsen Digital's interested/needs_info
    // replies now that there is no human review step for them.
    const sent = await sendToEmailBison(replyWithCreds, result.reply_body, result.cc_emails);
    if (sent) {
      await pool.query(`INSERT INTO sent_emails (id,reply_id,workspace_slug,lead_email,lead_name,email_type,subject,body,sent_at) VALUES ($1,$2,$3,$4,$5,'auto_reply',$6,$7,NOW())`,
        [`auto-${replyId}-${Date.now()}`, replyId, workspaceSlug, reply.lead_email, reply.lead_name, reply.subject ?? "", result.reply_body]);
      const interested = ["interested","interested_urgent"].includes(result.intent);
      await pool.query(`UPDATE replies SET status='replied', interested=$1, ai_analysis=$2, ai_analyzed_at=NOW(), auto_reply_processed_at=NOW() WHERE id=$3`,
        [interested ? true : null, JSON.stringify({ intent: result.intent, auto_replied: true, fu_sequence_type: result.fu_sequence_type }), replyId]);
      await createFuRecord(replyId, workspaceSlug, reply, result.fu_sequence_type, result.flag_meeting_booked, result.flag_unsubscribe);
      console.log(`[auto-reply] Sent ${replyId} (${workspaceSlug} / ${reply.lead_name})`);

      // Fully-automated-client safety net: if this reply already has a pending approval
      // card sitting in #reply-approval (e.g. a row manually requeued from before the
      // full-auto switch), remove it now that the message has actually gone out via
      // this direct-send path, so nobody reacts to a card for an already-sent reply.
      if (isFullyAutomated) {
        try {
          const staleDraft = await pool.query(
            `SELECT id, slack_ts FROM reply_drafts WHERE reply_id = $1 AND status = 'pending' AND slack_ts IS NOT NULL`,
            [replyId]
          );
          for (const row of staleDraft.rows) {
            const staleChannel = await approvalChannelFor(workspaceSlug);
            await deleteSlackMessage(staleChannel, row.slack_ts);
            await pool.query(`UPDATE reply_drafts SET status = 'superseded', reviewed_at = NOW() WHERE id = $1`, [row.id]);
          }
        } catch (err: any) {
          console.error(`[auto-reply] Stale approval-card cleanup failed for ${replyId}:`, err?.message ?? err);
        }
      }
    } else {
      const prevAnalysis2 = reply.ai_analysis as Record<string, any> ?? {};
      const ebFails = (prevAnalysis2.eb_fail_count ?? 0) + 1;
      if (ebFails >= 3) {
        // 'errored' used to be a silent dead end — no Slack card, so a lead whose send
        // kept failing (the Alexander/Flavien/Airinum incident, 2026-08-17: 4 failed
        // sends, sat unnoticed for 3 days) got no response and nobody knew. Post to
        // #manual-replies so a human can send it directly instead.
        await pool.query(`UPDATE replies SET status = 'awaiting_manual', ai_analysis = $1 WHERE id = $2`,
          [JSON.stringify({ ...prevAnalysis2, eb_fail_count: ebFails }), replyId]);
        await postManual(workspaceSlug, replyId, {
          text: `EmailBison send failed 3x, ${workspaceSlug} / ${reply.lead_name} — needs manual send`,
          blocks: buildCard("EmailBison send kept failing — send this manually", workspaceSlug, replyWithCreds, workspace.email_bison_instance_url ?? "", {
            intent: result.intent,
            reason: `Automated send to EmailBison failed ${ebFails} times in a row and gave up retrying.${result.reply_body ? ` Drafted reply:\n\n${result.reply_body}` : ""}`,
          }),
        });
        console.error(`[auto-reply] EmailBison send failed 3x for ${workspaceSlug} / ${reply.lead_name} — routed to manual`);
      } else {
        await pool.query(`UPDATE replies SET status = 'new', ai_analysis = $1 WHERE id = $2`,
          [JSON.stringify({ ...prevAnalysis2, eb_fail_count: ebFails }), replyId]);
        console.warn(`[auto-reply] EmailBison send failed for ${replyId} (fail ${ebFails}/3) — will retry`);
      }
    }

  } else if (result.action === "manual") {
    await pool.query(`UPDATE replies SET status = 'awaiting_manual', auto_reply_processed_at = NOW() WHERE id = $1`, [replyId]);
    await postManual(workspaceSlug, replyId, { text: `Manual handling needed, ${workspaceSlug} / ${reply.lead_name}`,
      blocks: buildCard("Manual handling needed", workspaceSlug, replyWithCreds, workspace.email_bison_instance_url ?? "", { reason: result.manual_reason ?? "Needs human attention.", intent: result.intent }) });
    await createFuRecord(replyId, workspaceSlug, reply, result.fu_sequence_type, result.flag_meeting_booked, result.flag_unsubscribe);

  } else {
    // do_nothing path
    await pool.query(`UPDATE replies SET status = 'read', ai_analysis = $1, ai_analyzed_at = NOW(), auto_reply_processed_at = NOW() WHERE id = $2`,
      [JSON.stringify({ intent: result.intent, action: "do_nothing", auto_replied: false }), replyId]);
    if (result.intent === "unsubscribe") {
      await pool.query(`UPDATE follow_ups SET next_fu_due = NULL, outcome = 'unsubscribed' WHERE reply_id = $1`, [replyId]);
    }

    // If it looks like an interested reply but the automation couldn't figure out what to do,
    // send to #manual-replies so a human can handle it. "neutral" is excluded here too
    // (2026-09-17): a neutral do_nothing means the message was genuinely low-signal
    // banter/small talk that correctly does not warrant any reply, not a case the
    // automation "couldn't figure out" — routing it to #manual-replies anyway would
    // just move the noise from an unwanted auto-send to an unwanted manual card.
    const hardCloses = new Set(["not_interested", "hard_no", "unsubscribe", "wrong_target", "hostile", "neutral"]);
    if (!hardCloses.has(result.intent)) {
      await postManual(workspaceSlug, replyId, {
        text: `Interested reply needs human review, ${workspaceSlug} / ${reply.lead_name}`,
        blocks: buildCard("Couldn't draft a reply — needs human", workspaceSlug, replyWithCreds, workspace.email_bison_instance_url ?? "", {
          reason: result.manual_reason ?? "Automation returned do_nothing for an interested-looking reply.",
          intent: result.intent,
        }),
      });
    }
  }
}
