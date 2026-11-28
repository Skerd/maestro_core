/**
 * What a record's change history leaves out (D200). Some records hide part of themselves until something happens (a
 * dental patient's name and contact stay hidden from a clinic until the patient chooses it); their history must not
 * show it either, or the hidden value is one click away under Activity. A module declares the mask per collection in
 * `moduleBootstrap.auditTimelineMasks`, so core names no vertical (CORE-01).
 *
 * @module domain/audit/auditTimelineMasks
 */

export type AuditTimelineMaskContext = {
    /** The record whose history is read, with the `fields` the definition asked for. */
    record: Record<string, unknown>;
};

export type AuditTimelineMask = {
    /** Top-level fields whose changes no entry shows. */
    hiddenFields: readonly string[];
    /** Users no entry names; their entries show `hiddenActorLabel` instead of their name. */
    hiddenActorIds: readonly string[];
    /** Who the hidden users are, by language code, `en-US` the fallback (e.g. "Patient"). */
    hiddenActorLabel: Readonly<Record<string, string>>;
};

export type AuditTimelineMaskDefinition = {
    /** The collection whose history it masks. */
    collectionName: string;
    /** The record fields `maskFor` reads. */
    fields: readonly string[];
    /** The mask for the record as it is now, or null when it hides nothing. */
    maskFor: (context: AuditTimelineMaskContext) => AuditTimelineMask | null;
};

type RegisteredMask = AuditTimelineMaskDefinition & {module: string};

const masks = new Map<string, RegisteredMask>();

/**
 * Registers a module's history masks. The bootstrap loader calls it with the module's folder name; loading the same
 * module again replaces its entries, while a collection another module already masks is a configuration error.
 */
export function registerAuditTimelineMasks(module: string, definitions: readonly AuditTimelineMaskDefinition[]): void {
    for (const definition of definitions) {
        const existing = masks.get(definition.collectionName);
        if (existing && existing.module !== module) {
            throw new Error(`History of '${definition.collectionName}' (module '${module}') is already masked by '${existing.module}'`);
        }
        masks.set(definition.collectionName, {...definition, module});
    }
}

/** The mask registered for this collection, if any. */
export function auditTimelineMaskDefinition(collectionName: string): AuditTimelineMaskDefinition | undefined {
    return masks.get(collectionName);
}

/** The hidden users' label in this language, else English. */
export function hiddenActorLabel(mask: AuditTimelineMask, languageCode: string): string {
    return mask.hiddenActorLabel[languageCode] ?? mask.hiddenActorLabel["en-US"] ?? "";
}
