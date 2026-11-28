import {Router, RequestHandler} from "express";
import {registerPlatformRouter} from "@coreModule/utilities/security/platformListRegistry";
import {ObjectId} from "mongodb";
import {Document, Model, RefAllowlist} from "mongoose";
import {ZodObject, type ZodType} from "zod";
import type {ValidationContext} from "armonia/src/modules/core/helpers/zodBuilder";
import {apiValidationException, DEFAULT_EXCEPTION_LANGUAGE} from "armonia/src/modules/core/helpers/exceptions";
import {asyncHandler} from "@coreModule/utilities/middlewares/asyncHandler";
import {transactionHandler} from "@coreModule/utilities/middlewares/transactionHandler";
import {getRegisteredActions} from "@coreModule/api/actionDecorator";
import {actionPermissionMW, registerModelAction} from "@coreModule/utilities/security/actionPermissions";
import {TransactionRequiredParams} from "@coreModule/utilities/middlewares/transactionUtils";
import authMW, {AuthenticatedMWType} from "@coreModule/utilities/middlewares/authMW";
import {rateLimiter} from "@coreModule/utilities/middlewares/rateLimiter";
import {schemaSanitizer, SchemaSanitizerMWType} from "@coreModule/utilities/middlewares/schemaSanitizerMW";
import {dslFilterMW, DslFilterMWType} from "@coreModule/utilities/middlewares/dslFilterMW";
import {validateFormZod} from "@coreModule/utilities/middlewares/validateFormZod";
import SchemaGuard from "@coreModule/database/security/schemaGuard";
import {isPlatformOnly, mayUsePlatformOnly} from "@coreModule/database/plugins/platformOnlyPlugin";
import {COLLECTED_DATA, getModelCollectedData} from "@coreModule/database/collections";
import {BaseCrudService, type CreateInput, NATURAL_SORT_COLLATION} from "@coreModule/database/services/baseCrudService";
import {assertCanDelete} from "@coreModule/database/relationsRegistry";
import {escapeRegex} from "@coreModule/utilities/helpers";
import {DeletedDataReadFields, SanitizedFields, UnSanitizedFields} from "armonia/src/modules/core/types";
import {
    validateDeleteForm,
    validateRestoreForm,
    validateSelectForm,
    validateSingleForm,
    validateTableForm,
} from "armonia/src/modules/core/utilities/zod/shared.validator";
import type {
    ApiSelectDatum,
    DeleteForm,
    DeleteResponse,
    RestoreForm,
    RestoreResponse,
    SelectForm,
    SelectResponse,
    SingleForm,
    TableForm,
    TableResponse,
} from "armonia/src/modules/core/types/shared.types";
import {withoutSensitiveFields} from "@coreModule/utilities/security/sensitiveFields";
import {registerRecordResource} from "@coreModule/utilities/endpoints/recordRegistry";

// ── Param helpers ─────────────────────────────────────────────────────────────

/**
 * Default form body when `TCreate` / `TEdit` are omitted.
 * Index signature keeps existing destructuring working; intersection with
 * `TransactionRequiredParams` still types `company`, `session`, `logger`, etc.
 */
export type CrudLooseBody = {[key: string]: any};

/** Create-route params: auth + required transaction session + validated create form. */
export type CrudCreateParams<TCreate extends object = CrudLooseBody> =
    TransactionRequiredParams & TCreate;

/**
 * Update-route params passed to `buildUpdateData`.
 * Includes schema sanitizer fields, the validated edit form, and the pre-update document.
 */
export type CrudUpdateParams<T extends Document, TEdit extends object = CrudLooseBody> =
    TransactionRequiredParams & SchemaSanitizerMWType & TEdit & {
        _id: string;
        existing: T;
    };

/** A select's `ids` are checked again here: a route with its own `selectSchema` may not validate them. */
const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;

/**
 * The ids a select posts to label its stored values (a value past page 1, a disabled select: TD-F70/F71), or `[]` when it
 * asks for a page of options. When they are given, the select answers with only those records, still inside the company
 * and the route's access rules, but without its text search or the client's filters. The built-in `/select` does this. An
 * `overrideSelectHandler` does the same and also drops the narrowing its picker posts (a parent, "active only", "not this
 * one"): a stored value no longer on the list must still show its label (TD-B217).
 */
export function selectIdsOf(params: {ids?: unknown}): string[] {
    return Array.isArray(params.ids)
        ? params.ids.filter((id): id is string => typeof id === "string" && OBJECT_ID_PATTERN.test(id))
        : [];
}

type SelectRouteParams = AuthenticatedMWType & SchemaSanitizerMWType & DslFilterMWType & SelectForm & CrudLooseBody;
type ListRouteParams = AuthenticatedMWType & SchemaSanitizerMWType & DslFilterMWType & TableForm & CrudLooseBody;

// ── Internal param types (merged by middleware chain) ─────────────────────────

type ReadParams   = AuthenticatedMWType & SchemaSanitizerMWType;
type DeleteParams = AuthenticatedMWType & TransactionRequiredParams & DeleteForm;
type RestoreParams = AuthenticatedMWType & TransactionRequiredParams & RestoreForm;

// ── Config ────────────────────────────────────────────────────────────────────

export interface CrudRouterConfig<
    T extends Document,
    TCreate extends object = CrudLooseBody,
    TEdit extends object = CrudLooseBody,
> {
    /** Collection name used by schemaSanitizer (e.g. "countries"). */
    collectionName: string;
    /** The Mongoose model. */
    model: Model<T>;
    /** Service instance extending BaseCrudService. */
    service: BaseCrudService<T, any>;

    /**
     * Zod schema factory for the table/list route.
     * Defaults to the standard `validateTableForm` (pagination + sort + filter).
     * Override only when the list endpoint needs extra validated fields.
     */
    listSchema?: (lang: string, form: any) => ZodObject<any>;

    /**
     * Zod schema factory for the select/dropdown route.
     * Defaults to the standard `validateSelectForm`.
     * Override when the select endpoint needs extra validated fields (e.g. a parent-entity filter).
     */
    selectSchema?: (lang: string, form: any) => ZodObject<any>;

    /**
     * Extra MongoDB filter entries merged into the select route's base `{company}` filter.
     * Receives the validated request params after schema validation.
     * May be async to support service lookups (e.g. resolving parent entities).
     */
    extraSelectFilter?: (params: SelectRouteParams) => Record<string, unknown> | Promise<Record<string, unknown>>;

    /**
     * Extra MongoDB filter entries merged into the list route's base `{company}` filter.
     * Receives the validated request params after schema validation.
     * May be async to support service lookups (e.g. resolving parent entities).
     */
    extraListFilter?: (params: ListRouteParams) => Record<string, unknown> | Promise<Record<string, unknown>>;

    /**
     * When provided, replaces the default `{ company: company._id }` guard on
     * single / update / delete / restore (merged with `_id` where applicable).
     * Use for models with nullable `company` (e.g. platform-global cron jobs).
     */
    documentFilter?: (params: AuthenticatedMWType & CrudLooseBody) => Record<string, unknown> | Promise<Record<string, unknown>>;

    /**
     * When provided, replaces the built-in select route handler entirely.
     * The middleware chain (auth, rate limiting, schema validation) still runs.
     * Use when the select endpoint requires logic incompatible with the default
     * single-field search (e.g. multi-field search, cross-collection lookups).
     */
    overrideSelectHandler?: (params: SelectRouteParams) => Promise<SelectResponse>;

    /** Zod schema factory for the create route. Also receives the {@link ValidationContext} as its 5th argument (D116). */
    createSchema: (lang: string, form: any, writePerms?: any, readPerms?: any, context?: ValidationContext) => ZodType;

    /** Zod schema factory for the edit route (receives write + read permission maps, then the {@link ValidationContext}). */
    editSchema: (lang: string, form: any, writePerms: any, readPerms: any, context?: ValidationContext) => ZodType;

    /** Maps a single Mongoose document to its API DTO shape. */
    toDTO: (doc: T) => unknown;

    /** Maps an array of Mongoose documents to their API DTO shape. */
    toDTOArray: (docs: T[]) => unknown[];

    /**
     * Maps documents to `{ value, label }` pairs for dropdown selects.
     */
    toSelect: (docs: T[]) => ApiSelectDatum[];

    /**
     * Builds the data object passed to `service.create()`.
     * `company` is appended automatically — do not include it here.
     * Receives auth + transaction session + validated create form fields.
     * May be async to support service lookups (e.g. resolving a parent entity by id).
     */
    buildCreateData: (
        params: CrudCreateParams<TCreate>,
    ) => Record<string, any> | Promise<Record<string, any>>;

    /**
     * Builds the `$set` object passed to `service.updateById()`.
     * Called with auth + session + sanitizer + validated edit form + `existing`, and the write-permission map.
     * Must check `writeFields[key]` before including each field.
     * May be async to support service lookups (e.g. resolving a parent entity by id).
     */
    buildUpdateData: (
        params: CrudUpdateParams<T, TEdit>,
        writeFields: SanitizedFields,
    ) => Record<string, any> | Promise<Record<string, any>>;

    /**
     * Document field matched by the select search query (case-insensitive regex).
     * The query string itself always comes from body `name` (ApiSelect / validateSelectForm).
     * @default "name"
     */
    /**
     * Set by `platformListRouteOptions`: the router serves this platform list, so the platform company may use it
     * without running its module (D195, `platformListRegistry`).
     */
    platformListCollection?: string;
    selectSearchField?: string;
    /**
     * More fields the select's search matches, any of them (a person found by first or last name, phone or number).
     * `selectSearchField` still sorts and labels; this only widens the search.
     */
    selectSearchFields?: string[];

    /**
     * Mongoose projection for the select route (space-separated fields).
     * Use when `toSelect` needs fields beyond `_id` and `selectSearchField`
     * (e.g. warehouse labels that include `code`).
     * @default `_id ${selectSearchField}`
     */
    selectProjection?: string;

    /**
     * References the select route populates for `toSelect`, when a label names a linked record (e.g. a dental time
     * off labelled by its dentist, TD-B242). Keep each `select` to the fields the label reads.
     * @default none
     */
    selectPopulate?: {path: string; select: string; populate?: {path: string; select: string}}[];

    /**
     * Extra Mongoose projection fields appended on list / single / create-refetch /
     * update-refetch when SchemaGuard already produced a select string.
     * Use for DTO flags that are `read: "no-permission"` on the schema (so they
     * never land in `populate.select`) but the UI still needs them (e.g. Role
     * `canEdit` / `canDelete`). When SchemaGuard leaves select empty, the find
     * stays unprojected so those fields are included with the rest of the document.
     */
    extraDocumentSelect?: string;

    /** Used in log messages. Defaults to `model.modelName`. */
    entityName?: string;

    /** Extra middleware inserted in the PUT route after rateLimiter (e.g. `mediaUploadMW`). */
    createMiddleware?: RequestHandler[];

    /**
     * Replaces the create route's check of the model `create` permission; throw to refuse. Use when another permission
     * may also create, e.g. a requestable platform list, where a company other than the platform creates with its
     * `request` permission (`platformListRouteOptions`, D160). It must still check the `create` permission where that applies.
     */
    checkCreatePermission?: (params: CrudCreateParams<TCreate>) => void | Promise<void>;

    /** Extra middleware inserted in the PATCH route after rateLimiter (e.g. `mediaUploadMW`). */
    editMiddleware?: RequestHandler[];

    /**
     * Called after `service.create()` completes (within the same transaction), before the response re-fetch.
     * Receives the created document and the full request params.
     * Use for post-create side effects like updating related documents, emitting notifications, or sending emails.
     */
    afterCreate?: (created: T, params: CrudCreateParams<TCreate>) => Promise<void>;

    /**
     * Called after `service.updateById()` completes.
     * Receives the full validated params and the pre-update document.
     * Use for side effects like deleting old media or emitting notifications.
     */
    afterUpdate?: (
        params: TransactionRequiredParams & SchemaSanitizerMWType & TEdit & {_id: string},
        existing: T,
    ) => Promise<void>;

    /**
     * Called before deletion. Receives the full validated params and the found document.
     * Throw to abort deletion (e.g. entity is in use). Core's relation check (`assertCanDelete`) still runs,
     * after `afterDelete` in the same transaction (D66), so records the hooks delete with it do not block.
     */
    beforeDelete?: (params: DeleteParams, doc: T) => Promise<void>;

    /**
     * Called after `service.deleteById()` completes (within the same transaction).
     * Receives the full validated params and the deleted document.
     * Use for relational cleanup (e.g. removing back-references from related documents).
     */
    afterDelete?: (params: DeleteParams, doc: T) => Promise<void>;

    /**
     * Called after the built-in restore (within the same transaction), with the restored
     * document. Use to put back what `afterDelete` removed (e.g. back-references).
     */
    afterRestore?: (params: RestoreParams, doc: T) => Promise<void>;

    /**
     * When provided, replaces the built-in restore itself (finding and restoring the record).
     * Core still runs the middleware chain (auth, rate limiting, form validation, transaction) and
     * checks the model's `restore` permission before calling it (CORE-04), so the override does not.
     * Use when restore requires pre-restore validation or post-restore side effects that
     * cannot be expressed as simple before/after hooks (e.g. checking related entity availability).
     */
    overrideRestoreHandler?: (params: RestoreParams) => Promise<RestoreResponse>;

    /**
     * Replaces the default `toDTOArray(docs)` call in the list route.
     * Use when the list response needs extra async data (e.g. statistics, related counts).
     * Receives the fetched documents and the full request params.
     */
    enrichList?: (docs: T[], params: ListRouteParams) => Promise<unknown[]>;

    /**
     * Replaces the default `toDTO(doc)` call in the single route.
     * Use when the single response needs extra async data (e.g. statistics, related entities).
     * Receives the fetched document and the full request params.
     */
    enrichSingle?: (doc: T, params: ReadParams & SingleForm) => Promise<unknown>;

    /**
     * Replaces the default `toDTO(doc)` call in the update route's response.
     * Use when the update response needs extra async data (e.g. statistics).
     * Receives the re-fetched document and the full request params.
     */
    enrichUpdate?: (
        doc: T,
        params: TransactionRequiredParams & SchemaSanitizerMWType & TEdit & {_id: string},
    ) => Promise<unknown>;

    /**
     * Action class whose methods are decorated with @action().
     * Each decorated method is registered as POST /{methodName} on this router.
     * The class is instantiated once when the router is created — handlers must be stateless.
     * Place the class in `{entity}.actions.ts` alongside the schema files.
     *
     * @example
     * ```ts
     * // edifice.actions.ts
     * export class EdificeActions {
     *   @action({ auth: "private", schema: myFormSchema })
     *   async cancelModification(params: any) { ... }
     * }
     *
     * // edifice route file
     * createCrudRouter({ ..., actions: EdificeActions })
     * // → registers POST /cancelModification
     * ```
     */
    actions?: new () => any;

    /**
     * Default sort applied to the list route when the caller provides no `sortBy`/`sortOrder`.
     * @default { createdAt: -1 }
     */
    defaultSort?: Record<string, 1 | -1>;

    /**
     * Default sort applied to the select/dropdown route.
     * @default { [selectSearchField]: 1 }
     */
    selectSort?: Record<string, 1 | -1>;

    /**
     * Order text by the numbers in it ("Floor 2" before "Floor 10") in the list and select routes, whichever column
     * they sort by (D165). The queries then run with {@link NATURAL_SORT_COLLATION}, which a plain index cannot serve,
     * so turn it on only for lists that stay small per company.
     */
    naturalSort?: boolean;

    /** Per-route rate limits (requests per minute). */
    rateLimits?: {
        /** Applied to select, list, and single routes. @default 60 */
        read?: number;
        /** Applied to create and update routes. @default 30 */
        write?: number;
        /** Applied to delete and restore routes. @default 20 */
        delete?: number;
    };
}

// ── Factory ───────────────────────────────────────────────────────────────────

/**
 * Generates a fully wired Express router with 7 standard CRUD routes:
 *
 * | Method | Path       | Handler  |
 * |--------|------------|----------|
 * | POST   | /select    | dropdown list `{ value, label }[]` |
 * | POST   | /          | paginated table list               |
 * | POST   | /single    | single record by `_id`             |
 * | PUT    | /          | create                             |
 * | PATCH  | /          | update (permission-aware)          |
 * | DELETE | /          | soft-delete (relation-safe)        |
 * | PATCH  | /restore   | restore soft-deleted               |
 *
 * All routes apply `authMW("private")`, rate limiting, Zod validation,
 * SchemaGuard field sanitization, and (for write routes) transaction wrapping.
 * The DELETE route runs `assertCanDelete` after the delete and its hooks, in the same transaction.
 *
 * @example
 * export const { router } = createCrudRouter({
 *     collectionName: "countries",
 *     model: Country,
 *     service: countryService,
 *     createSchema: createCountryFormSchema,
 *     editSchema: editCountryFormSchema,
 *     toDTO: countryToDTO,
 *     toDTOArray: countriesToDTO,
 *     toSelect: countriesToSelect,
 *     buildCreateData: ({ name, code, phoneCode }) => ({ name, code: code.toUpperCase(), phoneCode }),
 *     buildUpdateData: ({ name, code, phoneCode }, w) => ({
 *         ...(name      !== undefined && w.name      && { name }),
 *         ...(code      !== undefined && w.code      && { code: code.toUpperCase() }),
 *         ...(phoneCode !== undefined && w.phoneCode && { phoneCode }),
 *     }),
 * });
 */
export function createCrudRouter<
    T extends Document,
    TCreate extends object = CrudLooseBody,
    TEdit extends object = CrudLooseBody,
>(config: CrudRouterConfig<T, TCreate, TEdit>): { router: Router } {
    const {
        collectionName,
        model,
        service,
        toDTO,
        toDTOArray,
        toSelect,
        buildCreateData,
        buildUpdateData,
        selectSearchField = "name",
        entityName = model.modelName,
        rateLimits = {},
    } = config;

    const defaultSort  = config.defaultSort  ?? {_id: -1};
    const selectSort   = config.selectSort   ?? {[selectSearchField]: 1};
    const selectProjection = config.selectProjection ?? `_id ${selectSearchField}`;
    const queryCollation = config.naturalSort ? {collation: NATURAL_SORT_COLLATION} : {};

    function documentSelect(populateSelect: string | undefined): string {
        const extra = config.extraDocumentSelect;
        if (!extra) return populateSelect || "";
        if (!populateSelect) return "";
        return `${populateSelect} ${extra}`;
    }

    const listSchema         = config.listSchema         ?? ((lang: string, form: any) => validateTableForm(lang, form));
    const selectSchema       = config.selectSchema       ?? ((lang: string, form: any) => validateSelectForm(lang, form));
    const extraSelectFilter  = config.extraSelectFilter  ?? (() => ({}));
    const extraListFilter    = config.extraListFilter    ?? (() => ({}));
    const documentFilter     = config.documentFilter;

    async function docFilterForId(params: AuthenticatedMWType, id: string): Promise<Record<string, unknown>> {
        if (documentFilter) {
            return {_id: new ObjectId(id), ...(await documentFilter(params))};
        }
        return {_id: new ObjectId(id), company: params.company._id};
    }

    const readLimit   = rateLimits.read    ?? 60;
    const writeLimit  = rateLimits.write   ?? 30;
    const deleteLimit = rateLimits.delete  ?? 20;

    const router = Router();

    // ── POST /select ──────────────────────────────────────────────────────────

    /* One handler for the route and for chat (D162): the record registry runs it with the same checks the route's
       middleware runs, so a record shared in a message is listed and labelled exactly as this select would. */
    const runSelect = async (params: SelectRouteParams): Promise<SelectResponse> => {
        if (config.overrideSelectHandler) {
            return config.overrideSelectHandler(params);
        }

        const {logger, languageCode, actionUserCtx, company, dslFilterQuery} = params;
        // Canonical search key is body `name` (validateSelectForm + ApiSelect). Apply it to
        // `selectSearchField` on the document — do not read params[selectSearchField], or
        // entities with title/sku/orderNumber never filter when the client posts `name`.
        const name: string | undefined = params.name;

        logger.start(`Fetching ${entityName} for select...`);

        const selectSanitizeFields = Object.fromEntries(
            selectProjection
                .split(/\s+/)
                .filter((f) => f && f !== "_id" && !f.startsWith("-"))
                .map((f) => [f, {}]),
        );
        SchemaGuard.sanitizeFields(model, selectSanitizeFields, "read", actionUserCtx, languageCode);

        const filter: Record<string, unknown> = {
            company: company._id,
            ...(await extraSelectFilter(params)),
        };
        // `ids` asks for the labels of stored values (a disabled select, a value past page 1): only those records,
        // whatever the search or the client's filters, still inside the company and the route's own filter (TD-F70/F71).
        const ids = selectIdsOf(params);
        if (ids.length > 0) {
            filter._id = {$in: ids};
        } else {
            if (name !== undefined && name !== "") {
                const match = {$regex: escapeRegex(String(name).trim()), $options: "i"};
                if (config.selectSearchFields?.length) filter.$or = config.selectSearchFields.map((field) => ({[field]: match}));
                else filter[selectSearchField] = match;
            }
            if (dslFilterQuery && Object.keys(dslFilterQuery as object).length > 0) {
                filter.$and = [...((filter.$and as unknown[]) ?? []), dslFilterQuery];
            }
        }

        const [docs, total] = await Promise.all([
            service.find(
                filter,
                {logger, languageCode, ...queryCollation},
                config.selectPopulate,
                selectProjection,
                selectSort,
                params.limit,
                (params.page - 1) * params.limit,
            ),
            service.count(filter, {logger, languageCode}),
        ]);

        logger.finish(`Finished fetching ${entityName} for select!`);
        return {data: toSelect(docs as T[]), total} as SelectResponse;
    };

    router.post(
        "/select",
        authMW("private"),
        ...platformOnlyGuard(model),
        rateLimiter({windowMs: 60000, max: readLimit}),
        validateFormZod((lang, form) => selectSchema(lang ?? "", form)),
        schemaSanitizer({model: collectionName, requiredModes: ["read"]}),
        dslFilterMW({model: collectionName, fieldName: "filters"}),
        asyncHandler(runSelect),
    );
    registerRecordResource(router, {collection: collectionName, model, selectSchema, runSelect});

    // ── POST / (list) ─────────────────────────────────────────────────────────

    router.post(
        "",
        authMW("private"),
        ...platformOnlyGuard(model),
        rateLimiter({windowMs: 60000, max: readLimit}),
        validateFormZod((lang, form) => listSchema(lang ?? "", form)),
        schemaSanitizer({model: collectionName, requiredModes: ["read"]}),
        dslFilterMW({model: collectionName}),
        asyncHandler(async (params: ListRouteParams) => {
            const {logger, languageCode, company, limit, offset, sortBy, sortOrder, sanitizedReadFields, dslFilterQuery} = params;

            logger.start(`Fetching ${entityName} list...`);

            // SEC-06: rows of a list never carry sensitive fields; the sheet reads them through /single.
            const populate = SchemaGuard.generatePopulate(withoutSensitiveFields(sanitizedReadFields, model.schema), model.schema);
            const filter: Record<string, unknown> = {
                ...(documentFilter
                    ? await documentFilter(params)
                    : {company: company._id}),
                ...(await extraListFilter(params)),
            };
            if (dslFilterQuery && Object.keys(dslFilterQuery as object).length > 0) {
                filter.$and = [...((filter.$and as unknown[]) ?? []), dslFilterQuery];
            }

            const [docs, total] = await Promise.all([
                service.find(filter, {logger, languageCode, ...queryCollation}, populate.populate, documentSelect(populate.select), !!sortBy && !!sortOrder ? {[sortBy]: sortOrder === "asc" ? 1 : -1} : defaultSort, limit, offset ?? 0),
                service.count(filter, {logger, languageCode}),
            ]);

            logger.finish(`Finished fetching ${entityName} list!`);
            const listData = config.enrichList
                ? await config.enrichList(docs as T[], params)
                : toDTOArray(docs);
            return {data: listData, total} as TableResponse<unknown>;
        }),
    );

    // ── POST /single ──────────────────────────────────────────────────────────

    router.post(
        "/single",
        authMW("private"),
        ...platformOnlyGuard(model),
        rateLimiter({windowMs: 60000, max: readLimit}),
        validateFormZod(validateSingleForm),
        schemaSanitizer({model: collectionName, requiredModes: ["read"]}),
        asyncHandler(async (params: ReadParams & SingleForm) => {
            const {logger, languageCode, company, _id, sanitizedReadFields} = params;

            logger.start(`Fetching ${entityName} ${_id}...`);

            const populate = SchemaGuard.generatePopulate(sanitizedReadFields, model.schema);
            const doc = await service.findOneOrThrow(
                await docFilterForId(params, _id),
                {logger, languageCode},
                populate.populate,
                documentSelect(populate.select),
            );

            logger.finish(`Fetched ${entityName} ${_id}`);
            return config.enrichSingle
                ? await config.enrichSingle(doc, params)
                : toDTO(doc);
        }),
    );

    // ── PUT / (create) ────────────────────────────────────────────────────────

    router.put(
        "",
        authMW("private"),
        ...platformOnlyGuard(model),
        rateLimiter({windowMs: 60000, max: writeLimit}),
        transactionHandler(),
        ...(config.createMiddleware ?? []) as RequestHandler[],
        validateFormZod((lang, form, _writeFields, _readFields, context) => config.createSchema(lang ?? "", form, undefined, undefined, context)),
        asyncHandler(async (params: CrudCreateParams<TCreate>) => {
            const {logger, languageCode, session, company, actionUserCtx} = params;

            logger.start(`Creating ${entityName}...`);
            if (config.checkCreatePermission) await config.checkCreatePermission(params);
            else SchemaGuard.checkModelPermission(model, "create", actionUserCtx, languageCode);

            const createData = await buildCreateData(params);
            const createPayload = Object.prototype.hasOwnProperty.call(createData, "company")
                ? createData
                : {...createData, company};
            const created = await service.create(
                createPayload as unknown as CreateInput<T>,
                {session, logger, languageCode, auditUserId: actionUserCtx.userId},
            );

            await config.afterCreate?.(created, params);

            let result: unknown;
            try {
                const readFields = SchemaGuard.sanitizeFields(model, getModelCollectedData(collectionName).readFields!, "read", actionUserCtx, languageCode);
                const populate = SchemaGuard.generatePopulate(readFields, model.schema);
                const populated = await service.findOneOrThrow(
                    await docFilterForId(params, created._id.toString()),
                    {session, logger, languageCode},
                    populate.populate,
                    documentSelect(populate.select),
                );
                result = toDTO(populated);
            } catch {
                logger.debug(`User has no read permission on ${entityName}`);
            }

            logger.finish(`Created ${entityName} ${created._id}`);
            return result ?? {_id: created._id.toString()};
        }),
    );

    // ── PATCH / (update) ──────────────────────────────────────────────────────

    router.patch(
        "",
        authMW("private"),
        ...platformOnlyGuard(model),
        rateLimiter({windowMs: 60000, max: writeLimit}),
        transactionHandler(),
        ...(config.editMiddleware ?? []) as RequestHandler[],
        schemaSanitizer({model: collectionName, requiredModes: ["read", "write"]}),
        validateFormZod((lang, _form, writeFields, readFields, context) =>
            config.editSchema(lang ?? "", null, writeFields, readFields, context)
        ),
        asyncHandler(async (params: TransactionRequiredParams & SchemaSanitizerMWType & TEdit & {_id: string}) => {
            const {logger, languageCode, session, _id, company, actionUserCtx, sanitizedWriteFields} = params;

            logger.start(`Updating ${entityName} ${_id}...`);

            const existing = await service.findOneOrThrow(
                await docFilterForId(params, _id),
                {session, logger, languageCode},
            );

            const updateData = await buildUpdateData({...params, existing}, sanitizedWriteFields ?? {});
            const $setFields: Record<string, unknown> = {};
            const $unsetFields: Record<string, string> = {};
            for (const [key, value] of Object.entries(updateData)) {
                if (value === null) $unsetFields[key] = "";
                else $setFields[key] = value;
            }
            const mongoUpdate: Record<string, unknown> = {};
            if (Object.keys($setFields).length) mongoUpdate.$set = $setFields;
            if (Object.keys($unsetFields).length) mongoUpdate.$unset = $unsetFields;
            await service.updateById(
                existing._id,
                mongoUpdate,
                {session, logger, languageCode, auditUserId: actionUserCtx.userId, returnNew: true},
            );

            await config.afterUpdate?.(params, existing);

            let result: unknown;
            try {
                const readFields = SchemaGuard.sanitizeFields(model, getModelCollectedData(collectionName).readFields!, "read", actionUserCtx, languageCode);
                const populate = SchemaGuard.generatePopulate(readFields, model.schema);
                const populated = await service.findOneOrThrow(
                    await docFilterForId(params, existing._id.toString()),
                    {session, logger, languageCode},
                    populate.populate,
                    documentSelect(populate.select),
                );
                result = config.enrichUpdate
                    ? await config.enrichUpdate(populated, params)
                    : toDTO(populated);
            } catch {
                logger.debug(`User has no read permission on ${entityName}`);
            }

            logger.finish(`Updated ${entityName} ${_id}`);
            return result;
        }),
    );

    // ── DELETE / (soft-delete) ────────────────────────────────────────────────

    router.delete(
        "",
        authMW("private"),
        ...platformOnlyGuard(model),
        rateLimiter({windowMs: 60000, max: deleteLimit}),
        validateFormZod(validateDeleteForm),
        transactionHandler(),
        asyncHandler(async (params: DeleteParams) => {
            const {logger, languageCode, session, _id, company, actionUserCtx} = params;

            logger.start(`Deleting ${entityName} ${_id}...`);
            SchemaGuard.checkModelPermission(model, "delete", actionUserCtx, languageCode);

            // Live rows only, admins included: deleting an already-deleted row would
            // rewrite deletedAt / deletedBy and run afterDelete side effects again
            const doc = await service.findOneOrThrow(
                await docFilterForId(params, _id),
                {session, logger, languageCode, withDeleted: false},
            );

            await config.beforeDelete?.(params, doc);

            await service.deleteById(_id, {session, logger, languageCode, auditUserId: actionUserCtx.userId});

            await config.afterDelete?.(params, doc);

            // Relation safety is core's, whatever the hooks do (CORE-04, D66). It runs last, in the same transaction:
            // what the hooks cascaded no longer counts, and a reference left behind refuses (rolls back) the delete.
            await assertCanDelete(model.modelName, doc._id, languageCode, session);

            let response: DeleteResponse = {message: `${entityName} successfully deleted`};
            try {
                const sanitizedDelete = SchemaGuard.sanitizeFields(model, DeletedDataReadFields, "read", actionUserCtx, languageCode);
                const populate = SchemaGuard.generatePopulate(sanitizedDelete, model.schema);
                const deleted = await service.findById(doc._id, {session, logger, languageCode}, populate.populate, populate.select);
                if (deleted) {
                    response = {
                        ...response,
                        deletedAt:  sanitizedDelete.deletedAt ? (deleted as any).deletedAt : undefined,
                        deletedBy:  sanitizedDelete.deletedBy && (deleted as any).deletedBy?._id
                            ? {
                                _id:     (deleted as any).deletedBy._id.toString(),
                                name:    (deleted as any).deletedBy.name,
                                surname: (deleted as any).deletedBy.surname,
                            }
                            : undefined,
                    };
                }
            } catch {
                // no-op: user has no read permission on deleted metadata
            }

            logger.finish(`Deleted ${entityName} ${_id}`);
            return response;
        }),
    );

    // ── PATCH /restore ────────────────────────────────────────────────────────

    router.patch(
        "/restore",
        authMW("private"),
        ...platformOnlyGuard(model),
        rateLimiter({windowMs: 60000, max: deleteLimit}),
        validateFormZod(validateRestoreForm),
        transactionHandler(),
        asyncHandler(async (params: RestoreParams) => {
            const {logger, languageCode, session, _id, actionUserCtx, company} = params;

            // The restore permission is core's, whoever restores (CORE-04): an override only replaces the restore itself.
            SchemaGuard.checkModelPermission(model, "restore", actionUserCtx, languageCode);
            if (config.overrideRestoreHandler) {
                return config.overrideRestoreHandler(params);
            }

            logger.start(`Restoring ${entityName} ${_id}...`);

            const restored = await service.restoreOneOrThrow(
                await docFilterForId(params, _id),
                {session, logger, languageCode, auditUserId: actionUserCtx.userId},
            );
            await config.afterRestore?.(params, restored);

            logger.finish(`Restored ${entityName} ${_id}`);
            return {message: `${entityName} successfully restored`} as RestoreResponse;
        }),
    );

    // ── @action() routes ──────────────────────────────────────────────────────

    if (config.actions) {
        mountActions(router, config.actions, config.model);
    }

    if (config.platformListCollection) registerPlatformRouter(router, config.platformListCollection);
    return {router};
}

/**
 * A platform-only model's guard (platformOnlyPlugin, D161), run right after `authMW` on every route and action of its
 * router: a session in a company that may not use the model gets `platform_company_required`. Empty for other models.
 */
function platformOnlyGuard(model: Model<any>): RequestHandler[] {
    if (!isPlatformOnly(model)) return [];
    return [(req, _res, next) => {
        const {company, actionUserCtx, languageCode} = req.body ?? {};
        if (mayUsePlatformOnly(model, company, actionUserCtx?.modules)) return next();
        next(apiValidationException("platform_company_required", "", null, languageCode ?? DEFAULT_EXCEPTION_LANGUAGE));
    }];
}

/**
 * Mounts each `@action` of `ActionsClass` as POST `/<methodName>` on `router`. A signed-in (not public) action
 * is a permission of `model` (D14): it is registered for the roles UI and checked right after `authMW`.
 */
export function mountActions(router: Router, ActionsClass: new () => any, model: Model<any>): void {
    const actionsInstance = new ActionsClass();
    for (const {methodName, options} of getRegisteredActions(ActionsClass)) {
        const mw: RequestHandler[] = [];
        if (options.auth !== false) {
            const auth = options.auth ?? "private";
            const memberCompany = options.memberCompany ? {model, method: options.permission ?? methodName} : undefined;
            mw.push(authMW(auth, {portalBuyer: options.portalBuyer, memberCompany}));
            mw.push(...platformOnlyGuard(model));
            // A public action has no signed-in caller to hold a permission; a self-service one needs none.
            if (auth !== "public" && !options.selfService) {
                const permission = options.permission ?? methodName;
                registerModelAction(model, permission, options.scope);
                mw.push(actionPermissionMW(model, permission, options.scope));
            }
        }
        if (options.rateLimit)      mw.push(rateLimiter(options.rateLimit));
        if (options.transaction)    mw.push(transactionHandler());
        if (options.middleware?.length) mw.push(...options.middleware as RequestHandler[]);
        if (options.schema)         mw.push(validateFormZod((lang, form, _writeFields, _readFields, context) => options.schema!(lang ?? "", form, undefined, undefined, context)));
        const handler = (actionsInstance[methodName] as Function).bind(actionsInstance);
        router.post(`/${methodName}`, ...mw, asyncHandler(handler));
    }
}
