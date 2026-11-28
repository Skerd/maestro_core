import {afterAll, beforeAll, describe, expect, it, vi} from "vitest";
import mongoose, {Document, Schema, Types} from "mongoose";
import request from "supertest";

vi.mock("@coreModule/utilities/middlewares/authMW", async () => (await import("@coreModule/_tests/httpHarness")).authMWStub);

import {allPermissionTags, appFor, callerHeader, type TestCaller} from "@coreModule/_tests/httpHarness";
import {connectTestDatabase, disconnectTestDatabase} from "@coreModule/_tests/testDatabase";
import {createCrudRouter} from "@coreModule/api/crudRouterFactory";
import {BaseCrudService} from "@coreModule/database/services/baseCrudService";
import {normalizeSchemaPermissions} from "@coreModule/database/utilities";
import {addModelData} from "@coreModule/database/collections";
import ownershipPlugin from "@coreModule/database/plugins/ownershipPlugin";
import auditPlugin from "@coreModule/database/plugins/auditPlugin";
import softDeletePlugin from "@coreModule/database/plugins/softDeletePlugin";
import lifeCyclePlugin from "@coreModule/database/plugins/lifeCyclePlugin";
import {validateSingleForm} from "armonia/src/modules/core/utilities/zod/shared.validator";

interface IPerson extends Document {firstName?: string; lastName?: string; phone?: string; company: Types.ObjectId}
const schema = new Schema<IPerson>({firstName: String, lastName: String, phone: String});
ownershipPlugin(schema);
auditPlugin(schema);
softDeletePlugin(schema);
lifeCyclePlugin(schema);
const Person = mongoose.model<IPerson>("CrudSelectSearchFieldsPerson", schema);
normalizeSchemaPermissions(Person);
addModelData(Person);
const personService = new BaseCrudService<IPerson, typeof Person>(Person, "CrudSelectSearchFieldsPerson");

const {router} = createCrudRouter<IPerson>({
    collectionName: Person.collection.name,
    model: Person,
    service: personService,
    createSchema: validateSingleForm,
    editSchema: validateSingleForm,
    toDTO: (doc) => ({_id: doc._id.toString()}),
    toDTOArray: (docs) => docs.map((doc) => ({_id: doc._id.toString()})),
    toSelect: (docs) => docs.map((doc) => ({value: doc._id.toString(), label: `${doc.firstName} ${doc.lastName}`})),
    buildCreateData: () => ({}),
    buildUpdateData: () => ({}),
    selectSearchField: "lastName",
    selectSearchFields: ["firstName", "lastName", "phone"],
    selectProjection: "_id firstName lastName phone",
});
const app = appFor([{basePath: "/api/people", router}]);

const companyId = new Types.ObjectId();
const caller: TestCaller = {userId: new Types.ObjectId().toString(), companyId: companyId.toString(), permissions: allPermissionTags([Person])};
const labels = async (name: string) =>
    (await request(app).post("/api/people/select").set(callerHeader(caller)).send({page: 1, limit: 10, name})).body.data.map((option: {label: string}) => option.label);

beforeAll(async () => {
    await connectTestDatabase();
    await Person.collection.insertMany([
        {firstName: "Besa", lastName: "Leka", phone: "+355 69 111 2222", company: companyId},
        {firstName: "Arta", lastName: "Hoxha", phone: "+355 68 333 4444", company: companyId},
    ]);
}, 120000);

afterAll(async () => {
    await disconnectTestDatabase();
});

describe("createCrudRouter select over several fields", {timeout: 60000}, () => {
    it("finds a person by first name, last name or phone", async () => {
        expect(await labels("besa")).toEqual(["Besa Leka"]);
        expect(await labels("hoxha")).toEqual(["Arta Hoxha"]);
        expect(await labels("333 4444")).toEqual(["Arta Hoxha"]);
        expect(await labels("nobody")).toEqual([]);
    });
});
