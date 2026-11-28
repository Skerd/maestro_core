import {describe, expect, it} from "vitest";
import {
    auditTimelineMaskDefinition,
    hiddenActorLabel,
    registerAuditTimelineMasks,
    type AuditTimelineMaskDefinition,
} from "@coreModule/domain/audit/auditTimelineMasks";

/** A fixture module's mask: hides `secret` and the owner until `revealed`. */
const fixture: AuditTimelineMaskDefinition = {
    collectionName: "fixturerecords",
    fields: ["revealed", "owner"],
    maskFor: ({record}) => (record.revealed ? null : {
        hiddenFields: ["secret"],
        hiddenActorIds: [String(record.owner)],
        hiddenActorLabel: {"en-US": "Owner", "it-IT": "Titolare"},
    }),
};

describe("record history masks (D200)", () => {
    it("registers a module's mask by collection and gives the mask for the record as it is now", () => {
        registerAuditTimelineMasks("fixtureModule", [fixture]);
        const definition = auditTimelineMaskDefinition("fixturerecords");
        expect(definition?.fields).toEqual(["revealed", "owner"]);
        expect(definition?.maskFor({record: {revealed: true, owner: "u1"}})).toBeNull();
        expect(definition?.maskFor({record: {revealed: false, owner: "u1"}})).toMatchObject({hiddenFields: ["secret"], hiddenActorIds: ["u1"]});
        expect(auditTimelineMaskDefinition("otherrecords")).toBeUndefined();
    });

    it("lets the same module register again, but refuses a second module masking the same collection", () => {
        registerAuditTimelineMasks("fixtureModule", [fixture]);
        expect(() => registerAuditTimelineMasks("anotherModule", [fixture])).toThrow(/already masked by 'fixtureModule'/);
    });

    it("names hidden users in the reader's language, else in English", () => {
        const mask = fixture.maskFor({record: {revealed: false, owner: "u1"}})!;
        expect(hiddenActorLabel(mask, "it-IT")).toBe("Titolare");
        expect(hiddenActorLabel(mask, "sq-AL")).toBe("Owner");
    });
});
