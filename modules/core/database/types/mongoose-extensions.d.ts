import "mongoose";
import {COLUMN_TYPE} from "armonia/src/modules/core/database/filter/typeOperators";
import {EnumTone} from "armonia/src/modules/core/api/company/private/users/tableConfig.form.response.type";

declare module "mongoose" {

    export type PermissionAction = "read" | "write";
    export type ModelPermissionAction = "create" | "delete" | "restore";
    export type AccessMode = "strict" | "loose";

    export interface PermissionRule {
        read?: string;
        write?: string;
        publicRead?: boolean;
        publicWrite?: boolean;
    }
    export interface ModelPermissionRule {
        create?: string;
        delete?: string;
        restore?: string;
        publicCreate?: boolean;
        publicDelete?: boolean;
    }

    export interface FieldPermissions {
        self?: PermissionRule;
        others?: PermissionRule;
    }
    export interface ModelPermissions {
        self?: ModelPermissionRule;
        others?: ModelPermissionRule;
    }

    export interface SchemaOptions {
        // if no permissions are provided, the default permission behavior is applied
        permissions?: ModelPermissions;
        // if access mode is strict, self and others permissions are applied, otherwise just self
        accessMode?: AccessMode;
        // set by requestablePlugin: the model's rows may be requested by companies other than the platform (D160)
        requestable?: boolean;
        // set by platformOnlyPlugin: only the platform company (and companies with a registered module) may use the model (D161)
        platformOnly?: boolean;
        // set by platformHiddenPlugin: the platform's report desk may hide one company's record from the public (D191)
        platformHidden?: boolean;
    }


    /**
     * For ref paths: which nested keys to expose when populated.
     * Used by schemaToFieldAllowlist; schema is source of truth.
     */
    export interface RefAllowlist {
        keys?: Record<string, RefAllowlist | Record<string, never>>;
    }

    export interface SchemaTypeOptions<T> {
        /**
         * Fine-grained permissions for the field, differentiated between document owner (self)
         * and other users in the same organization/tenant.
         */
        permissions?: FieldPermissions;
        /**
         * For ref fields: which populated keys to allow. Used by schemaToFieldAllowlist.
         */
        refAllowlist?: RefAllowlist;
        /**
         * Special-category data (SEC-06, D39). Its permission tags (this field and everything under it) are left
         * out of default-role group grants unless the role lists the group in `sensitivePermissionGroups`, and the
         * field may never appear in a snippet.
         */
        sensitivity?: "health" | "identity" | "payment";
        /**
         * `false` keeps the field out of the change history (D213): bookkeeping (unread counters, link versions) that
         * changes on every read or send. An update changing nothing else writes no entry.
         */
        audit?: false;

        dynamicTableConfiguration?: {
            /**
             * When false, the field is excluded from dynamic filter field generation.
             * Default is true (filterable).
             */
            filterable?: boolean;
            /**
             * This value determines if the column in dynamic table configuration generation is visible. user can override this
             */
            visible?: boolean;
            /**
             * This value determines if the column in dynamic table configuration generation is sortable. user can override this
             */
            sortable?: boolean;
            /**
             * This value determines the column type in dynamic table configuration generation. user can override this
             */
            cellType?: COLUMN_TYPE;

            dtoPath?: string;

            /**
             * For ref/ObjectId columns: ordered field paths from the populated document used to build the display label.
             * Passed to client as-is (fully serializable). Client joins values with space.
             * E.g. ["name", "surname"] → "John Doe".
             * Prefix a segment with `!` for a literal (no field lookup); when any literal is present,
             * segments are concatenated with no separator (put spaces inside the literal if needed).
             * E.g. ["quantity", "!x ", "snapshot.title"].
             * Fallback when unset: single "name" field for backward compatibility.
             */
            refDisplayKey?: string[];

            /**
             * Max badges to show inline for multi-value objectId/array cells before collapsing
             * to a count popover. Default on the client is 2.
             */
            maxInlineItems?: number;

            /**
             * Optional in-app path for objectId cells. `{_id}` is replaced with the
             * referenced document id
             */
            hrefTemplate?: string;

            /**
             * For number columns holding money: path on the row to its currency (a record field such as
             * `priceCurrency`, or a `currency` the list route adds), so the cell reads "€ 12.50" (UX-07, D149).
             */
            currencyPath?: string;

            /**
             * Path on the referenced document holding a media ref (e.g. "photo"), shown as an
             * avatar on each badge of an objectId cell. The path must be on the field's
             * `refAllowlist` or it never reaches the client.
             */
            avatarPath?: string;

            /**
             * Path on the referenced document holding an ISO country code, shown as a flag on
             * each badge. Defaults to "code" for `ref: "Country"` fields; set "" to opt out.
             */
            flagCodePath?: string;

            /**
             * Enum value → semantic tone for the list badge: "success" | "warning" |
             * "danger" | "info" | "neutral". Declare only the values that carry meaning;
             * anything left out renders as a plain outline badge.
             *
             * The schema says what a value *means*, never how it looks — the panel owns
             * the palette, so a theme change does not touch a single schema.
             *
             * E.g. `{won: "success", lost: "danger", negotiation: "warning"}`.
             */
            enumTones?: Record<string, EnumTone>;

            /**
             * When true, the field is excluded from filters and from table config columns.
             */
            hideColumn?: boolean;
        }

    }

    export interface SchemaType<T = any> {
        options: SchemaTypeOptions<T> & {
            permissions?: FieldPermissions;
        };
    }

    /**
     * Query helpers added by softDeletePlugin.
     * `noDeleted()` is what `withDeleted: false` calls on BaseCrudService.
     */
    interface Query<ResultType, DocType, THelpers = {}, RawDocType = DocType> {
        noDeleted(): this;
        withDeleted(): this;
        onlyDeleted(): this;
    }
}

