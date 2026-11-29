import {afterAll, beforeAll, beforeEach, describe, expect, it} from "vitest";
import {ObjectId} from "mongodb";
import {connectTestDatabase, disconnectTestDatabase} from "@coreModule/_tests/testDatabase";
import {asCrossTenant, withTenant} from "@coreModule/utilities/endpoints/tenantScope";
import Company from "@coreModule/database/schemas/company/company";
import Country from "@coreModule/database/schemas/country/country";
import Currency from "@coreModule/database/schemas/currency/currency";
import {currencyService} from "@coreModule/database/schemas/currency/currency.service";

const platform = new ObjectId();
const clinic = new ObjectId();
const raw = <T>(fn: () => PromiseLike<T>) => asCrossTenant("test fixtures span companies", fn);

beforeAll(async () => {
    await connectTestDatabase();
}, 120000);

afterAll(async () => {
    await disconnectTestDatabase();
});

beforeEach(() => raw(async () => {
    await Promise.all([Company, Country, Currency].map((model) => model.collection.deleteMany({})));
}));

// D212: a new business starts in its country's currency, not in whatever currency the platform listed first.
describe("a company's default currency", () => {
    it("is its country's, by ISO code, when the platform lists that currency", () => raw(async () => {
        const [dollar, lek] = await Currency.collection.insertMany([
            {name: "US Dollar", symbol: "$", abbreviation: "USD", company: platform, createdAt: new Date("2026-01-01")},
            {name: "Albanian Lek", symbol: "L", abbreviation: "ALL", company: platform, createdAt: new Date("2026-02-01")},
        ]).then((result) => Object.values(result.insertedIds));
        const albania = (await Country.collection.insertOne({name: "Albania", code: "AL", phoneCode: "355", currency: "ALL", company: platform})).insertedId;
        await Company.collection.insertOne({_id: clinic, name: "Perla Dent", addresses: [{street: "Rruga Mustafa Qosja", country: albania}]});

        expect(String(await withTenant(clinic, () => currencyService.defaultIdForCompany(clinic)))).toBe(String(lek));
        expect(dollar).toBeDefined();
    }));

    it("falls back to the platform's first currency when the country has none, or there is no address", () => raw(async () => {
        const [dollar] = await Currency.collection.insertMany([
            {name: "US Dollar", symbol: "$", abbreviation: "USD", company: platform, createdAt: new Date("2026-01-01")},
            {name: "Euro", symbol: "€", abbreviation: "EUR", company: platform, createdAt: new Date("2026-02-01")},
        ]).then((result) => Object.values(result.insertedIds));
        const nowhere = (await Country.collection.insertOne({name: "Nowhere", code: "NW", phoneCode: "0", company: platform})).insertedId;
        await Company.collection.insertOne({_id: clinic, name: "Perla Dent", addresses: [{country: nowhere}]});
        expect(String(await withTenant(clinic, () => currencyService.defaultIdForCompany(clinic)))).toBe(String(dollar));

        await Company.collection.updateOne({_id: clinic}, {$unset: {addresses: ""}});
        expect(String(await withTenant(clinic, () => currencyService.defaultIdForCompany(clinic)))).toBe(String(dollar));
    }));
});
