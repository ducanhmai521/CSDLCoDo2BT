import { VIOLATION_CATEGORIES } from "./violationPoints";
import { v } from "convex/values";
import { mutation, query, QueryCtx, MutationCtx, internalMutation, internalQuery, action } from "./_generated/server";
import { getUserId } from "./lib/auth";
import { api, internal } from "./_generated/api";
import { Doc, Id } from "./_generated/dataModel";
import { addReportingPointsHelper } from "./reportingPoints";

const ATTENDANCE_VIOLATIONS = [
    "Nghỉ học có phép",
    "Đi học muộn có phép",
    "Đi học muộn không phép",
    "Nghỉ học không phép",
];
const normClass = (s: string) => (s || "").trim().toUpperCase().replace(/\s+/g, "");
const normName = (s?: string) => (s ?? "").normalize("NFC").trim().toLowerCase().replace(/\s+/g, " ");

async function checkForDuplicate(
    ctx: QueryCtx,
    args: {
        violationDate: number;
        violationType: string;
        violatingClass: string;
        studentName?: string;
        targetType: "student" | "class";
    }
) {
    const startOfDay = new Date(args.violationDate);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(args.violationDate);
    endOfDay.setHours(23, 59, 59, 999);

    const sameDay = await ctx.db
        .query("violations")
        .withIndex("by_violatingClass_and_date", (q) =>
            q
                .eq("violatingClass", normClass(args.violatingClass))
                .gte("violationDate", startOfDay.getTime())
                .lte("violationDate", endOfDay.getTime())
        )
        .collect();

    const isAttendance =
        args.targetType === "student" &&
        ATTENDANCE_VIOLATIONS.includes(args.violationType);

    return sameDay.find((e) => {
        if (args.targetType === "student" && args.studentName) {
            if (normName(e.studentName) !== normName(args.studentName)) return false;
            return isAttendance
                ? ATTENDANCE_VIOLATIONS.includes(e.violationType)
                : e.violationType === args.violationType;
        }
        return e.targetType === "class" && e.violationType === args.violationType;
    });
}

export const generateUploadUrl = mutation(async (ctx) => {
    return await ctx.storage.generateUploadUrl();
});

/** Internal helper: fetch the effective violation categories (DB override → hardcoded). */
async function getActiveCategories(ctx: QueryCtx) {
    const row = await ctx.db
        .query("settings")
        .withIndex("by_key", (q) => q.eq("key", "violationCategories"))
        .unique();
    let categories: { name: string; points: number; violations: string[] }[];
    if (row?.value && Array.isArray(row.value) && row.value.length > 0) {
        categories = JSON.parse(JSON.stringify(row.value));
    } else {
        categories = JSON.parse(JSON.stringify(VIOLATION_CATEGORIES));
    }

    // Ensure "Nghỉ học có phép" is always 0 points
    let found = false;
    for (const cat of categories) {
        if (cat.violations.includes("Nghỉ học có phép")) {
            if (cat.violations.length === 1) {
                cat.points = 0;
                found = true;
            } else {
                cat.violations = cat.violations.filter(v => v !== "Nghỉ học có phép");
            }
        }
    }
    if (!found) {
        categories.unshift({
            name: "I. Tự giác – Nghỉ học có phép (0đ)",
            points: 0,
            violations: ["Nghỉ học có phép"],
        });
    }

    return categories;
}

/** Build a violation-name → points lookup from the active categories. */
async function buildPointsMap(ctx: QueryCtx): Promise<Map<string, number>> {
    const categories = await getActiveCategories(ctx);
    const map = new Map<string, number>();
    categories.forEach((cat) => cat.violations.forEach((v) => map.set(v, cat.points)));
    // "Nghỉ học có phép" always deducts 0 points
    map.set("Nghỉ học có phép", 0);
    return map;
}

/**
 * Returns the active violation categories.
 * Admins can override the hardcoded list via the "violationCategories" DB setting.
 * All other code (forms, scoring) should call this query instead of importing
 * VIOLATION_CATEGORIES directly so the override is respected.
 */
export const getViolationCategories = query({
    args: {},
    returns: v.array(
        v.object({
            name: v.string(),
            points: v.number(),
            violations: v.array(v.string()),
        })
    ),
    handler: async (ctx) => {
        return await getActiveCategories(ctx);
    },
});

/**
 * Returns a flat list of violation names that are enabled for AI prompt inclusion.
 * Violations listed in the "aiDisabledViolations" setting are excluded.
 * This is what the AI actions should use to build their prompts.
 */
export const getAiViolationList = query({
    args: {},
    returns: v.array(v.string()),
    handler: async (ctx) => {
        // Get active categories
        const catRow = await ctx.db
            .query("settings")
            .withIndex("by_key", (q) => q.eq("key", "violationCategories"))
            .unique();
        const categories: { name: string; points: number; violations: string[] }[] =
            catRow?.value && Array.isArray(catRow.value) && catRow.value.length > 0
                ? catRow.value
                : VIOLATION_CATEGORIES;

        // Get disabled set
        const disabledRow = await ctx.db
            .query("settings")
            .withIndex("by_key", (q) => q.eq("key", "aiDisabledViolations"))
            .unique();
        const disabled: string[] = Array.isArray(disabledRow?.value) ? disabledRow!.value : [];
        const disabledSet = new Set(disabled);

        return categories
            .flatMap((c) => c.violations)
            .filter((v) => !disabledSet.has(v));
    },
});

export const reportViolation = mutation({
    args: {
        targetType: v.union(v.literal("student"), v.literal("class")),
        studentName: v.optional(v.string()),
        violatingClass: v.string(),
        violationDate: v.number(),
        violationType: v.string(),
        details: v.string(),
        evidenceFileIds: v.optional(v.array(v.id("_storage"))), // Keep for backward compatibility
        evidenceR2Keys: v.optional(v.array(v.string())), // New field for R2 keys
    },
    handler: async (ctx, args) => {
        const userId = await getUserId(ctx);
        if (!userId) {
            throw new Error("Bạn phải đăng nhập để báo cáo vi phạm.");
        }

        const myProfile = await ctx.db
            .query("userProfiles")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .unique();

        if (!myProfile || myProfile.role === "pending") {
            throw new Error("Bạn không có quyền báo cáo vi phạm.");
        }

        const rawClass = (args.violatingClass || '').trim();
        const upperNoSpace = rawClass.toUpperCase().replace(/\s+/g, '');
        const classMatch = upperNoSpace.match(/^(10|11|12)[A-Z]\d{1,2}$/);
        if (!classMatch) {
            throw new Error("Tên lớp vi phạm không hợp lệ. Ví dụ: 10A1, 11A2, 12B3.");
        }
        const grade = parseInt(classMatch[1], 10);

        const duplicate = await checkForDuplicate(ctx, { ...args, violatingClass: upperNoSpace });
        if (duplicate) {
            const target = args.targetType === 'student' ? args.studentName : `Lớp ${args.violatingClass}`;
            throw new Error(`Lỗi trùng lặp: ${target} đã có vi phạm '${duplicate.violationType}' trong ngày, không thể thêm '${args.violationType}'.`);
        }

        const violationId = await ctx.db.insert("violations", {
            reporterId: userId,
            status: "reported",
            grade,
            ...args,
            violatingClass: upperNoSpace,
        });

        // Handle legacy Convex storage files
        if (args.evidenceFileIds && args.evidenceFileIds.length > 0) {
            for (const fileId of args.evidenceFileIds) {
                await ctx.db.insert('storedFiles', { storageId: fileId, kind: 'evidence', timestamp: Date.now() });
            }
        }

        // Credit reporting points atomically in the same mutation
        await addReportingPointsHelper(ctx, userId, 10);

        // R2 keys are stored directly in the violation record, no need for separate tracking
    },
});

export type ViolationWithDetails = Doc<"violations"> & {
    reporterName: string;
    evidenceUrls: (string | null)[];
    points: number;
};

async function getMyProfileDoc(ctx: QueryCtx | MutationCtx): Promise<Doc<"userProfiles"> | null> {
    const userId = await getUserId(ctx);
    if (!userId) return null;
    return await ctx.db
        .query("userProfiles")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .unique();
}

async function resolveViolationsDetailsBatch(
    ctx: QueryCtx,
    violations: Doc<"violations">[]
): Promise<ViolationWithDetails[]> {
    if (violations.length === 0) return [];

    const reporterUserIds = [...new Set(violations.map((v) => v.reporterId))];
    const reporterProfiles = await Promise.all(
        reporterUserIds.map((userId) =>
            ctx.db
                .query("userProfiles")
                .withIndex("by_userId", (q) => q.eq("userId", userId))
                .unique()
        )
    );
    const reporterNameMap = new Map<string, string>();
    for (const profile of reporterProfiles) {
        if (profile) reporterNameMap.set(profile.userId, profile.fullName);
    }

    const violationPointsMap = await buildPointsMap(ctx);
    const r2PublicUrl = process.env.R2_PUBLIC_URL || "";

    return Promise.all(
        violations.map(async (v) => {
            const evidenceUrls: (string | null)[] = [];
            if (v.evidenceFileIds && v.evidenceFileIds.length > 0) {
                const convexUrls = await Promise.all(
                    v.evidenceFileIds.map((fileId) => ctx.storage.getUrl(fileId))
                );
                evidenceUrls.push(...convexUrls);
            }
            if (v.evidenceR2Keys && v.evidenceR2Keys.length > 0) {
                for (const key of v.evidenceR2Keys) {
                    evidenceUrls.push(r2PublicUrl ? `${r2PublicUrl}/${key}` : null);
                }
            }

            return {
                ...v,
                reporterName:
                    v.customReporterName ||
                    reporterNameMap.get(v.reporterId) ||
                    "Không rõ",
                evidenceUrls,
                points: violationPointsMap.get(v.violationType) ?? 0,
            };
        })
    );
}

export const getViolationsForGradeManager = query({
    args: {
        viewMode: v.optional(v.union(v.literal("class"), v.literal("grade"))),
    },
    handler: async (ctx, args): Promise<ViolationWithDetails[]> => {
        const myProfile = await getMyProfileDoc(ctx);
        if (myProfile?.role !== 'gradeManager') {
            return [];
        }

        const violations = args.viewMode === "class"
            ? await ctx.db
                .query("violations")
                .withIndex("by_violatingClass", q => q.eq("violatingClass", normClass(myProfile.className)))
                .order("desc")
                .take(50)
            : await ctx.db
                .query("violations")
                .withIndex("by_grade", q => q.eq("grade", myProfile.grade))
                .order("desc")
                .take(50);

        return resolveViolationsDetailsBatch(ctx, violations);
    }
});

export const appealViolation = mutation({
    args: {
        violationId: v.id("violations"),
        reason: v.string(),
    },
    handler: async (ctx, args) => {
        const myProfile = await getMyProfileDoc(ctx);
        const violation = await ctx.db.get(args.violationId);

        if (!violation) {
            throw new Error("Không tìm thấy vi phạm.");
        }
        if (myProfile?.role !== 'gradeManager' || myProfile.grade !== violation.grade) {
            throw new Error("Bạn không có quyền kháng cáo vi phạm này.");
        }
        if (violation.status !== 'reported') {
            throw new Error("Chỉ có thể kháng cáo các vi phạm chưa được xử lý.");
        }

        await ctx.db.patch(args.violationId, {
            status: "appealed",
            appealReason: args.reason,
        });
    }
});

/**
 * Lightweight query: only returns violations with status="appealed".
 * Replaces the old pattern of fetching ALL violations and filtering on the client.
 * Only returns the fields needed by the "Hành động" tab.
 */
export const getAppealedViolations = query({
    args: {},
    handler: async (ctx): Promise<ViolationWithDetails[]> => {
        const myProfile = await getMyProfileDoc(ctx);
        if (myProfile?.role !== 'admin') return [];

        const violations = await ctx.db
            .query("violations")
            .withIndex("by_status", q => q.eq("status", "appealed"))
            .order("desc")
            .collect();

        return resolveViolationsDetailsBatch(ctx, violations);
    }
});

export const getAppealedViolationsCount = query({
    args: {},
    returns: v.number(),
    handler: async (ctx) => {
        const myProfile = await getMyProfileDoc(ctx);
        if (myProfile?.role !== 'admin') return 0;

        const violations = await ctx.db
            .query("violations")
            .withIndex("by_status", q => q.eq("status", "appealed"))
            .collect();

        return violations.length;
    }
});

/**
 * Lightweight query for the Overview tab.
 * Returns minimal fields (no evidence URLs, no customizations) for aggregation display.
 * Much cheaper than running full resolveViolationDetails on every matching record.
 */
export const getAdminOverviewViolations = query({
    args: {
        dateRange: v.object({ start: v.number(), end: v.number() }),
    },
    handler: async (ctx, args) => {
        const myProfile = await getMyProfileDoc(ctx);
        if (myProfile?.role !== 'admin') return [];

        const violations = await ctx.db
            .query("violations")
            .withIndex("by_violationDate", q =>
                q.gte("violationDate", args.dateRange.start).lte("violationDate", args.dateRange.end)
            )
            .order("desc")
            .collect();

        // Deduplicate reporter lookups
        const reporterUserIds = [...new Set(violations.map(v => v.reporterId))];
        const reporterProfiles = await Promise.all(
            reporterUserIds.map(uid =>
                ctx.db.query('userProfiles').withIndex('by_userId', q => q.eq('userId', uid)).unique()
            )
        );
        const reporterNameMap = new Map<string, string>();
        reporterProfiles.forEach(p => {
            if (p) reporterNameMap.set(p.userId, p.fullName);
        });

        // Return only the fields the overview tab actually uses
        return violations.map(v => ({
            _id: v._id,
            violatingClass: v.violatingClass,
            violationDate: v.violationDate,
            violationType: v.violationType,
            targetType: v.targetType,
            studentName: v.studentName,
            reporterName: v.customReporterName || reporterNameMap.get(v.reporterId) || 'Không rõ',
        }));
    }
});

export const getAllViolationsForAdmin = query({
    args: {
        grade: v.optional(v.number()),
        className: v.optional(v.string()),
        dateRange: v.optional(v.object({ start: v.number(), end: v.number() })),
        targetType: v.optional(v.union(v.literal("student"), v.literal("class"))),
    },
    handler: async (ctx, args): Promise<ViolationWithDetails[]> => {
        const myProfile = await getMyProfileDoc(ctx);
        if (myProfile?.role !== 'admin') {
            return [];
        }

        const normalizedClass = args.className ? normClass(args.className) : undefined;
        let query;

        if (normalizedClass && args.dateRange) {
            query = ctx.db
                .query("violations")
                .withIndex("by_violatingClass_and_date", q =>
                    q
                        .eq("violatingClass", normalizedClass)
                        .gte("violationDate", args.dateRange!.start)
                        .lte("violationDate", args.dateRange!.end)
                )
                .order("desc");
        } else if (normalizedClass) {
            query = ctx.db
                .query("violations")
                .withIndex("by_violatingClass", q => q.eq("violatingClass", normalizedClass))
                .order("desc");
        } else if (args.grade !== undefined && args.dateRange) {
            query = ctx.db
                .query("violations")
                .withIndex("by_grade_and_date", q =>
                    q
                        .eq("grade", args.grade!)
                        .gte("violationDate", args.dateRange!.start)
                        .lte("violationDate", args.dateRange!.end)
                )
                .order("desc");
        } else if (args.grade !== undefined) {
            query = ctx.db
                .query("violations")
                .withIndex("by_grade", q => q.eq("grade", args.grade!))
                .order("desc");
        } else if (args.dateRange) {
            query = ctx.db
                .query("violations")
                .withIndex("by_violationDate", q =>
                    q
                        .gte("violationDate", args.dateRange!.start)
                        .lte("violationDate", args.dateRange!.end)
                )
                .order("desc");
        } else {
            query = ctx.db.query("violations").order("desc");
        }

        let filteredViolations = await query.collect();

        if (normalizedClass && args.grade !== undefined) {
            filteredViolations = filteredViolations.filter(v => v.grade === args.grade);
        }
        if (args.targetType) {
            filteredViolations = filteredViolations.filter(v => v.targetType === args.targetType);
        }

        return resolveViolationsDetailsBatch(ctx, filteredViolations);
    }
});

export const resolveViolation = mutation({
    args: {
        violationId: v.id("violations"),
    },
    handler: async (ctx, args) => {
        const myProfile = await getMyProfileDoc(ctx);
        if (myProfile?.role !== 'admin') {
            throw new Error("Bạn không có quyền thực hiện hành động này.");
        }
        await ctx.db.patch(args.violationId, { status: "resolved" });
    }
});

// Internal mutation to delete violation from database
export const deleteViolationFromDb = internalMutation({
    args: {
        violationId: v.id("violations"),
        evidenceFileIds: v.optional(v.array(v.id("_storage"))),
    },
    returns: v.null(),
    handler: async (ctx, args) => {
        // Delete legacy Convex storage files
        if (args.evidenceFileIds && args.evidenceFileIds.length > 0) {
            await Promise.all(args.evidenceFileIds.map(fileId => ctx.storage.delete(fileId)));
        }

        await ctx.db.delete(args.violationId);
        return null;
    }
});

// Public action to delete violation and all its evidence
export const deleteViolation = action({
    args: { violationId: v.id("violations") },
    returns: v.null(),
    handler: async (ctx, args) => {
        const myProfile = await ctx.runQuery(api.users.getMyProfile);
        if (myProfile?.role !== 'admin') {
            throw new Error("Bạn không có quyền thực hiện hành động này.");
        }

        const violation = await ctx.runQuery(internal.violations.getViolationById, {
            violationId: args.violationId
        });

        if (!violation) {
            throw new Error("Không tìm thấy vi phạm.");
        }

        // Remove reporting points (10 points per violation)
        await ctx.runMutation(internal.reportingPoints.removeReportingPointsInternal, {
            userId: violation.reporterId,
            points: 10,
        });

        // Delete R2 evidence files
        if (violation.evidenceR2Keys && violation.evidenceR2Keys.length > 0) {
            await Promise.all(violation.evidenceR2Keys.map((key: string) =>
                ctx.runAction(internal.r2Actions.deleteR2Object, { key })
            ));
        }

        // Delete violation from database (including legacy Convex storage files)
        await ctx.runMutation(internal.violations.deleteViolationFromDb, {
            violationId: args.violationId,
            evidenceFileIds: violation.evidenceFileIds,
        });

        return null;
    }
});

// Internal query to get violation by ID
export const getViolationById = internalQuery({
    args: { violationId: v.id("violations") },
    returns: v.union(
        v.object({
            _id: v.id("violations"),
            _creationTime: v.number(),
            reporterId: v.id("users"),
            targetType: v.union(v.literal("student"), v.literal("class")),
            studentName: v.optional(v.string()),
            violatingClass: v.string(),
            violationDate: v.number(),
            violationType: v.string(),
            details: v.optional(v.string()),
            evidenceFileIds: v.optional(v.array(v.id("_storage"))),
            evidenceR2Keys: v.optional(v.array(v.string())),
            status: v.union(
                v.literal("reported"),
                v.literal("appealed"),
                v.literal("resolved"),
                v.literal("pending")
            ),
            appealReason: v.optional(v.string()),
            grade: v.number(),
            requesterName: v.optional(v.string()),
            customReporterName: v.optional(v.string()),
        }),
        v.null()
    ),
    handler: async (ctx, args) => {
        return await ctx.db.get(args.violationId);
    }
});

export const getPublicEmulationScores = query({
    args: {
        start: v.optional(v.number()),
        end: v.optional(v.number()),
    },
    handler: async (ctx, args) => {
        let startTime, endTime;

        if (args.start != null && args.end != null) {
            startTime = args.start;
            endTime = args.end;
        } else {
            const now = new Date();
            const startOfWeek = new Date(now.setDate(now.getDate() - now.getDay() + 1));
            startOfWeek.setHours(0, 0, 0, 0);
            const endOfWeek = new Date(startOfWeek);
            endOfWeek.setDate(endOfWeek.getDate() + 6);
            endOfWeek.setHours(23, 59, 59, 999);
            startTime = startOfWeek.getTime();
            endTime = endOfWeek.getTime();
        }

        const violations = await ctx.db
            .query("violations")
            .withIndex("by_violationDate", q =>
                q.gte("violationDate", startTime).lte("violationDate", endTime)
            )
            .collect();

        // --- OPTIMIZATION: Deduplicate reporter lookups ---
        const reporterUserIds = [...new Set(violations.map(v => v.reporterId))];
        const reporterProfiles = await Promise.all(
            reporterUserIds.map(userId =>
                ctx.db.query('userProfiles').withIndex('by_userId', q => q.eq('userId', userId)).unique()
            )
        );
        const reporterProfileMap = new Map<string, string>(); // userId -> fullName
        reporterProfiles.forEach(profile => {
            if (profile) { reporterProfileMap.set(profile.userId, profile.fullName); }
        });

        const violationPointsMap = await buildPointsMap(ctx);

        const scoresByClass: Record<string, { totalPoints: number; violations: any[] }> = {};
        for (const v of violations) {
            const points = violationPointsMap.get(v.violationType) ?? 0;
            const reporterName = v.customReporterName || reporterProfileMap.get(v.reporterId) || 'Không rõ';
            // Only include display fields (NOT full DB document) to minimize payload
            const detailedViolation = {
                _id: v._id,
                violatingClass: v.violatingClass,
                violationDate: v.violationDate,
                violationType: v.violationType,
                targetType: v.targetType,
                studentName: v.studentName,
                details: v.details,
                reporterName,
                points,
            };
            if (!scoresByClass[v.violatingClass]) {
                scoresByClass[v.violatingClass] = { totalPoints: 0, violations: [] };
            }
            scoresByClass[v.violatingClass].totalPoints += points;
            scoresByClass[v.violatingClass].violations.push(detailedViolation);
        }

        // Build class list from violations themselves (don't rely on classes table which may be empty).
        // Also merge in any classes from the classes table so rows with 0 violations still appear.
        const allClassesFromTable = await ctx.db.query("classes").collect();
        const classNamesFromTable = allClassesFromTable.map(c => c.name);
        const classNamesFromViolations = Object.keys(scoresByClass);
        const allClassNames = [...new Set([...classNamesFromTable, ...classNamesFromViolations])];
        allClassNames.sort((a, b) => a.localeCompare(b, 'vi', { numeric: true }));

        return allClassNames.map(className => ({
            className,
            totalPoints: scoresByClass[className]?.totalPoints ?? 0,
            violations: scoresByClass[className]?.violations ?? [],
        }));
    }
});

export const getViolationsByClass = query({
    args: {
        className: v.string(),
    },
    handler: async (ctx, args) => {
        const violations = await ctx.db
            .query("violations")
            .withIndex("by_violatingClass", q => q.eq("violatingClass", args.className))
            .order("desc")
            .collect();

        // Sort theo ngày vi phạm (không theo ngày nhập DB) để tránh lệch khi nhập bù
        violations.sort((a, b) => {
            const at = typeof (a as any).violationDate === "number" ? (a as any).violationDate : new Date((a as any).violationDate).getTime();
            const bt = typeof (b as any).violationDate === "number" ? (b as any).violationDate : new Date((b as any).violationDate).getTime();
            if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return at - bt;
            return (a as any)._creationTime - (b as any)._creationTime;
        });

        const reporterUserIds = [...new Set(violations.map(v => v.reporterId))];
        const reporterProfiles = await Promise.all(
            reporterUserIds.map(userId =>
                ctx.db.query('userProfiles').withIndex('by_userId', q => q.eq('userId', userId)).unique()
            )
        );

        const reporterProfileMap = new Map();
        const reporterSuperUserMap = new Map();

        reporterProfiles.forEach(profile => {
            if (profile) {
                reporterProfileMap.set(profile.userId, profile.fullName);
                reporterSuperUserMap.set(profile.userId, profile.isSuperUser || false);
            }
        });

        const violationPointsMap = await buildPointsMap(ctx);
        const r2PublicUrl = process.env.R2_PUBLIC_URL || '';

        const detailedViolations = await Promise.all(violations.map(async v => {
            // Get evidence URLs from both Convex storage (legacy) and R2
            const evidenceUrls: (string | null)[] = [];

            // Legacy Convex storage URLs
            if (v.evidenceFileIds && v.evidenceFileIds.length > 0) {
                const convexUrls = await Promise.all(v.evidenceFileIds.map(fileId => ctx.storage.getUrl(fileId)));
                evidenceUrls.push(...convexUrls);
            }

            // R2 URLs
            if (v.evidenceR2Keys && v.evidenceR2Keys.length > 0) {
                for (const key of v.evidenceR2Keys) {
                    evidenceUrls.push(r2PublicUrl ? `${r2PublicUrl}/${key}` : null);
                }
            }

            return {
                _id: v._id,
                _creationTime: v._creationTime,
                violatingClass: v.violatingClass,
                violationDate: v.violationDate,
                violationType: v.violationType,
                targetType: v.targetType,
                studentName: v.studentName,
                details: v.details,
                status: v.status,
                requesterName: v.requesterName,
                reporterName: v.customReporterName || reporterProfileMap.get(v.reporterId) || 'Không rõ',
                reporterIsSuperUser: reporterSuperUserMap.get(v.reporterId) ?? false,
                evidenceUrls,
                points: violationPointsMap.get(v.violationType) ?? 0,
            };
        }));

        return detailedViolations;
    }
});

export const getPublicViolations = query({
    args: {
        start: v.optional(v.number()),
        end: v.optional(v.number()),
    },
    handler: async (ctx, args) => {
        let startTime, endTime;
        if (args.start != null && args.end != null) {
            startTime = args.start;
            endTime = args.end;
        } else {
            const now = new Date();
            const startOfWeekDate = new Date(now.setDate(now.getDate() - now.getDay() + 1));
            startOfWeekDate.setHours(0, 0, 0, 0);
            const endOfWeekDate = new Date(startOfWeekDate);
            endOfWeekDate.setDate(endOfWeekDate.getDate() + 6);
            endOfWeekDate.setHours(23, 59, 59, 999);
            startTime = startOfWeekDate.getTime();
            endTime = endOfWeekDate.getTime();
        }

        const violations = await ctx.db
            .query("violations")
            .withIndex("by_violationDate", q =>
                q.gte("violationDate", startTime).lte("violationDate", endTime)
            )
            .order("desc")
            .collect();

        // --- OPTIMIZATION: Deduplicate reporter lookups ---
        const reporterUserIds = [...new Set(violations.map(v => v.reporterId))];

        const reporterProfiles = await Promise.all(
            reporterUserIds.map(userId =>
                ctx.db.query('userProfiles').withIndex('by_userId', q => q.eq('userId', userId)).unique()
            )
        );
        const reporterProfileMap = new Map<string, string>(); // userId -> fullName
        const reporterSuperUserMap = new Map<string, boolean>(); // userId -> isSuperUser
        reporterProfiles.forEach(profile => {
            if (profile) {
                reporterProfileMap.set(profile.userId, profile.fullName);
                reporterSuperUserMap.set(profile.userId, profile.isSuperUser || false);
            }
        });

        const violationPointsMap = await buildPointsMap(ctx);

        // Build result — only send necessary fields to reduce payload size
        const result = violations.map(v => {
            const evidenceUrls: string[] = [];
            if (v.evidenceR2Keys && v.evidenceR2Keys.length > 0) {
                const r2PublicUrl = process.env.R2_PUBLIC_URL || '';
                for (const key of v.evidenceR2Keys) {
                    evidenceUrls.push(`${r2PublicUrl}/${key}`);
                }
            }

            return {
                _id: v._id,
                _creationTime: v._creationTime,
                violatingClass: v.violatingClass,
                violationDate: v.violationDate,
                violationType: v.violationType,
                targetType: v.targetType,
                studentName: v.studentName,
                details: v.details,
                status: v.status,
                requesterName: v.requesterName,
                reporterName: v.customReporterName || reporterProfileMap.get(v.reporterId) || 'Không rõ',
                reporterIsSuperUser: reporterSuperUserMap.get(v.reporterId) ?? false,
                evidenceUrls,
                points: violationPointsMap.get(v.violationType) ?? 0,
            };
        });

        return result.sort((a, b) => {
            const classCompare = a.violatingClass.localeCompare(b.violatingClass, 'vi', { numeric: true });
            if (classCompare !== 0) return classCompare;
            return b.violationDate - a.violationDate;
        });
    }
});



export const editViolation = mutation({
    args: {
        violationId: v.id("violations"),
        targetType: v.optional(v.union(v.literal("student"), v.literal("class"))),
        studentName: v.optional(v.union(v.string(), v.null())),
        violatingClass: v.optional(v.string()),
        violationDate: v.optional(v.number()),
        violationType: v.optional(v.string()),
        details: v.optional(v.string()),
    },
    handler: async (ctx, args) => {
        const userId = await getUserId(ctx);
        if (!userId) {
            throw new Error("Bạn phải đăng nhập để chỉnh sửa.");
        }

        const myProfile = await getMyProfileDoc(ctx);
        const violation = await ctx.db.get(args.violationId);
        if (!violation) {
            throw new Error("Không tìm thấy vi phạm.");
        }

        const isAdmin = myProfile?.role === 'admin';
        const isReporter = violation.reporterId === userId;
        if (!isAdmin && !isReporter) {
            throw new Error("Bạn không có quyền chỉnh sửa vi phạm này.");
        }

        const patch: Partial<Doc<'violations'>> = {};
        const changes: Array<{ field: string; oldValue: string; newValue: string }> = [];

        const applyField = <K extends keyof Doc<'violations'>>(field: K, value: Doc<'violations'>[K] | undefined) => {
            if (typeof value === 'undefined') return;
            const oldVal = violation[field] as unknown as string | number | null | undefined;
            const newVal = value as unknown as string | number | null | undefined;
            if (oldVal !== newVal) {
                (patch as any)[field] = value as any;
                changes.push({ field: String(field), oldValue: String(oldVal ?? ''), newValue: String(newVal ?? '') });
            }
        };

        applyField('targetType', args.targetType as any);
        applyField('studentName', (args.studentName === null ? undefined : args.studentName) as any);
        if (typeof args.violatingClass !== 'undefined') {
            const upperNoSpace = (args.violatingClass || '').toUpperCase().replace(/\s+/g, '');
            const classMatch = upperNoSpace.match(/^(10|11|12)[A-Z]\d{1,2}$/);
            if (!classMatch) {
                throw new Error('Tên lớp vi phạm không hợp lệ. Ví dụ: 10A1, 11A2, 12B3.');
            }
            applyField('violatingClass', upperNoSpace as any);
            applyField('grade', parseInt(classMatch[1], 10) as any);
        }
        applyField('violationDate', args.violationDate as any);
        applyField('violationType', args.violationType as any);
        applyField('details', args.details as any);

        if (Object.keys(patch).length === 0) {
            return;
        }

        await ctx.db.patch(args.violationId, patch);

        await ctx.db.insert('violationLogs', {
            violationId: args.violationId,
            editorUserId: userId,
            timestamp: Date.now(),
            changes,
        });
    }
});

export const getViolationLogs = query({
    args: { violationId: v.id('violations') },
    handler: async (ctx, args) => {
        const myProfile = await getMyProfileDoc(ctx);
        if (myProfile?.role !== 'admin') {
            return [];
        }
        const logs = await ctx.db
            .query('violationLogs')
            .withIndex('by_violationId', q => q.eq('violationId', args.violationId))
            .order('desc')
            .collect();
        return logs;
    }
});
export const bulkReportViolations = mutation({
    args: {
        violations: v.array(
            v.object({
                studentName: v.optional(v.string()),
                violatingClass: v.string(),
                violationType: v.string(),
                details: v.optional(v.string()),
                targetType: v.union(v.literal("student"), v.literal("class")),
                evidenceFileIds: v.optional(v.array(v.id("_storage"))), // Keep for backward compatibility
                evidenceR2Keys: v.optional(v.array(v.string())), // New field for R2 keys
            })
        ),
        customDate: v.optional(v.number()),
        customReporterId: v.optional(v.id("users")),
        customReporterName: v.optional(v.string()),
    },
    handler: async (ctx, args) => {
        const userId = await getUserId(ctx);
        if (!userId) {
            throw new Error("Not authenticated.");
        }

        const myProfile = await ctx.db
            .query("userProfiles")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .unique();

        if (!myProfile || myProfile.role === "pending") {
            throw new Error("You do not have permission to report violations.");
        }

        // Check if user is superUser for custom reporter override
        const reporterId = (myProfile.isSuperUser && args.customReporterId)
            ? args.customReporterId
            : userId;

        const customReporterName = (myProfile.isSuperUser && args.customReporterName && !args.customReporterId)
            ? args.customReporterName
            : undefined;

        const duplicates: string[] = [];
        let successCount = 0;
        const violationDate = args.customDate ?? Date.now();

        for (const v of args.violations) {
            const isDuplicate = await checkForDuplicate(ctx, {
                violationDate,
                violationType: v.violationType,
                violatingClass: v.violatingClass,
                studentName: v.studentName,
                targetType: v.targetType,
            });

            if (isDuplicate) {
                duplicates.push(
                    `${v.studentName || v.violatingClass}: ${v.violationType}`
                );
            } else {
                const rawClass = (v.violatingClass || '').trim();
                const upperNoSpace = rawClass.toUpperCase().replace(/\s+/g, '');
                const classMatch = upperNoSpace.match(/^(10|11|12)[A-Z]\d{1,2}$/);
                if (!classMatch) {
                    // Skip invalid class names in bulk upload
                    continue;
                }
                const grade = parseInt(classMatch[1], 10);

                await ctx.db.insert("violations", {
                    reporterId: reporterId,
                    customReporterName,
                    violationDate,
                    violationType: v.violationType,
                    details: v.details,
                    studentName: v.studentName,
                    violatingClass: upperNoSpace,
                    grade,
                    targetType: v.targetType,
                    evidenceFileIds: v.evidenceFileIds, // Legacy Convex storage
                    evidenceR2Keys: v.evidenceR2Keys, // New R2 storage
                    status: "reported",
                });
                successCount++;
            }
        }

        if (successCount > 0) {
            await addReportingPointsHelper(ctx, userId, successCount * 10);
        }

        return {
            successCount,
            duplicateCount: duplicates.length,
            duplicates,
        };
    },
});

export const getOverviewForDate = query({
    args: {
        start: v.number(),
        end: v.number(),
    },
    handler: async (ctx, args) => {
        const inRange = await ctx.db
            .query('violations')
            .withIndex('by_violationDate', q =>
                q.gte('violationDate', args.start).lte('violationDate', args.end)
            )
            .order('desc')
            .collect();

        const withDetails = await resolveViolationsDetailsBatch(ctx, inRange);

        const byClass: Record<string, number> = {};
        const byStudent: Record<string, number> = {};
        const byReporter: Record<string, number> = {};

        for (const v of withDetails) {
            byClass[v.violatingClass] = (byClass[v.violatingClass] || 0) + 1;
            if (v.targetType === 'student' && v.studentName) {
                byStudent[v.studentName] = (byStudent[v.studentName] || 0) + 1;
            }
            const reporter = v.reporterName || String(v.reporterId);
            byReporter[reporter] = (byReporter[reporter] || 0) + 1;
        }

        const toSortedArray = (obj: Record<string, number>) => Object.entries(obj).sort((a, b) => b[1] - a[1]).map(([key, count]) => ({ key, count }));

        const details = withDetails.map(v => ({
            _id: v._id,
            violationDate: v.violationDate,
            violatingClass: v.violatingClass,
            targetType: v.targetType,
            studentName: v.studentName,
            violationType: v.violationType,
            reporterName: v.reporterName,
        }));

        return {
            total: withDetails.length,
            byClass: toSortedArray(byClass),
            byStudent: toSortedArray(byStudent).slice(0, 50),
            byReporter: toSortedArray(byReporter).slice(0, 50),
            details: details.slice(0, 200),
        };
    }
});

export const populateClassesTable = internalMutation({
    handler: async (ctx) => {
        const allStudentDocs = await ctx.db.query("studentRoster").collect();
        const allClassNames = [...new Set(allStudentDocs.map(s => s.className))];

        const existingClasses = await ctx.db.query("classes").collect();
        for (const cls of existingClasses) {
            await ctx.db.delete(cls._id);
        }

        for (const className of allClassNames) {
            const existing = await ctx.db.query("classes").withIndex("by_name", q => q.eq("name", className)).unique();
            if (!existing) {
                await ctx.db.insert("classes", { name: className });
            }
        }
        console.log(`Đã điền xong ${allClassNames.length} lớp vào bảng 'classes'.`);
    },
});