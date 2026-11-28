import {rolePermissionService} from "@coreModule/database/schemas/rolePermission/rolePermission.service";

/**
 * Whether a company member may see health data at all (D201): a company admin, or a role holding the read permission
 * of at least one field marked `sensitivity: "health"` (SEC-06). Sealed health files are served only to them, so a
 * role kept away from medical records (a clinic's front desk) cannot open X-rays by their link either.
 */
export async function mayReadHealthData(member: {isAdmin?: boolean; permissions?: readonly string[]}): Promise<boolean> {
    if (member.isAdmin) return true;
    const reads = (member.permissions ?? []).filter((tag) => tag.includes("[read:"));
    if (!reads.length) return false;
    return rolePermissionService.exists({tag: {$in: reads}, sensitivity: "health"});
}
