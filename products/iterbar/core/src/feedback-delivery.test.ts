import { describe, expect, it } from "vitest";
import {
  acknowledgeRequestSchema,
  acknowledgeResponseSchema,
  type Feedback,
  feedbackDelivery,
  feedbackEvents,
  feedbackSchema,
  feedbackStatusSchema,
  markDeliveredRequestSchema,
  markDeliveredResponseSchema,
  MAX_DELIVERY_EVENTS,
  parseMessage,
  parseMessageJson,
  pendingEventKeys,
  safeParseMessage,
  statusRequestSchema,
} from "./index.js";

const createdAt = "2026-11-03T10:00:00.000Z";
const updatedAt = "2026-11-03T10:05:00.000Z";
const later = "2026-11-03T10:10:00.000Z";
const userReply = (id: string) => ({ id, author: { kind: "user", name: null }, text: "And the footer?", createdAt: updatedAt });

/** A record as a store written before `delivery` existed holds it: a comment, an agent reply and a user reply. */
const stored = {
  schemaVersion: 2,
  id: "fb_0001",
  kind: "comment",
  text: "Make the button larger.",
  pageUrl: "http://localhost:5173/pricing",
  target: null,
  activeVariants: [],
  screenshotUnavailableReason: null,
  screenshot: null,
  evidence: null,
  replies: [
    { id: "rp_0001", author: { kind: "agent", name: "test-agent" }, text: "Which one?", createdAt: updatedAt },
    userReply("rp_0002"),
  ],
  status: "open",
  createdAt,
  updatedAt,
};
const read = (record: object): Feedback => parseMessageJson(feedbackSchema, JSON.stringify(record), "feedback");
const allKeys = ["feedback:fb_0001", "reply:rp_0002"];

describe("the events of an item", () => {
  it("are the item and its user replies, in thread order, and are what a delivery is kept for", () => {
    const feedback = read(stored);
    expect(feedbackEvents(feedback)).toEqual([
      { key: "feedback:fb_0001", feedbackId: "fb_0001", at: Date.parse(createdAt), kind: "created" },
      { key: "reply:rp_0002", feedbackId: "fb_0001", at: Date.parse(updatedAt), kind: "user_reply", replyId: "rp_0002" },
    ]);
    expect(Object.keys(feedbackDelivery(feedback))).toEqual(feedbackEvents(feedback).map((event) => event.key));
  });
});

describe("an item stored without a delivery record", () => {
  it.each(["open", "working", "needs-info"])("parses, and counts as pending when %s", (status) => {
    const feedback = read({ ...stored, status });
    expect(feedback).toEqual({ ...stored, status });
    expect(pendingEventKeys(feedback)).toEqual(allKeys);
    expect(feedbackDelivery(feedback)).toEqual({ "feedback:fb_0001": {}, "reply:rp_0002": {} });
  });

  it.each(["done", "resolved", "archived"])("parses, and counts as acknowledged when %s", (status) => {
    const feedback = read({ ...stored, status });
    expect(feedback).toEqual({ ...stored, status });
    expect(pendingEventKeys(feedback)).toEqual([]);
    expect(feedbackDelivery(feedback)).toEqual({
      "feedback:fb_0001": { acknowledgedAt: updatedAt },
      "reply:rp_0002": { acknowledgedAt: updatedAt },
    });
  });

  it("covers every status, and follows the same rule for a version 1 record", () => {
    expect([...feedbackStatusSchema.options].sort()).toEqual(["archived", "done", "needs-info", "open", "resolved", "working"]);
    expect(pendingEventKeys(read({ ...stored, schemaVersion: 1 }))).toEqual(allKeys);
    expect(pendingEventKeys(read({ ...stored, schemaVersion: 1, status: "done" }))).toEqual([]);
  });
});

describe("an item with a delivery record", () => {
  it("round-trips each field, and keeps the schema version", () => {
    const delivery = {
      "feedback:fb_0001": { deliveredAt: createdAt, deliveredTo: "test-agent", acknowledgedAt: updatedAt },
      "reply:rp_0002": { deliveredAt: updatedAt, deliveredTo: null },
    };
    const feedback = read({ ...stored, delivery });
    expect(feedback).toEqual({ ...stored, delivery });
    expect(read(feedback)).toEqual(feedback);
    expect(feedbackDelivery(feedback)).toEqual(delivery);
  });

  it("keeps a reply-only record, clearing only that reply while the item stays pending", () => {
    const delivery = { "reply:rp_0002": { acknowledgedAt: later } };
    const feedback = read({ ...stored, delivery });
    expect(feedback).toEqual({ ...stored, delivery });
    expect(read(feedback)).toEqual(feedback);
    expect(feedbackDelivery(feedback)).toEqual({ "feedback:fb_0001": {}, "reply:rp_0002": { acknowledgedAt: later } });
    expect(pendingEventKeys(feedback)).toEqual(["feedback:fb_0001"]);
  });

  it("leaves out well-formed entries for an agent reply and an unknown reply", () => {
    const delivery = { "feedback:fb_0001": { acknowledgedAt: later }, "reply:rp_0002": { deliveredAt: updatedAt, deliveredTo: null } };
    const extra = { "reply:rp_0001": { acknowledgedAt: later }, "reply:rp_9999": { acknowledgedAt: later } };
    const feedback = read({ ...stored, delivery: { ...extra, ...delivery } });
    expect(feedback).toEqual({ ...stored, delivery });
    expect(pendingEventKeys(feedback)).toEqual(["reply:rp_0002"]);
  });

  it("keeps an event pending until it is acknowledged, delivered or not", () => {
    expect(pendingEventKeys(read({ ...stored, status: "done", delivery: { "feedback:fb_0001": {} } }))).toEqual(allKeys);
    expect(pendingEventKeys(read({
      ...stored,
      delivery: { "feedback:fb_0001": { deliveredAt: createdAt, deliveredTo: "test-agent" }, "reply:rp_0002": { acknowledgedAt: later } },
    }))).toEqual(["feedback:fb_0001"]);
  });

  it("makes a new user reply on a done thread pending once the earlier delivery is stored", () => {
    const done = read({ ...stored, status: "done" });
    const replied = read({ ...done, delivery: feedbackDelivery(done), replies: [...done.replies, userReply("rp_0003")], updatedAt: later });
    expect(pendingEventKeys(replied)).toEqual(["reply:rp_0003"]);
  });

  it("lists no agent reply, and does not change the record it read", () => {
    const feedback = read({ ...stored, delivery: { "feedback:fb_0001": {} } });
    feedbackDelivery(feedback)["feedback:fb_0001"]!.acknowledgedAt = later;
    expect(feedback.delivery).toEqual({ "feedback:fb_0001": {} });
    expect(Object.keys(feedbackDelivery(feedback))).toEqual(allKeys);
  });

  it.each([
    ["an unknown kind of key", { "feedback:fb_0001": {}, "status:fb_0001": {} }],
    ["a key without an id", { "feedback:fb_0001": {}, "reply:": {} }],
    ["a key with an unsafe id", { "feedback:fb_0001": {}, "reply:../rp_0002": {} }],
    ["a key with a trailing line break", { "feedback:fb_0001": {}, "reply:rp_0002\n": {} }],
    ["a malformed time", { "feedback:fb_0001": { acknowledgedAt: "yesterday" } }],
    ["deliveredAt without deliveredTo", { "feedback:fb_0001": { deliveredAt: createdAt } }],
    ["deliveredTo without deliveredAt", { "feedback:fb_0001": { deliveredTo: "test-agent" } }],
    ["an empty agent name", { "feedback:fb_0001": { deliveredAt: createdAt, deliveredTo: "" } }],
    ["a malformed entry of a reply", { "feedback:fb_0001": {}, "reply:rp_0002": "sent" }],
    ["an own entry that is no delivery", { "feedback:fb_0001": "sent" }],
    ["a reply-only entry that is no delivery", { "reply:rp_0002": "sent" }],
    ["a reply-only record with a malformed entry", { "reply:rp_0002": { acknowledgedAt: later }, "status:fb_0001": {} }],
  ])("refuses %s", (_, delivery) => {
    expect(safeParseMessage(feedbackSchema, { ...stored, delivery }).success).toBe(false);
  });

  it.each([
    ["text", "email"],
    ["a number", 7],
    ["null", null],
    ["a list", ["email"]],
    ["other fields", { channel: "email" }],
    ["an empty object", {}],
    ["a key like a reply's", { "reply:email": "sent" }],
    ["a key like another item's", { "feedback:email": "sent" }],
  ])(
    "reads an older record that kept an unrelated value (%s) under the name as one without a delivery record",
    (_, delivery) => {
      const open = read({ ...stored, delivery });
      expect(open).toEqual(stored);
      expect(pendingEventKeys(open)).toEqual(allKeys);
      expect(pendingEventKeys(read({ ...stored, schemaVersion: 1, status: "done", delivery }))).toEqual([]);
    },
  );
});

describe("delivery and acknowledgement messages", () => {
  const events = [{ feedbackId: "fb_0001", key: "feedback:fb_0001" }, { feedbackId: "fb_0001", key: "reply:rp_0002" }];
  const delivered = { deliveredAt: createdAt, deliveredTo: "test-agent" };
  const acknowledged = { acknowledgedAt: updatedAt };
  const many = (count: number) => Array.from({ length: count }, (_, index) => ({ feedbackId: "fb_0001", key: `reply:rp_${index}` }));

  it("accept well-formed messages", () => {
    const messages = [
      [markDeliveredRequestSchema, { schemaVersion: 2, events, deliveredTo: "test-agent" }],
      [markDeliveredRequestSchema, { schemaVersion: 2, events: many(MAX_DELIVERY_EVENTS), deliveredTo: null }],
      [acknowledgeRequestSchema, { schemaVersion: 2, events }],
      [markDeliveredResponseSchema, { schemaVersion: 2, events: [] }],
      [acknowledgeResponseSchema, { schemaVersion: 2, events: [] }],
      [markDeliveredResponseSchema, { schemaVersion: 2, events: [{ ...events[0], delivery: delivered }] }],
      [acknowledgeResponseSchema, { schemaVersion: 2, events: [{ ...events[0], delivery: acknowledged }] }],
      [markDeliveredResponseSchema, { schemaVersion: 2, events: [{ ...events[0], delivery: { ...delivered, ...acknowledged } }] }],
      [acknowledgeResponseSchema, { schemaVersion: 2, events: [{ ...events[0], delivery: { ...delivered, ...acknowledged } }] }],
    ] as const;
    for (const [schema, message] of messages) expect(parseMessage(schema, message)).toEqual(message);
  });

  it("accept the status an agent saw on an event to acknowledge", () => {
    const seen = (seenStatus: unknown) => ({ schemaVersion: 2, events: [{ ...events[0], seenStatus }] });
    expect(parseMessage(acknowledgeRequestSchema, seen("done"))).toEqual(seen("done"));
    for (const status of ["finished", 1, null]) expect(safeParseMessage(acknowledgeRequestSchema, seen(status)).success).toBe(false);
  });

  const badEvents: [string, unknown][] = [
    ["no events field", undefined],
    ["an empty list", []],
    ["too many events", many(MAX_DELIVERY_EVENTS + 1)],
    ["a bare key", ["feedback:fb_0001"]],
    ["an event without its item", [{ key: "reply:rp_0002" }]],
    ["an unsafe item id", [{ feedbackId: "../fb_0001", key: "reply:rp_0002" }]],
    ["a malformed key", [{ feedbackId: "fb_0001", key: "rp_0002" }]],
    ["a key of another item", [{ feedbackId: "fb_0001", key: "feedback:fb_0002" }]],
  ];
  it.each(badEvents)("refuse a request with %s", (_, bad) => {
    expect(safeParseMessage(markDeliveredRequestSchema, { schemaVersion: 2, events: bad, deliveredTo: null }).success).toBe(false);
    expect(safeParseMessage(acknowledgeRequestSchema, { schemaVersion: 2, events: bad }).success).toBe(false);
  });

  it.each([undefined, "", 7, "n".repeat(101)])("refuse the agent name %j", (deliveredTo) => {
    expect(safeParseMessage(markDeliveredRequestSchema, { schemaVersion: 2, events, deliveredTo }).success).toBe(false);
  });

  it.each([
    ["no delivery", { ...events[0] }],
    ["an unmarked event", { ...events[0], delivery: {} }],
    ["a malformed delivery", { ...events[0], delivery: { ...acknowledged, deliveredAt: createdAt } }],
    ["another item's key", { feedbackId: "fb_0002", key: "feedback:fb_0001", delivery: { ...delivered, ...acknowledged } }],
  ])("refuse a response with %s", (_, event) => {
    expect(safeParseMessage(markDeliveredResponseSchema, { schemaVersion: 2, events: [event] }).success).toBe(false);
    expect(safeParseMessage(acknowledgeResponseSchema, { schemaVersion: 2, events: [event] }).success).toBe(false);
  });

  it("refuse a response whose event lacks the mark its request sets", () => {
    const response = (delivery: object) => ({ schemaVersion: 2, events: [{ ...events[0], delivery }] });
    expect(safeParseMessage(acknowledgeResponseSchema, response(delivered)).success).toBe(false);
    expect(safeParseMessage(markDeliveredResponseSchema, response(acknowledged)).success).toBe(false);
  });

  it("accept an optional boolean keepDelivery on a status change", () => {
    const request = { schemaVersion: 2, status: "done" };
    expect(parseMessage(statusRequestSchema, request)).toEqual(request);
    for (const keepDelivery of [true, false]) {
      expect(parseMessage(statusRequestSchema, { ...request, keepDelivery })).toEqual({ ...request, keepDelivery });
    }
    for (const keepDelivery of ["yes", 1, null]) {
      expect(safeParseMessage(statusRequestSchema, { ...request, keepDelivery }).success).toBe(false);
    }
  });
});
