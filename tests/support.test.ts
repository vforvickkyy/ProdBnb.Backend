import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { ROLE_PERMISSIONS } from "../src/modules/admin/permissions";
import { pushPresentationFor } from "../src/modules/notifications/notification.service";
import { autoReplyText, previewOf } from "../src/modules/support/support.service";
import { searchScore, searchTerms, snippetOf } from "../src/modules/support/help.service";
import { adminClient, createTestUser, deleteTestUser, TestUser } from "./setup";

/** Help & Support: FAQs, contact reasons, support chats and the team's inbox. Local Supabase stack. */
const app = createApp();
const auth = (user: TestUser) => ({ Authorization: `Bearer ${user.accessToken}` });
const SUPPORT = { "X-ProdBnb-Capabilities": "support" };

describe("help & support: pure helpers", () => {
  it("builds the automatic reply from the settings", () => {
    expect(autoReplyText("Thanks! Your chat number is {ref}. We reply {hours}.", "SUP-1001", "10am–7pm")).toBe(
      "Thanks! Your chat number is SUP-1001. We reply 10am–7pm."
    );
  });

  it("previews messages and photos", () => {
    expect(previewOf("  Hello\n\nthere  ", 0)).toBe("Hello there");
    expect(previewOf("", 1)).toBe("Photo");
    expect(previewOf("", 3)).toBe("3 photos");
    expect(previewOf("x".repeat(200), 0, 20)).toHaveLength(20);
  });

  it("ranks questions above answers in search", () => {
    const terms = searchTerms("refund cancelled booking");
    expect(terms.length).toBeGreaterThan(0);
    const inQuestion = searchScore({ question: "How do refunds work?", answer: "Money goes back." }, terms);
    const inAnswer = searchScore({ question: "Payments", answer: "A refund is sent when a booking is cancelled." }, terms);
    const none = searchScore({ question: "Parking", answer: "Ask your host." }, terms);
    expect(inQuestion).toBeGreaterThan(0);
    expect(inAnswer).toBeGreaterThan(0);
    expect(none).toBe(0);
    expect(snippetOf("First paragraph.\n\nSecond paragraph.", 140)).toBe("First paragraph.");
    expect(snippetOf("word ".repeat(60), 140).endsWith("…")).toBe(true);
  });

  it("groups support pushes per chat", () => {
    expect(pushPresentationFor({ type: "support_reply", entity_type: "support_ticket", entity_id: "abc" }).threadId).toBe("support-abc");
  });

  it("only super admins and support can answer chats", () => {
    expect(ROLE_PERMISSIONS.support).toContain("support.manage");
    expect(ROLE_PERMISSIONS.super_admin).toContain("support.manage");
    expect(ROLE_PERMISSIONS.finance).not.toContain("support.manage");
    expect(ROLE_PERMISSIONS.moderator).not.toContain("support.manage");
  });
});

describe("help & support: API", () => {
  let customer: TestUser;
  let other: TestUser;
  let agent: TestUser;
  let finance: TestUser;
  let generalTopicId: string;
  let urgentTopicId: string;
  let hostTopicId: string;
  let ticketId: string;
  let ticketRef: string;
  let firstArticleSlug: string;
  let firstArticleId: string;

  async function makeAdmin(user: TestUser, teamRole: "support" | "finance") {
    const { error } = await adminClient.from("user_roles").insert({ user_id: user.id, role: "admin" });
    if (error) throw error;
    const { error: e2 } = await adminClient.from("admin_team_members").update({ team_role: teamRole }).eq("user_id", user.id);
    if (e2) throw e2;
  }

  beforeAll(async () => {
    [customer, other, agent, finance] = await Promise.all([createTestUser(), createTestUser(), createTestUser(), createTestUser()]);
    await makeAdmin(agent, "support");
    await makeAdmin(finance, "finance");
    await adminClient.from("profiles").update({ first_name: "Priya" }).eq("id", agent.id);
    await adminClient.from("profiles").update({ first_name: "Asha", last_name: "Rao" }).eq("id", customer.id);
    const { data: topics } = await adminClient.from("support_topics").select("id, slug");
    const bySlug = new Map((topics ?? []).map((t) => [t.slug as string, t.id as string]));
    generalTopicId = bySlug.get("account")!;
    urgentTopicId = bySlug.get("location-problem")!;
    hostTopicId = bySlug.get("payouts")!;
  });

  afterAll(async () => {
    const ids = [customer, other, agent, finance].map((u) => u.id);
    await adminClient.from("support_tickets").delete().in("user_id", ids);
    await adminClient.from("notifications").delete().in("user_id", ids);
    await adminClient.from("email_outbox").delete().in("user_id", ids);
    await adminClient.from("faq_categories").delete().eq("slug", "test-category");
    await Promise.all([customer, other, agent, finance].map((u) => deleteTestUser(u.id)));
  });

  // -- FAQs ------------------------------------------------------------------------------------------

  it("shows the help centre to everyone, split by side", async () => {
    const booker = await request(app).get("/v1/help?audience=booker");
    expect(booker.status).toBe(200);
    const slugs = (booker.body.data.categories as { slug: string }[]).map((c) => c.slug);
    expect(slugs).toContain("booking");
    expect(slugs).not.toContain("payouts");
    expect(booker.body.data.popular.length).toBeGreaterThan(0);

    const host = await request(app).get("/v1/help?audience=host");
    expect((host.body.data.categories as { slug: string }[]).map((c) => c.slug)).toContain("payouts");
  });

  it("searches articles and opens one by slug", async () => {
    const res = await request(app).get("/v1/help/articles?search=refund");
    expect(res.status).toBe(200);
    expect(res.body.data.length).toBeGreaterThan(0);
    firstArticleSlug = res.body.data[0].slug;
    firstArticleId = res.body.data[0].id;
    const one = await request(app).get(`/v1/help/articles/${firstArticleSlug}`);
    expect(one.status).toBe(200);
    expect(one.body.data.answer.length).toBeGreaterThan(20);
    expect((await request(app).get("/v1/help/articles/no-such-article")).status).toBe(404);
  });

  it("never mentions fees in the help centre", async () => {
    const { data } = await adminClient.from("faq_articles").select("question, answer");
    for (const a of data ?? []) {
      expect(`${a.question} ${a.answer}`.toLowerCase()).not.toMatch(/\bfees?\b|commission/);
    }
  });

  it("records one helpful vote per person", async () => {
    expect((await request(app).post(`/v1/help/articles/${firstArticleId}/feedback`).send({ helpful: true })).status).toBe(400);
    expect((await request(app).post(`/v1/help/articles/${firstArticleId}/feedback`).send({ helpful: true, voter_id: "device-12345678" })).status).toBe(200);
    expect((await request(app).post(`/v1/help/articles/${firstArticleId}/feedback`).set(auth(customer)).send({ helpful: false })).status).toBe(200);
    expect((await request(app).post(`/v1/help/articles/${firstArticleId}/feedback`).set(auth(customer)).send({ helpful: true })).status).toBe(200);
    const { data } = await adminClient.from("faq_votes").select("voter, helpful").eq("article_id", firstArticleId).eq("voter", `user:${customer.id}`);
    expect(data).toEqual([{ voter: `user:${customer.id}`, helpful: true }]);
    await adminClient.from("faq_votes").delete().eq("article_id", firstArticleId).in("voter", [`user:${customer.id}`, "anon:device-12345678"]);
  });

  // -- Starting a chat ------------------------------------------------------------------------------

  it("needs sign-in to chat, and gives the reasons for each side with hours and email", async () => {
    expect((await request(app).get("/v1/support/config")).status).toBe(401);
    const res = await request(app).get("/v1/support/config?audience=booker").set(auth(customer));
    expect(res.status).toBe(200);
    expect(res.body.data.support_email).toBe("support@heken.co");
    expect(res.body.data.chat_enabled).toBe(true);
    const ids = (res.body.data.topics as { id: string }[]).map((t) => t.id);
    expect(ids).toContain(generalTopicId);
    expect(ids).not.toContain(hostTopicId);
  });

  it("checks the reason, the side and the booking", async () => {
    const wrongSide = await request(app).post("/v1/support/tickets").set(auth(customer)).send({ topic_id: hostTopicId, audience: "booker", body: "Hi" });
    expect(wrongSide.status).toBe(400);
    const noBooking = await request(app).post("/v1/support/tickets").set(auth(customer)).send({ topic_id: urgentTopicId, body: "Gate is locked" });
    expect(noBooking.status).toBe(400);
    const notMine = await request(app)
      .post("/v1/support/tickets")
      .set(auth(customer))
      .send({ topic_id: urgentTopicId, booking_id: "00000000-0000-4000-8000-000000000000", body: "Gate is locked" });
    expect(notMine.status).toBe(400);
    const someoneElsesPhoto = await request(app)
      .post("/v1/support/tickets")
      .set(auth(customer))
      .send({ topic_id: generalTopicId, body: "See photo", attachments: [{ key: `support/${other.id}/00000000-0000-4000-8000-000000000000` }] });
    expect(someoneElsesPhoto.status).toBe(403);
  });

  it("starts a chat with an automatic reply, once per client id", async () => {
    const body = { topic_id: generalTopicId, body: "I can't change my phone number.", client_message_id: "c-1" };
    const res = await request(app).post("/v1/support/tickets").set(auth(customer)).set("X-ProdBnb-Platform", "ios").send(body);
    expect(res.status).toBe(201);
    const { ticket, messages } = res.body.data;
    expect(ticket.ref).toMatch(/^SUP-\d{4,}$/);
    expect(ticket.status).toBe("open");
    expect(ticket.unread_count).toBe(0);
    expect(messages.map((m: { author: string }) => m.author)).toEqual(["customer", "system"]);
    expect(messages[1].body).toContain(ticket.ref);
    ticketId = ticket.id;
    ticketRef = ticket.ref;

    const again = await request(app).post("/v1/support/tickets").set(auth(customer)).send(body);
    expect(again.status).toBe(200);
    expect(again.body.data.ticket.id).toBe(ticketId);

    const { data: row } = await adminClient.from("support_tickets").select("source, priority").eq("id", ticketId).single();
    expect(row).toEqual({ source: "ios", priority: "normal" });
  });

  it("keeps chats private to their owner", async () => {
    expect((await request(app).get(`/v1/support/tickets/${ticketId}`).set(auth(other))).status).toBe(404);
    expect((await request(app).post(`/v1/support/tickets/${ticketId}/messages`).set(auth(other)).send({ body: "hi" })).status).toBe(404);
    const mine = await request(app).get("/v1/support/tickets").set(auth(customer));
    expect(mine.body.data.map((t: { id: string }) => t.id)).toContain(ticketId);
    expect((await request(app).get("/v1/support/tickets").set(auth(other))).body.data).toEqual([]);
  });

  it("signs photo uploads under the person's own folder", async () => {
    const res = await request(app).post("/v1/support/attachments").set(auth(customer)).send({ content_type: "image/jpeg", size_bytes: 2048 });
    expect(res.status).toBe(201);
    expect(res.body.data.key).toMatch(new RegExp(`^support/${customer.id}/[0-9a-f-]{36}$`));
    expect(res.body.data.upload_url).toMatch(/^https:\/\//);
    expect((await request(app).post("/v1/support/attachments").set(auth(customer)).send({ content_type: "application/pdf", size_bytes: 10 })).status).toBe(400);
  });

  // -- The team -------------------------------------------------------------------------------------

  it("is only for the support team", async () => {
    expect((await request(app).get("/v1/admin/support/tickets").set(auth(customer))).status).toBe(403);
    expect((await request(app).get("/v1/admin/support/tickets").set(auth(finance))).status).toBe(403);
    expect((await request(app).get("/v1/admin/support/tickets").set(auth(agent))).status).toBe(200);
  });

  it("lists the chat in the inbox, needing a reply, and finds it by number or name", async () => {
    const res = await request(app).get("/v1/admin/support/tickets?status=active").set(auth(agent));
    const row = (res.body.data as { id: string; needs_reply: boolean; customer: { name: string } }[]).find((t) => t.id === ticketId);
    expect(row?.needs_reply).toBe(true);
    expect(row?.customer.name).toBe("Asha Rao");

    const byRef = await request(app).get(`/v1/admin/support/tickets?search=${ticketRef}`).set(auth(agent));
    expect(byRef.body.data.map((t: { id: string }) => t.id)).toEqual([ticketId]);
    const byName = await request(app).get("/v1/admin/support/tickets?search=Asha").set(auth(agent));
    expect(byName.body.data.map((t: { id: string }) => t.id)).toContain(ticketId);

    const summary = await request(app).get("/v1/admin/support/summary").set(auth(agent));
    expect(summary.status).toBe(200);
    expect(summary.body.data.open).toBeGreaterThanOrEqual(1);
  });

  it("opens the chat with who the customer is", async () => {
    const res = await request(app).get(`/v1/admin/support/tickets/${ticketId}`).set(auth(agent));
    expect(res.status).toBe(200);
    expect(res.body.data.customer.email).toBe(customer.email);
    expect(res.body.data.messages).toHaveLength(2);
  });

  it("keeps internal notes away from the customer", async () => {
    const note = await request(app)
      .post(`/v1/admin/support/tickets/${ticketId}/messages`)
      .set(auth(agent))
      .send({ body: "Checked: phone change needs OTP reset.", internal: true });
    expect(note.status).toBe(201);
    expect(note.body.data.is_internal).toBe(true);
    const seen = await request(app).get(`/v1/support/tickets/${ticketId}`).set(auth(customer));
    expect(seen.body.data.messages.some((m: { body: string }) => m.body.includes("OTP reset"))).toBe(false);
    const { count } = await adminClient.from("notifications").select("id", { count: "exact", head: true }).eq("user_id", customer.id).eq("type", "support_reply");
    expect(count).toBe(0);
  });

  it("replies: assigns the agent, waits for the customer, notifies them and queues a later email", async () => {
    const res = await request(app)
      .post(`/v1/admin/support/tickets/${ticketId}/messages`)
      .set(auth(agent))
      .send({ body: "Hi Asha, go to Profile → Phone and tap Change.", client_message_id: "t-1" });
    expect(res.status).toBe(201);

    const { data: t } = await adminClient.from("support_tickets").select("status, assigned_to").eq("id", ticketId).single();
    expect(t).toEqual({ status: "waiting", assigned_to: agent.id });

    const { data: n } = await adminClient.from("notifications").select("title, body, entity_type, entity_id").eq("user_id", customer.id).eq("type", "support_reply");
    expect(n).toHaveLength(1);
    expect(n![0]!.title).toBe(`Support replied · ${ticketRef}`);
    expect(n![0]!.body).not.toContain("Profile → Phone");
    expect(n![0]).toMatchObject({ entity_type: "support_ticket", entity_id: ticketId });

    const { data: mail } = await adminClient.from("email_outbox").select("status, send_after").eq("user_id", customer.id).eq("template", "support_reply");
    expect(mail).toHaveLength(1);
    expect(mail![0]!.status).toBe("queued");
    expect(Date.parse(mail![0]!.send_after as string)).toBeGreaterThan(Date.now() + 5 * 60_000);
  });

  it("shows the reply as unread to the customer until they open it", async () => {
    expect((await request(app).get("/v1/support/unread").set(auth(customer))).body.data.unread).toBe(1);
    const chat = await request(app).get(`/v1/support/tickets/${ticketId}`).set(auth(customer));
    const reply = chat.body.data.messages.find((m: { author: string }) => m.author === "team");
    expect(reply.sender_name).toBe("Priya");
    expect(reply.sender_id).toBeUndefined();
    expect((await request(app).post(`/v1/support/tickets/${ticketId}/read`).set(auth(customer))).status).toBe(200);
    expect((await request(app).get("/v1/support/unread").set(auth(customer))).body.data.unread).toBe(0);
  });

  it("lists support replies only for apps that understand them", async () => {
    const old = await request(app).get("/v1/notifications").set(auth(customer));
    expect(old.body.data.some((n: { type: string }) => n.type === "support_reply")).toBe(false);
    const fresh = await request(app).get("/v1/notifications").set(auth(customer)).set(SUPPORT);
    expect(fresh.body.data.some((n: { type: string }) => n.type === "support_reply")).toBe(true);
  });

  it("lets the customer mark it solved, and writing again reopens it", async () => {
    const solved = await request(app).post(`/v1/support/tickets/${ticketId}/resolve`).set(auth(customer));
    expect(solved.status).toBe(200);
    expect(solved.body.data.status).toBe("resolved");
    const msg = await request(app).post(`/v1/support/tickets/${ticketId}/messages`).set(auth(customer)).send({ body: "One more thing", client_message_id: "c-2" });
    expect(msg.status).toBe(201);
    const dup = await request(app).post(`/v1/support/tickets/${ticketId}/messages`).set(auth(customer)).send({ body: "One more thing", client_message_id: "c-2" });
    expect(dup.body.data.id).toBe(msg.body.data.id);
    const { data } = await adminClient.from("support_tickets").select("status, resolved_at").eq("id", ticketId).single();
    expect(data).toEqual({ status: "open", resolved_at: null });
  });

  it("lets the team change status, priority and assignee (team members only)", async () => {
    const res = await request(app).patch(`/v1/admin/support/tickets/${ticketId}`).set(auth(agent)).send({ status: "resolved", priority: "urgent" });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: "resolved", priority: "urgent" });
    expect((await request(app).patch(`/v1/admin/support/tickets/${ticketId}`).set(auth(agent)).send({ assigned_to: customer.id })).status).toBe(400);
    const assignees = await request(app).get("/v1/admin/support/assignees").set(auth(agent));
    expect(assignees.body.data.map((a: { id: string }) => a.id)).toContain(agent.id);
  });

  it("pauses chat and points people to the email", async () => {
    expect((await request(app).patch("/v1/admin/support/settings").set(auth(agent)).send({ chat_enabled: false })).status).toBe(200);
    try {
      const res = await request(app).post("/v1/support/tickets").set(auth(other)).send({ topic_id: generalTopicId, body: "Hello" });
      expect(res.status).toBe(503);
      expect(JSON.stringify(res.body)).toContain("support@heken.co");
    } finally {
      await request(app).patch("/v1/admin/support/settings").set(auth(agent)).send({ chat_enabled: true });
    }
  });

  it("limits how many chats can be open at once", async () => {
    for (let i = 0; i < 5; i++) {
      expect((await request(app).post("/v1/support/tickets").set(auth(other)).send({ topic_id: generalTopicId, body: `Question ${i}` })).status).toBe(201);
    }
    expect((await request(app).post("/v1/support/tickets").set(auth(other)).send({ topic_id: generalTopicId, body: "Sixth" })).status).toBe(409);
  });

  // -- The team edits the help centre -------------------------------------------------------------

  it("edits FAQ categories, articles, reasons and saved replies", async () => {
    const cat = await request(app)
      .post("/v1/admin/support/categories")
      .set(auth(agent))
      .send({ slug: "test-category", title: "Test category", icon: "star", audience: "all" });
    expect(cat.status).toBe(201);
    const dupe = await request(app).post("/v1/admin/support/categories").set(auth(agent)).send({ slug: "test-category", title: "Again", icon: "star" });
    expect(dupe.status).toBe(409);

    const art = await request(app)
      .post("/v1/admin/support/articles")
      .set(auth(agent))
      .send({ category_id: cat.body.data.id, slug: "test-article-zebra", question: "Can I bring a zebra?", answer: "Ask your host first, please." });
    expect(art.status).toBe(201);
    const found = await request(app).get("/v1/help/articles?search=zebra");
    expect(found.body.data.map((a: { slug: string }) => a.slug)).toContain("test-article-zebra");

    expect((await request(app).patch(`/v1/admin/support/articles/${art.body.data.id}`).set(auth(agent)).send({ is_published: false })).status).toBe(200);
    expect((await request(app).get("/v1/help/articles/test-article-zebra")).status).toBe(404);

    // A category with articles can't be deleted.
    expect((await request(app).delete(`/v1/admin/support/categories/${cat.body.data.id}`).set(auth(agent))).status).toBe(400);
    expect((await request(app).delete(`/v1/admin/support/articles/${art.body.data.id}`).set(auth(agent))).status).toBe(200);
    expect((await request(app).delete(`/v1/admin/support/categories/${cat.body.data.id}`).set(auth(agent))).status).toBe(200);

    const topic = await request(app)
      .post("/v1/admin/support/topics")
      .set(auth(agent))
      .send({ slug: "test-topic", title: "Test reason", icon: "star", audience: "all", booking: "none" });
    expect(topic.status).toBe(201);
    expect((await request(app).patch(`/v1/admin/support/topics/${topic.body.data.id}`).set(auth(agent)).send({ is_active: false })).status).toBe(200);
    const config = await request(app).get("/v1/support/config").set(auth(customer));
    expect(config.body.data.topics.map((t: { id: string }) => t.id)).not.toContain(topic.body.data.id);
    expect((await request(app).delete(`/v1/admin/support/topics/${topic.body.data.id}`).set(auth(agent))).status).toBe(200);

    const saved = await request(app).post("/v1/admin/support/saved-replies").set(auth(agent)).send({ title: "Greeting", body: "Hi! Thanks for writing in." });
    expect(saved.status).toBe(201);
    expect((await request(app).get("/v1/admin/support/saved-replies").set(auth(agent))).body.data.map((r: { id: string }) => r.id)).toContain(saved.body.data.id);
    expect((await request(app).delete(`/v1/admin/support/saved-replies/${saved.body.data.id}`).set(auth(agent))).status).toBe(200);
  });
});
