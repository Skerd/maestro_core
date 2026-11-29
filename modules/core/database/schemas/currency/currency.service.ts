import type {ClientSession} from "mongoose";
import type {ObjectId} from "mongodb";
import {BaseCrudService} from "@coreModule/database/services/baseCrudService";
import Currency, {ICurrency} from "@coreModule/database/schemas/currency/currency";
import Company from "@coreModule/database/schemas/company/company";
import Country from "@coreModule/database/schemas/country/country";

export class CurrencyService extends BaseCrudService<ICurrency, typeof Currency> {
    constructor() {
        super(Currency, "Currency");
    }

    /**
     * The currency a company's new settings start in (D212): its country's (the country of its first address, by ISO
     * 4217 code) when the platform's currency list has it, else the list's first row (D160). Undefined only when the
     * list is empty.
     *
     * @example const currency = await currencyService.defaultIdForCompany(company._id, {session});
     */
    async defaultIdForCompany(companyId: ObjectId, options: {session?: ClientSession | null} = {}): Promise<ObjectId | undefined> {
        const session = options.session ?? null;
        const company = await Company.findById(companyId).select("addresses.country").session(session).lean<{addresses?: {country?: ObjectId}[]}>();
        const countryId = company?.addresses?.find((address) => address.country)?.country;
        const country = countryId ? await Country.findById(countryId).select("currency").session(session).lean<{currency?: string}>() : null;
        const local = country?.currency
            ? await Currency.findOne({abbreviation: country.currency}).sort({createdAt: 1}).select("_id").session(session).lean<{_id: ObjectId}>()
            : null;
        if (local) return local._id;
        const first = await Currency.findOne({}).sort({createdAt: 1}).select("_id").session(session).lean<{_id: ObjectId}>();
        return first?._id;
    }
}

export const currencyService = new CurrencyService();
