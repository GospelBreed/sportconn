import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { replyInThread } from "@/lib/db";
import { useCreateLeadContact } from "@/hooks/queries";
import { useToast } from "@/components/ui/Toast";
import { Button, Textarea } from "@/components/ui/primitives";
import { Icon } from "@/components/ui/Icon";
import type { EmailReply } from "@/types";

const ADDRESS_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const bare = (v: string) => v.match(ADDRESS_RE)?.[0].toLowerCase() ?? null;

/** Our own addresses never go on CC (the send-email function drops them too). */
const isOwn = (a: string) => /^reply\+/.test(a) || /(^|\.)sportconn\.com$/.test(a.split("@")[1] ?? "");

export interface Participant {
  email: string;
  display: string;
  name: string;
  onLead: boolean;
}

/** People on the incoming reply besides the sender and us: who an answer can copy. */
export function threadParticipants(r: EmailReply): Participant[] {
  const sender = r.from_email.toLowerCase();
  const leadAddresses = new Set(
    [r.leads?.email ?? "", ...(r.leads?.contacts ?? []).map((c) => c.email ?? "")]
      .flatMap((v) => v.match(new RegExp(ADDRESS_RE, "g")) ?? [])
      .map((a) => a.toLowerCase()),
  );
  const out: Participant[] = [];
  for (const raw of [...(r.to_addresses ?? []), ...(r.cc_addresses ?? [])]) {
    const email = bare(String(raw));
    if (!email || email === sender || isOwn(email) || out.some((p) => p.email === email)) continue;
    const name = String(raw).replace(/<[^>]*>/, "").replace(/"/g, "").trim();
    out.push({ email, display: String(raw).trim(), name: name && name.toLowerCase() !== email ? name : "", onLead: leadAddresses.has(email) });
  }
  return out;
}

const subjectFor = (s?: string | null) => {
  const t = (s ?? "").trim();
  if (!t) return "Re: your email";
  return /^re\s*:/i.test(t) ? t : `Re: ${t}`;
};

/** Compose an answer that goes out in the same conversation, copying the people they copied. */
export function ThreadReply({ r, onDone, onCancel }: { r: EmailReply; onDone: () => void; onCancel: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const addContact = useCreateLeadContact();
  const participants = useMemo(() => threadParticipants(r), [r]);
  // Other addresses saved on the lead: can be copied in too (unticked by default).
  const leadOthers = useMemo(() => {
    const skip = new Set([r.from_email.toLowerCase(), ...participants.map((p) => p.email)]);
    const out: string[] = [];
    for (const v of [r.leads?.email ?? "", ...(r.leads?.contacts ?? []).map((c) => c.email ?? "")]) {
      for (const a of (v.match(new RegExp(ADDRESS_RE, "g")) ?? []).map((x) => x.toLowerCase())) {
        if (!skip.has(a) && !isOwn(a) && !out.includes(a)) out.push(a);
      }
    }
    return out;
  }, [r, participants]);
  const [cc, setCc] = useState<string[]>(() => participants.map((p) => p.email));
  const [body, setBody] = useState(r.suggested_response ?? "");
  const [quote, setQuote] = useState(true);
  const [sending, setSending] = useState(false);
  const [idemKey] = useState(() => crypto.randomUUID());
  const [added, setAdded] = useState<string[]>([]);

  const toggle = (email: string) => setCc((cur) => (cur.includes(email) ? cur.filter((e) => e !== email) : [...cur, email]));

  const saveContact = (p: Participant) => {
    if (!r.lead_id) return;
    addContact.mutate(
      { lead_id: r.lead_id, full_name: p.name || p.email.split("@")[0], email: p.email, relevance: `Copied into the email thread by ${r.from_name || r.from_email}` },
      {
        onSuccess: () => {
          setAdded((a) => [...a, p.email]);
          qc.invalidateQueries({ queryKey: ["email-replies"] });
          toast.success(`${p.name || p.email} added as a contact`);
        },
        onError: (e) => toast.error(e instanceof Error ? e.message : "Could not add the contact"),
      },
    );
  };

  const send = async () => {
    if (!body.trim()) return toast.error("Write your reply first");
    setSending(true);
    try {
      const res = await replyInThread({ reply_id: r.id, body: body.trim(), cc, include_quote: quote, idempotency_key: idemKey });
      ["email-replies", "outreach", "activities", "sales-scorecard", "leads"].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
      if (r.lead_id) qc.invalidateQueries({ queryKey: ["lead", r.lead_id] });
      if (res.warning) toast.info(res.warning);
      else toast.success(cc.length ? `Reply sent to ${r.from_email}, copying ${cc.length === 1 ? cc[0] : `${cc.length} people`}` : `Reply sent to ${r.from_email}`);
      onDone();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not send the reply");
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="mt-3 space-y-3 rounded-control border border-primary/30 bg-primary/5 p-3">
      <div className="space-y-1 text-xs">
        <p>
          <span className="font-semibold text-muted">To </span>
          <span className="text-ink">{r.from_name ? `${r.from_name} <${r.from_email}>` : r.from_email}</span>
        </p>
        <p>
          <span className="font-semibold text-muted">Subject </span>
          <span className="text-ink">{subjectFor(r.subject)}</span>
        </p>
      </div>

      {participants.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-xs font-semibold text-muted">Copy in (they were on the email)</p>
          {participants.map((p) => (
            <div key={p.email} className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <label className="flex min-w-0 items-center gap-2">
                <input type="checkbox" checked={cc.includes(p.email)} onChange={() => toggle(p.email)} className="h-4 w-4 accent-primary" />
                <span className="truncate text-body">
                  {p.name ? `${p.name} ` : ""}
                  <span className="text-muted">&lt;{p.email}&gt;</span>
                </span>
              </label>
              {p.onLead || added.includes(p.email) ? (
                <span className="text-xs text-muted">Saved on the lead</span>
              ) : (
                <button
                  type="button"
                  onClick={() => saveContact(p)}
                  disabled={addContact.isPending}
                  className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline disabled:opacity-50"
                >
                  <Icon name="plus" size={12} /> Add as contact
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {leadOthers.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-xs font-semibold text-muted">Also copy (saved on the lead)</p>
          {leadOthers.map((email) => (
            <label key={email} className="flex items-center gap-2 text-sm text-body">
              <input type="checkbox" checked={cc.includes(email)} onChange={() => toggle(email)} className="h-4 w-4 accent-primary" />
              {email}
            </label>
          ))}
        </div>
      )}

      <Textarea
        value={body}
        onChange={(e) => setBody(e.target.value)}
        rows={7}
        placeholder="Write your reply…"
        aria-label="Your reply"
      />
      {r.suggested_response && body === r.suggested_response && (
        <p className="text-xs text-warning">This is the AI's suggestion. Read it and change anything that isn't right before sending.</p>
      )}

      <label className="flex items-center gap-2 text-xs text-body">
        <input type="checkbox" checked={quote} onChange={() => setQuote(!quote)} className="h-4 w-4 accent-primary" />
        Include their message below my reply
      </label>

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-xs text-muted">Goes out in the same conversation, from the same sender as the first email. Their answer comes back here.</p>
        <span className="flex gap-2">
          <Button size="sm" variant="secondary" onClick={onCancel} disabled={sending}>
            Cancel
          </Button>
          <Button size="sm" onClick={send} loading={sending}>
            <Icon name="mail" size={13} /> Send reply
          </Button>
        </span>
      </div>
    </div>
  );
}
