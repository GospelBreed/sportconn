import { addressedToDomain, addressList, bareAddress, cleanMessageId, headerValue, isOwnAddress, replySubject, threadHeaders, threadParticipants, withQuote } from "./thread.ts";

function assert(cond: unknown, msg: string) {
  if (!cond) throw new Error(msg);
}
const eq = (a: unknown, b: unknown, msg: string) => assert(JSON.stringify(a) === JSON.stringify(b), `${msg}: ${JSON.stringify(a)}`);

Deno.test("bareAddress / addressList", () => {
  eq(bareAddress('"Andrew Ade" <Andrew@Ecovis.com>'), "andrew@ecovis.com", "bare");
  eq(bareAddress("nobody"), null, "none");
  eq(addressList(["Andrew <a@x.com>", "it@x.com", "junk"]), ["Andrew <a@x.com>", "it@x.com"], "array");
  eq(addressList('"Obi, Ada" <ada@x.com>, b@y.com'), ['"Obi, Ada" <ada@x.com>', "b@y.com"], "string with quoted comma");
  eq(addressList([{ email: "c@z.com", name: "C" }]), ["c@z.com"], "objects");
  eq(addressList(null), [], "null");
});

Deno.test("headerValue: object or list, any case", () => {
  eq(headerValue({ "Message-ID": "<a@b>" }, "message-id"), "<a@b>", "object");
  eq(headerValue([{ name: "References", value: "<x@y>" }], "references"), "<x@y>", "list");
  eq(headerValue(undefined, "references"), null, "missing");
});

Deno.test("cleanMessageId", () => {
  eq(cleanMessageId(" <CAF123@mail.gmail.com> "), "<CAF123@mail.gmail.com>", "bracketed");
  eq(cleanMessageId("CAF123@mail.gmail.com"), "<CAF123@mail.gmail.com>", "bare");
  eq(cleanMessageId("not an id\r\nBcc: evil@x.com"), null, "header injection refused");
  eq(cleanMessageId(""), null, "empty");
});

Deno.test("threadHeaders", () => {
  eq(threadHeaders("<m3@x>", "<m1@x> <m2@x>"), { "In-Reply-To": "<m3@x>", References: "<m1@x> <m2@x> <m3@x>" }, "chain");
  eq(threadHeaders("<m1@x>", "<m1@x>"), { "In-Reply-To": "<m1@x>", References: "<m1@x>" }, "no duplicate");
  eq(threadHeaders(null, "<m1@x>"), {}, "no id, no headers");
  const many = Array.from({ length: 30 }, (_, i) => `<r${i}@x>`).join(" ");
  assert(threadHeaders("<last@x>", many).References.split(" ").length === 20, "capped at 20");
});

Deno.test("replySubject", () => {
  eq(replySubject("Client document requests at Ecovis OUC"), "Re: Client document requests at Ecovis OUC", "adds Re");
  eq(replySubject("Re: Client document requests"), "Re: Client document requests", "keeps one Re");
  eq(replySubject("RE : hi"), "RE : hi", "any case");
  eq(replySubject(""), "Re: your email", "empty");
});

Deno.test("threadParticipants: drops the sender and our own addresses", () => {
  const own = ["contact.techiebreed.org"];
  eq(
    threadParticipants(
      {
        from: "Andrew <andrew@ecovis.com>",
        to: ["reply+0b6a0d2e-1111-2222-3333-444455556666@contact.techiebreed.org", "david@contact.techiebreed.org"],
        cc: ["IT Desk <it@ecovis.com>", "andrew@ecovis.com", "IT@ecovis.com"],
      },
      own,
    ),
    ["it@ecovis.com"],
    "only the IT person",
  );
  assert(isOwnAddress("reply+abc@anything.com", []), "reply+ is always ours");
  assert(!isOwnAddress("it@ecovis.com", own), "theirs");
});

Deno.test("withQuote", () => {
  const t = withQuote("Thanks Andrew.\n", { from: "Andrew <andrew@ecovis.com>", receivedAt: "2026-11-26T09:30:00Z", text: "Dear David,\n\nI have copied our IT person." });
  assert(t.startsWith("Thanks Andrew.\n\nOn 26 Nov 2026"), t);
  assert(t.includes("Andrew <andrew@ecovis.com> wrote:\n> Dear David,\n>\n> I have copied our IT person."), t);
});

Deno.test("addressedToDomain", () => {
  const d = "contact.techiebreed.org";
  assert(addressedToDomain([["reply+0f8e2c1a-1111-2222-3333-444455556666@contact.techiebreed.org"]], d) === true, "reply address on To");
  assert(addressedToDomain([["Ada <ada@x.com>"], "David <reply+abc@Contact.TechieBreed.org>"], d) === true, "on CC, mixed case, string list");
  assert(addressedToDomain([[{ email: "david@contact.techiebreed.org" }]], d) === true, "object entries");
  assert(addressedToDomain([["reply+abc@contact.tsamgnt.com"], []], d) === false, "another CRM's reply domain");
  assert(addressedToDomain([["x@evil-contact.techiebreed.org.example.com"]], d) === false, "look-alike domain");
  assert(addressedToDomain([["someone@techiebreed.org"]], d) === false, "parent domain is not the reply domain");
  assert(addressedToDomain([undefined, null, []], d) === null, "no addresses at all");
});
