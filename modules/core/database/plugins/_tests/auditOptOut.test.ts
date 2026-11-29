import {afterAll, beforeAll, describe, expect, it} from "vitest";
import {connectTestDatabase, disconnectTestDatabase} from "@coreModule/_tests/testDatabase";
import mongoose, {Document, Schema, Types} from "mongoose";
import ownershipPlugin from "@coreModule/database/plugins/ownershipPlugin";
import auditPlugin from "@coreModule/database/plugins/auditPlugin";
import softDeletePlugin from "@coreModule/database/plugins/softDeletePlugin";
import lifeCyclePlugin from "@coreModule/database/plugins/lifeCyclePlugin";
import AuditLog from "@coreModule/database/schemas/auditLog/auditLog";
import {asCrossTenant, withTenant} from "@coreModule/utilities/endpoints/tenantScope";

interface ITicket extends Document {title?: string; unread: number; company: Types.ObjectId}
const schema = new Schema<ITicket>({title: String, unread: {type: Number, default: 0, audit: false}});
ownershipPlugin(schema);
auditPlugin(schema);
softDeletePlugin(schema);
lifeCyclePlugin(schema);
const Ticket = mongoose.model<ITicket>("AuditOptOutTicket", schema);
const company = new Types.ObjectId();
const entriesOf = (id: unknown) => asCrossTenant("test reads audit", () => AuditLog.find({documentId: id}).sort({createdAt: 1}).lean());

beforeAll(async () => {
    await connectTestDatabase();
    await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
}, 120000);

afterAll(async () => {
    await disconnectTestDatabase();
});

// D213: bookkeeping marked `audit: false` stays out of the change history; it never shows as "Field (unread…)".
describe("fields kept out of the history", {timeout: 60000}, () => {
    it("are left out of every entry, and a save changing only them writes none", () => withTenant(company, async () => {
        const ticket = await Ticket.create({company, title: "Hello"});
        ticket.unread = 3;
        await ticket.save();
        ticket.title = "Hello again";
        ticket.unread = 4;
        await ticket.save();

        const entries = await entriesOf(ticket._id);
        expect(entries.map((entry) => entry.action)).toEqual(["CREATE", "UPDATE"]);
        for (const entry of entries) expect(Object.keys(entry.diff ?? {})).not.toContain("unread");
        expect(entries[1]!.diff).toHaveProperty("title");
    }));
});
