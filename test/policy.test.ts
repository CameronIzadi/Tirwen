import { describe, expect, it } from "vitest";
import {
  type BusinessFacts,
  decideCall,
  decidePayment,
  decidePictures,
  groundInHerWords,
  type PictureRequestFacts,
} from "../src/agent/policy.js";

const now = new Date("2026-11-13T15:00:00.000Z");
const later = new Date("2026-12-13T15:00:00.000Z");
const earlier = new Date("2026-10-13T15:00:00.000Z");

const named: BusinessFacts = {
  kind: "salon",
  phone: "+15550100199",
  namedByCustomerAt: earlier,
  healthSharingApprovedAt: null,
};
const office: BusinessFacts = { ...named, kind: "medical" };

describe("did she name it herself", () => {
  const her = [
    "Can you get me a gel mani at Halo Nails this week?",
    "their number is (555) 010-0199",
  ];

  it("finds a name and a number in her own messages, whatever the spacing or case", () => {
    expect(
      groundInHerWords({
        trust: "customer",
        herWords: her,
        name: "halo  nails",
        phone: "+15550100199",
      }),
    ).toEqual({ named: true, phoneGiven: true });
  });

  it("does not accept a name or a number she never wrote", () => {
    expect(
      groundInHerWords({
        trust: "customer",
        herWords: her,
        name: "Shady Spa",
        phone: "+15550109999",
      }),
    ).toEqual({ named: false, phoneGiven: false });
    expect(
      groundInHerWords({ trust: "customer", herWords: ["Hi"], name: "H", phone: undefined }),
    ).toEqual({ named: false, phoneGiven: false });
  });

  it("accepts nothing in a run that her own message did not start", () => {
    expect(
      groundInHerWords({
        trust: "third_party",
        herWords: her,
        name: "Halo Nails",
        phone: "+15550100199",
      }),
    ).toEqual({ named: false, phoneGiven: false });
  });
});

describe("call policy", () => {
  const base = {
    trust: "customer" as const,
    business: named,
    shareHealth: false,
    earlierCall: "none" as const,
  };

  it("allows a call to a business she named, when she asked, and hands back a grant", () => {
    const verdict = decideCall(base);
    expect(verdict.decision).toBe("allow");
    expect(verdict.decision === "allow" && verdict.grant.reason).toBe(
      "she named this business and asked for the booking",
    );
  });

  it("denies a call started by anything other than her own message", () => {
    expect(decideCall({ ...base, trust: "third_party" }).decision).toBe("deny");
    expect(decideCall({ ...base, trust: "system" }).decision).toBe("deny");
  });

  it("denies a call to a business she has not named, or one with no number", () => {
    expect(decideCall({ ...base, business: { ...named, namedByCustomerAt: null } }).decision).toBe(
      "deny",
    );
    expect(decideCall({ ...base, business: { ...named, phone: null } }).decision).toBe("deny");
    expect(decideCall({ ...base, business: undefined }).decision).toBe("deny");
  });

  it("denies a second call while one is under way", () => {
    expect(decideCall({ ...base, earlierCall: "in_flight" }).decision).toBe("deny");
  });

  it("denies another try while the same event is still being handled", () => {
    expect(decideCall({ ...base, earlierCall: "unknown_this_event" }).decision).toBe("deny");
  });

  it("needs her approval to call again after a call that could not be confirmed", () => {
    expect(decideCall({ ...base, earlierCall: "unknown_recently" }).decision).toBe(
      "needs_approval",
    );
  });

  it("needs her approval to share health details with an office for the first time", () => {
    const first = decideCall({ ...base, business: office, shareHealth: true });
    expect(first.decision).toBe("needs_approval");
    expect(
      decideCall({
        ...base,
        shareHealth: true,
        business: { ...office, healthSharingApprovedAt: earlier },
      }).decision,
    ).toBe("allow");
  });

  it("never sends health details to a business that is not a medical office", () => {
    expect(decideCall({ ...base, shareHealth: true }).decision).toBe("deny");
    expect(
      decideCall({
        ...base,
        shareHealth: true,
        business: { ...named, healthSharingApprovedAt: earlier },
      }).decision,
    ).toBe("deny");
  });
});

describe("payment policy", () => {
  const base = {
    trust: "customer" as const,
    business: named,
    amountCents: 4500,
    now,
    earlierPayment: "none" as const,
  };
  const standing = {
    actionKind: "payment.make" as const,
    capCents: 5000,
    expiresAt: later,
    revokedAt: null,
  };

  it("needs her approval for anything that costs money", () => {
    expect(decidePayment({ ...base, agreements: [] }).decision).toBe("needs_approval");
  });

  it("allows a payment inside a standing permission, and nothing beyond it", () => {
    expect(decidePayment({ ...base, agreements: [standing] }).decision).toBe("allow");
    expect(decidePayment({ ...base, amountCents: 5001, agreements: [standing] }).decision).toBe(
      "needs_approval",
    );
    expect(
      decidePayment({ ...base, agreements: [{ ...standing, expiresAt: earlier }] }).decision,
    ).toBe("needs_approval");
    expect(
      decidePayment({ ...base, agreements: [{ ...standing, revokedAt: earlier }] }).decision,
    ).toBe("needs_approval");
    expect(
      decidePayment({ ...base, agreements: [{ ...standing, actionKind: "call.place" }] }).decision,
    ).toBe("needs_approval");
  });

  it("denies a payment started by outside content, even inside a standing permission", () => {
    expect(decidePayment({ ...base, trust: "third_party", agreements: [standing] }).decision).toBe(
      "deny",
    );
  });

  it("denies a payment to a business she has not named", () => {
    expect(
      decidePayment({
        ...base,
        business: { ...named, namedByCustomerAt: null },
        agreements: [],
      }).decision,
    ).toBe("deny");
  });

  it("denies a second payment while one is being sent, or in the same event after an unknown one", () => {
    expect(decidePayment({ ...base, agreements: [], earlierPayment: "in_flight" }).decision).toBe(
      "deny",
    );
    expect(
      decidePayment({ ...base, agreements: [standing], earlierPayment: "unknown_this_event" })
        .decision,
    ).toBe("deny");
  });

  it("needs her tap to pay again after an unconfirmed payment, even inside a standing permission", () => {
    expect(
      decidePayment({ ...base, agreements: [standing], earlierPayment: "unknown_recently" })
        .decision,
    ).toBe("needs_approval");
  });
});

describe("picture policy", () => {
  const asked: PictureRequestFacts = {
    trust: "customer",
    asked: 7,
    perRequestMax: 7,
    perDayMax: 14,
    perMonthMax: 60,
    plannedLastDay: 0,
    plannedLastMonth: 0,
    earlierUnsettled: false,
  };

  it("allows a request her own message made, inside her limits, with no tap", () => {
    const verdict = decidePictures(asked);
    expect(verdict.decision).toBe("allow");
    // Exactly at each limit is still inside it.
    expect(decidePictures({ ...asked, plannedLastDay: 7, plannedLastMonth: 53 }).decision).toBe(
      "allow",
    );
  });

  it("denies a run that her own message did not start", () => {
    for (const trust of ["third_party", "system"] as const) {
      expect(decidePictures({ ...asked, trust })).toEqual({
        decision: "deny",
        reason: "only her own message can ask for pictures to be made",
      });
    }
  });

  it("denies more pictures than one request may hold, and a request for none", () => {
    expect(decidePictures({ ...asked, asked: 8 })).toMatchObject({
      decision: "deny",
      reason: expect.stringContaining("at most 7 pictures can be made in one request"),
    });
    for (const none of [0, -1, 1.5, Number.NaN]) {
      expect(decidePictures({ ...asked, asked: none }).decision, String(none)).toBe("deny");
    }
  });

  it("denies a request that would take her past the limit for 24 hours or for 30 days", () => {
    expect(decidePictures({ ...asked, plannedLastDay: 8 })).toMatchObject({
      decision: "deny",
      reason: expect.stringContaining("14 pictures in 24 hours"),
    });
    expect(decidePictures({ ...asked, asked: 1, plannedLastDay: 14 }).decision).toBe("deny");
    expect(decidePictures({ ...asked, plannedLastMonth: 54 })).toMatchObject({
      decision: "deny",
      reason: expect.stringContaining("60 pictures in 30 days"),
    });
    expect(decidePictures({ ...asked, asked: 1, plannedLastMonth: 60 }).decision).toBe("deny");
  });

  it("denies a request while an earlier one has not settled", () => {
    expect(decidePictures({ ...asked, earlierUnsettled: true })).toMatchObject({
      decision: "deny",
      reason: expect.stringContaining("an earlier request for pictures is still being made"),
    });
  });

  it("never asks for her tap: a request is allowed or denied", () => {
    const cases: PictureRequestFacts[] = [
      asked,
      { ...asked, asked: 8 },
      { ...asked, plannedLastDay: 14 },
      { ...asked, plannedLastMonth: 60 },
      { ...asked, earlierUnsettled: true },
      { ...asked, trust: "system" },
    ];
    for (const facts of cases) {
      expect(decidePictures(facts).decision).not.toBe("needs_approval");
    }
  });
});
