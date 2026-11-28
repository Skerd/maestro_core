import {afterAll, beforeAll, beforeEach, describe, expect, it, vi} from "vitest";

vi.mock("@coreModule/utilities/middlewares/authMW", async () => {
    const {authMWStub} = await import("@coreModule/_tests/httpHarness");
    return {default: authMWStub.default};
});
vi.mock("@coreModule/utilities/middlewares/rateLimiter", () => ({
    rateLimiter: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import {ObjectId} from "mongodb";
import request from "supertest";
import {connectTestDatabase, disconnectTestDatabase} from "@coreModule/_tests/testDatabase";
import {appFor, callerHeader, type TestCaller} from "@coreModule/_tests/httpHarness";
import Media from "@coreModule/database/schemas/media/media";
import RolePermission from "@coreModule/database/schemas/rolePermission/rolePermission";
import * as mediaRoute from "@coreModule/api/auxiliary/private/media";
import {withTenant} from "@coreModule/utilities/endpoints/tenantScope";

const clinic = new ObjectId();
const HEALTH_READ = "clinicinquiries[read:self:files]";
const PLAIN_READ = "clinicinquiries[read:self:status]";

const coordinator: TestCaller = {userId: new ObjectId().toString(), companyId: clinic.toString(), permissions: [HEALTH_READ, PLAIN_READ]};
const frontDesk: TestCaller = {userId: new ObjectId().toString(), companyId: clinic.toString(), permissions: [PLAIN_READ]};
const owner: TestCaller = {userId: new ObjectId().toString(), companyId: clinic.toString(), isAdmin: true};

const app = appFor([{...mediaRoute, basePath: "/api/auxiliary/media"}]);

/** A file record only: whether it opens is decided before its bytes are read. */
async function storedFile(encrypted: boolean): Promise<string> {
    const media = await withTenant(clinic, () => Media.collection.insertOne({
        company: clinic,
        fileId: new ObjectId(),
        fileName: "opg.jpg",
        originalName: "opg.jpg",
        mimeType: "image/jpeg",
        sizeInBytes: 10,
        type: "image",
        encrypted,
        isPublic: false,
        sharedWithCompanies: [],
        deletedAt: null,
    }));
    return media.insertedId.toString();
}

const infoStatus = async (caller: TestCaller, mediaId: string) =>
    (await request(app).get(`/api/auxiliary/media/${mediaId}/info`).set(callerHeader(caller))).status;

beforeAll(async () => {
    await connectTestDatabase();
    await RolePermission.create([
        {name: "Read Files", group: "Clinicinquiries", tag: HEALTH_READ, alwaysActive: false, module: "dentalClinic", sensitivity: "health"},
        {name: "Read Status", group: "Clinicinquiries", tag: PLAIN_READ, alwaysActive: false, module: "dentalClinic"},
    ]);
}, 120000);

afterAll(async () => {
    await RolePermission.deleteMany({tag: {$in: [HEALTH_READ, PLAIN_READ]}});
    await disconnectTestDatabase();
});

beforeEach(async () => {
    await Media.collection.deleteMany({});
});

describe("sealed health files (D201)", () => {
    it("open for a member whose role reads a health field, and for the company's admin", async () => {
        const xRay = await storedFile(true);
        expect(await infoStatus(coordinator, xRay)).toBe(200);
        expect(await infoStatus(owner, xRay)).toBe(200);
    });

    it("answer like a missing file to a member who may not read health data", async () => {
        const xRay = await storedFile(true);
        const info = await request(app).get(`/api/auxiliary/media/${xRay}/info`).set(callerHeader(frontDesk));
        const file = await request(app).get(`/api/auxiliary/media/${xRay}`).set(callerHeader(frontDesk));
        expect(info.body.error_code).toBe("media_not_found");
        expect(file.body.error_code).toBe("media_not_found");
    });

    it("leave the company's other files open for every member", async () => {
        const invoice = await storedFile(false);
        expect(await infoStatus(frontDesk, invoice)).toBe(200);
    });
});
