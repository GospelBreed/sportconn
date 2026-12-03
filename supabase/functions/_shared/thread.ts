// Pure helpers for answering a reply in the same email thread (0015).
// No I/O, no env — unit-tested in thread_test.ts. Used by send-email (sending
// the answer) and email-engine (reading CC / Message-ID off incoming replies).

const ADDRESS_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

/** The bare, lower-cased address in `"Ada Obi" <ada@x.com>` (or null). */
export function bareAddress(value: unknown): string | null {
  const m = String(value ?? "").match(ADDRESS_RE);
  return m ? m[0].toLowerCase() : null;
}

/** Resend gives lists as arrays or comma-separated strings; returns display strings. */
export function addressList(value: unknown): string[] {
  const parts = Array.isArray(value)
    ? value.map((v) => (typeof v === "object" && v !== null ? String((v as Record<string, unknown>).email ?? (v as Record<string, unknown>).address ?? "") : String(v ?? "")))
    : typeof value === "string"
      ? value.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)
      : [];
  return parts.map((p) => p.trim()).filter((p) => bareAddress(p) !== null).slice(0, 50);
}

/** A header from Resend's `headers`, which may be an object or a [{name, value}] list. */
export function headerValue(headers: unknown, name: string): string | null {
  const want = name.toLowerCase();
  if (Array.isArray(headers)) {
    for (const h of headers) {
      if (h && typeof h === "object" && String((h as Record<string, unknown>).name ?? "").toLowerCase() === want) {
        return String((h as Record<string, unknown>).value ?? "") || null;
      }
    }
    return null;
  }
  if (headers && typeof headers === "object") {
    for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
      if (k.toLowerCase() === want) return (Array.isArray(v) ? String(v[0] ?? "") : String(v ?? "")) || null;
    }
  }
  return null;
}

/** A single Message-ID in angle brackets, or null if it doesn't look like one. */
export function cleanMessageId(value: unknown): string | null {
  const s = String(value ?? "").trim();
  const m = s.match(/<[^<>\s]{3,250}>/);
  if (m) return m[0];
  return /^[^<>\s]{3,250}@[^<>\s]+$/.test(s) ? `<${s}>` : null;
}

/** In-Reply-To / References for an answer to `messageId` (keeps the last 20 ids). */
export function threadHeaders(messageId: string | null | undefined, references: string | null | undefined): Record<string, string> {
  const id = cleanMessageId(messageId);
  if (!id) return {};
  const refs = (String(references ?? "").match(/<[^<>\s]{3,250}>/g) ?? []).filter((r) => r !== id);
  return { "In-Reply-To": id, References: [...refs.slice(-19), id].join(" ") };
}

/** "Re: <subject>" without stacking "Re: Re:". */
export function replySubject(subject: string | null | undefined): string {
  const s = String(subject ?? "").replace(/[\r\n]+/g, " ").trim();
  if (!s) return "Re: your email";
  return /^re\s*:/i.test(s) ? s.slice(0, 200) : `Re: ${s}`.slice(0, 200);
}

/** True for our own addresses (the reply-capture domain, the sending domain), which never go on CC. */
export function isOwnAddress(address: string, ownDomains: string[]): boolean {
  const a = address.toLowerCase();
  if (/^reply\+/.test(a)) return true;
  const domain = a.split("@")[1] ?? "";
  return ownDomains.some((d) => d && (domain === d.toLowerCase()));
}

/**
 * Who else was on the incoming reply: its To and CC minus the sender and our
 * own addresses, de-duplicated. These are the only extra people an answer may copy.
 */
export function threadParticipants(r: { from: string; to: unknown; cc: unknown }, ownDomains: string[]): string[] {
  const sender = bareAddress(r.from);
  const out: string[] = [];
  for (const raw of [...addressList(r.to), ...addressList(r.cc)]) {
    const a = bareAddress(raw);
    if (!a || a === sender || isOwnAddress(a, ownDomains) || out.includes(a)) continue;
    out.push(a);
  }
  return out;
}

/** The answer's text with their message quoted underneath, the way mail apps do it. */
export function withQuote(answer: string, original: { from: string; receivedAt: string; text: string }): string {
  const when = new Date(original.receivedAt);
  const date = Number.isNaN(when.getTime())
    ? ""
    : when.toLocaleString("en-GB", { timeZone: "Africa/Lagos", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const quoted = original.text
    .trim()
    .slice(0, 8000)
    .split(/\r?\n/)
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
  return `${answer.trimEnd()}\n\nOn ${date ? `${date}, ` : ""}${original.from} wrote:\n${quoted}`;
}

/**
 * Whether an incoming email was addressed (To, CC or BCC) to `domain`.
 * One Resend account can serve several CRMs and every webhook sees every
 * inbound email, so each CRM keeps only mail sent to its own reply domain.
 * Returns null when the lists hold no addresses at all (nothing to judge by).
 */
export function addressedToDomain(lists: unknown[], domain: string): boolean | null {
  const want = domain.trim().toLowerCase();
  let seen = false;
  for (const list of lists) {
    for (const raw of addressList(list)) {
      const a = bareAddress(raw);
      if (!a) continue;
      seen = true;
      if (a.split("@")[1] === want) return true;
    }
  }
  return seen ? false : null;
}
