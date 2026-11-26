// Sportconn CRM — send-email Edge Function
//
// Sends a one-to-one email to a lead (or one of the lead's contacts) through
// Resend, then logs it as an outbound `outreach` row so it shows on the lead's
// timeline and counts on the sponsor scorecard.
//
// Every database read/write runs with the CALLER's JWT, so RLS applies exactly
// as it does in the app: the caller must be able to read the lead and write
// outreach. The Resend key lives only in this function's secrets.
//
// Guards:
//   • caller must be signed in and have write access (viewers can't send)
//   • recipient must be an address already on the lead or its contacts —
//     this is not a general-purpose mail relay
//   • leads marked "do not email" and suppressed addresses/domains are refused
//   • per-user daily cap (EMAIL_DAILY_LIMIT, default 100)
//
// Emails go out as plain text, from "<sender name> at SportConn" on the
// EMAIL_FROM address, with Reply-To set to the sender's login email.
//
// Reply in thread (0014): with `reply_id` instead of `lead_id`/`to`/`subject`,
// the email answers an incoming reply in the same conversation:
//   • To is the person who replied; CC may only be people who were on their
//     email (To/CC), or addresses on the lead — still not a general relay
//   • Subject "Re: …" and In-Reply-To / References from their Message-ID
//   • From the same person as the queue email they answered (its approver),
//     Reply-To that email's reply+<token> address (REPLY_DOMAIN), so their
//     next answer comes back to the CRM
//   • their message is quoted underneath unless include_quote is false
//   • logged on the lead's timeline and the reply is marked handled
//
// Deploy:
//   supabase secrets set RESEND_API_KEY=re_... EMAIL_FROM="SportConn Partnerships <partnerships@your-verified-domain>"
//   supabase functions deploy send-email
//
// (SUPABASE_URL and SUPABASE_ANON_KEY are injected by the platform.)

import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import { bareAddress, isOwnAddress, replySubject, threadHeaders, threadParticipants, withQuote } from "../_shared/thread.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const EMAIL_FROM = Deno.env.get("EMAIL_FROM") ?? "";
const DAILY_LIMIT = Number(Deno.env.get("EMAIL_DAILY_LIMIT") ?? "100");
const REPLY_DOMAIN = (Deno.env.get("REPLY_DOMAIN") ?? "").trim().toLowerCase();
/** Our own domains: never copied on an answer. */
const OWN_DOMAINS = [REPLY_DOMAIN, (EMAIL_FROM.match(/@([^>\s]+)/)?.[1] ?? "").toLowerCase()].filter(Boolean);

const MAX_SUBJECT = 200;
const MAX_BODY = 20_000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

/** Lead email fields sometimes hold several addresses ("a@x.com / b@y.com"). */
function addressesIn(value: string | null | undefined): string[] {
  return (value ?? "").match(EMAIL_RE)?.map((a) => a.toLowerCase()) ?? [];
}

/**
 * "Ada Obi at SportConn <partnerships@…>" — a person's name reads as one-to-one
 * mail (better inbox placement than a team name). Falls back to EMAIL_FROM.
 */
function fromFor(senderName: string | null | undefined): string {
  const address = EMAIL_FROM.match(/<([^>]+)>/)?.[1] ?? EMAIL_FROM.trim();
  const name = (senderName ?? "").replace(/["<>\\\r\n]/g, "").trim();
  return name ? `"${name} at SportConn" <${address}>` : EMAIL_FROM;
}

type Db = ReturnType<SupabaseClient["schema"]>;
type Caller = { id: string; email?: string; user_metadata?: Record<string, unknown> | null };

async function sentToday(db: Db, userId: string): Promise<number> {
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  const { count, error } = await db
    .from("outreach")
    .select("id", { count: "exact", head: true })
    .eq("created_by", userId)
    .eq("channel", "email")
    .eq("direction", "outbound")
    .not("external_id", "is", null)
    .gte("occurred_at", since);
  if (error) throw error;
  return count ?? 0;
}

/** Answer an incoming reply in the same thread (see the header comment). */
async function replyInThread(db: Db, caller: Caller, body: Record<string, unknown>): Promise<Response> {
  const replyId = String(body.reply_id ?? "");
  const answer = String(body.body ?? "").trim();
  if (!answer) return json({ error: "Write your reply before sending." }, 400);
  if (answer.length > MAX_BODY) return json({ error: "That reply is too long to send." }, 400);

  const { data: reply, error: rErr } = await db
    .from("email_replies")
    .select("id, lead_id, email_message_id, from_email, from_name, to_addresses, cc_addresses, subject, body_text, received_at, message_id, references_header")
    .eq("id", replyId)
    .maybeSingle();
  if (rErr) throw rErr;
  if (!reply) return json({ error: "That reply no longer exists." }, 404);
  if (!reply.lead_id) {
    return json({ error: "This reply isn't linked to a lead, so it can't be answered from the CRM. Answer it from your email app." }, 409);
  }

  const { data: lead, error: leadErr } = await db
    .from("leads")
    .select("id, email, email_opt_out, contacts:lead_contacts(email)")
    .eq("id", reply.lead_id)
    .maybeSingle();
  if (leadErr) throw leadErr;
  if (!lead) return json({ error: "That lead no longer exists." }, 404);
  if (lead.email_opt_out) {
    return json({ error: "This lead asked not to be emailed. Turn off “Do not email” on the lead first if that has changed." }, 409);
  }

  const to = bareAddress(reply.from_email);
  if (!to) return json({ error: "This reply has no address to answer." }, 400);

  // CC: only people already on their email, or saved on the lead.
  const onThread = new Set(threadParticipants({ from: reply.from_email, to: reply.to_addresses, cc: reply.cc_addresses }, OWN_DOMAINS));
  const onLead = new Set([
    ...addressesIn(lead.email),
    ...((lead.contacts ?? []) as { email: string | null }[]).flatMap((c) => addressesIn(c.email)),
  ]);
  const requested = Array.isArray(body.cc) ? body.cc.map((c) => bareAddress(c)).filter((c): c is string => !!c) : [...onThread];
  const cc: string[] = [];
  for (const a of requested) {
    if (a === to || cc.includes(a) || isOwnAddress(a, OWN_DOMAINS)) continue;
    if (!onThread.has(a) && !onLead.has(a)) {
      return json({ error: `${a} wasn't on this conversation or saved on the lead, so it can't be copied in.` }, 400);
    }
    cc.push(a);
  }
  if (cc.length > 10) return json({ error: "Copy in at most 10 people." }, 400);

  for (const a of [to, ...cc]) {
    const { data: suppressed, error: supErr } = await db.rpc("is_suppressed", { p_email: a });
    if (supErr) throw supErr;
    if (suppressed) return json({ error: `${a} is on the do-not-contact list, so it can't be emailed. Untick it and try again.` }, 409);
  }

  if ((await sentToday(db, caller.id)) >= DAILY_LIMIT) {
    return json({ error: `You've reached today's limit of ${DAILY_LIMIT} emails. Try again tomorrow.` }, 429);
  }

  // Same sender as the email they answered (its approver), and its reply-capture address.
  let senderName: string | null = null;
  let replyTo: string | undefined = caller.email ?? undefined;
  if (reply.email_message_id) {
    const { data: original } = await db.from("email_messages").select("reply_token, reviewed_by").eq("id", reply.email_message_id).maybeSingle();
    if (original?.reviewed_by) {
      const { data: approver } = await db.from("users").select("full_name").eq("id", original.reviewed_by).maybeSingle();
      senderName = (approver?.full_name ?? "").trim() || null;
    }
    if (REPLY_DOMAIN && original?.reply_token) replyTo = `reply+${original.reply_token}@${REPLY_DOMAIN}`;
  }
  if (!senderName) {
    const { data: profile } = await db.from("users").select("full_name").eq("id", caller.id).maybeSingle();
    const metaName = caller.user_metadata?.full_name;
    senderName = profile?.full_name ?? (typeof metaName === "string" ? metaName : null);
  }

  const subject = replySubject(reply.subject);
  const fromLine = reply.from_name ? `${reply.from_name} <${to}>` : to;
  const text =
    body.include_quote === false
      ? answer
      : withQuote(answer, { from: fromLine, receivedAt: reply.received_at, text: reply.body_text ?? "" });

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      "Content-Type": "application/json",
      "Idempotency-Key": typeof body.idempotency_key === "string" ? body.idempotency_key.slice(0, 256) : crypto.randomUUID(),
    },
    body: JSON.stringify({
      from: fromFor(senderName),
      to: [to],
      ...(cc.length ? { cc } : {}),
      reply_to: replyTo,
      subject,
      text,
      headers: threadHeaders(reply.message_id, reply.references_header),
    }),
  });
  const sent = await res.json().catch(() => ({}));
  if (!res.ok || !sent?.id) {
    const reason = typeof sent?.message === "string" ? sent.message : `status ${res.status}`;
    console.error("resend error (thread reply)", res.status, reason);
    return json({ error: `The email provider refused the message: ${reason}` }, 502);
  }

  const now = new Date().toISOString();
  const [{ error: logErr }, { error: handledErr }] = await Promise.all([
    db.from("outreach").insert({
      lead_id: lead.id,
      channel: "email",
      direction: "outbound",
      outcome: "sent",
      subject,
      body: cc.length ? `(Copied: ${cc.join(", ")})\n\n${answer}` : answer,
      recipient: to,
      external_id: sent.id,
      created_by: caller.id,
    }),
    db.from("email_replies").update({ handled: true, handled_by: caller.id, handled_at: now }).eq("id", reply.id),
  ]);
  if (logErr || handledErr) {
    console.error("thread reply bookkeeping failed", logErr?.message, handledErr?.message);
    return json({ data: { id: sent.id, logged: !logErr }, warning: "Reply sent, but the CRM couldn't fully record it. Check the lead's timeline." });
  }
  return json({ data: { id: sent.id, logged: true, cc } });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  if (!RESEND_API_KEY || !EMAIL_FROM) {
    return json({ error: "Email isn't set up yet. Add the RESEND_API_KEY and EMAIL_FROM secrets in Supabase." }, 503);
  }

  try {
    const authHeader = req.headers.get("Authorization") ?? "";
    const jwt = authHeader.replace(/^Bearer\s+/i, "");
    if (!jwt) return json({ error: "Please sign in again." }, 401);

    // A client that acts as the caller: RLS applies to everything below.
    const asCaller = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: `Bearer ${jwt}` } },
      auth: { persistSession: false },
    });
    const { data: who, error: whoErr } = await asCaller.auth.getUser(jwt);
    if (whoErr || !who.user) return json({ error: "Your session has expired. Please sign in again." }, 401);
    const db = asCaller.schema("sportconn");

    const { data: canWrite, error: cwErr } = await db.rpc("can_write");
    if (cwErr) throw cwErr;
    if (!canWrite) return json({ error: "Your role can't send emails." }, 403);

    const body = await req.json().catch(() => ({}));
    if (body.reply_id) return await replyInThread(db, who.user, body);
    const leadId = String(body.lead_id ?? "");
    const to = String(body.to ?? "").trim().toLowerCase();
    const subject = String(body.subject ?? "").trim();
    const text = String(body.body ?? "").trim();

    if (!leadId) return json({ error: "Choose a lead to email." }, 400);
    if (!subject) return json({ error: "Add a subject." }, 400);
    if (!text) return json({ error: "Write the email before sending." }, 400);
    if (subject.length > MAX_SUBJECT) return json({ error: `Keep the subject under ${MAX_SUBJECT} characters.` }, 400);
    if (text.length > MAX_BODY) return json({ error: "That email is too long to send." }, 400);

    const { data: lead, error: leadErr } = await db
      .from("leads")
      .select("id, full_name, email, email_opt_out, contacts:lead_contacts(email)")
      .eq("id", leadId)
      .maybeSingle();
    if (leadErr) throw leadErr;
    if (!lead) return json({ error: "That lead no longer exists." }, 404);
    if (lead.email_opt_out) {
      return json({ error: "This lead asked not to be emailed. Turn off “Do not email” on the lead first if that has changed." }, 409);
    }

    const allowed = new Set([
      ...addressesIn(lead.email),
      ...((lead.contacts ?? []) as { email: string | null }[]).flatMap((c) => addressesIn(c.email)),
    ]);
    if (!to || !allowed.has(to)) {
      return json({ error: "Send only to an email address saved on this lead or its contacts." }, 400);
    }

    // Permanent do-not-contact list (0006): the address or its domain.
    const { data: suppressed, error: supErr } = await db.rpc("is_suppressed", { p_email: to });
    if (supErr) throw supErr;
    if (suppressed) {
      return json({ error: "This address is on the do-not-contact list (unsubscribed, opted out or blocked). It can't be emailed." }, 409);
    }

    const since = new Date(Date.now() - 24 * 3600_000).toISOString();
    const { count, error: countErr } = await db
      .from("outreach")
      .select("id", { count: "exact", head: true })
      .eq("created_by", who.user.id)
      .eq("channel", "email")
      .eq("direction", "outbound")
      .not("external_id", "is", null)
      .gte("occurred_at", since);
    if (countErr) throw countErr;
    if ((count ?? 0) >= DAILY_LIMIT) {
      return json({ error: `You've reached today's limit of ${DAILY_LIMIT} emails. Try again tomorrow.` }, 429);
    }

    const replyTo = who.user.email ?? undefined;
    const { data: profile } = await db.from("users").select("full_name").eq("id", who.user.id).maybeSingle();
    const senderName = profile?.full_name ?? (who.user.user_metadata as Record<string, unknown> | null)?.full_name;
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        "Content-Type": "application/json",
        "Idempotency-Key": typeof body.idempotency_key === "string" ? body.idempotency_key.slice(0, 256) : crypto.randomUUID(),
      },
      // Plain text only: it reads as a personal email, not a marketing one.
      body: JSON.stringify({
        from: fromFor(typeof senderName === "string" ? senderName : null),
        to: [to],
        reply_to: replyTo,
        subject,
        text,
      }),
    });
    const sent = await res.json().catch(() => ({}));
    if (!res.ok || !sent?.id) {
      const reason = typeof sent?.message === "string" ? sent.message : `status ${res.status}`;
      console.error("resend error", res.status, reason);
      return json({ error: `The email provider refused the message: ${reason}` }, 502);
    }

    const { error: logErr } = await db.from("outreach").insert({
      lead_id: lead.id,
      channel: "email",
      direction: "outbound",
      outcome: "sent",
      subject,
      body: text,
      recipient: to,
      external_id: sent.id,
      created_by: who.user.id,
    });
    if (logErr) {
      console.error("outreach log failed", logErr.message);
      return json({ data: { id: sent.id, logged: false }, warning: "Email sent, but it couldn't be added to the timeline." });
    }

    return json({ data: { id: sent.id, logged: true } });
  } catch (e) {
    console.error("send-email failed", e instanceof Error ? e.message : e);
    return json({ error: "Something went wrong sending the email. Please try again." }, 500);
  }
});
