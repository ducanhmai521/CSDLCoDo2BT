import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

const applicationTables = {
  users: defineTable({
    betterAuthId: v.optional(v.string()),
    username: v.optional(v.string()),
    email: v.optional(v.string()),
    name: v.optional(v.string()),
    tokenIdentifier: v.optional(v.string()), // Keep for backward compatibility with Convex Auth
  }).index("by_betterAuthId", ["betterAuthId"])
    .index("by_username", ["username"])
    .index("by_token", ["tokenIdentifier"]),

  userProfiles: defineTable({
    userId: v.id("users"),
    fullName: v.string(),
    className: v.string(),
    grade: v.number(),
    role: v.union(
      v.literal("admin"),
      v.literal("gradeManager"),
      v.literal("pending")
    ),
    isSuperUser: v.optional(v.boolean()),
    webVer: v.optional(v.number()),
    aiRequestCount: v.optional(v.number()),
    lastAiRequestDate: v.optional(v.string()), // 'YYYY-MM-DD' GMT+7
  }).index("by_userId", ["userId"])
    .index("by_role", ["role"]),

  violations: defineTable({
    reporterId: v.id("users"),
    customReporterName: v.optional(v.string()), // For override reporter name
    targetType: v.union(v.literal("student"), v.literal("class")),
    studentName: v.optional(v.string()),
    violatingClass: v.string(),
    violationDate: v.number(),
    violationType: v.string(),
    details: v.optional(v.string()),
    evidenceFileIds: v.optional(v.array(v.id("_storage"))), // Keep for backward compatibility
    evidenceR2Keys: v.optional(v.array(v.string())), // New field for R2 keys
    status: v.union(
      v.literal("reported"),
      v.literal("appealed"),
      v.literal("resolved"),
      v.literal("pending")
    ),
    appealReason: v.optional(v.string()),
    grade: v.number(),
    requesterName: v.optional(v.string()), // Name of person who submitted the absence request
  })
    .index("by_grade", ["grade"])
    .index("by_reporterId", ["reporterId"])
    .index("by_violatingClass", ["violatingClass"])
    .index("by_violationDate", ["violationDate"])
    .index("by_grade_and_date", ["grade", "violationDate"])
    .index("by_violatingClass_and_date", ["violatingClass", "violationDate"])
    .index("by_status", ["status"]),

  violationLogs: defineTable({
    violationId: v.id("violations"),
    editorUserId: v.id("users"),
    timestamp: v.number(),
    changes: v.array(
      v.object({
        field: v.string(),
        oldValue: v.string(),
        newValue: v.string(),
      })
    ),
  }).index("by_violationId", ["violationId"]),

  storedFiles: defineTable({
    storageId: v.id("_storage"),
    kind: v.union(v.literal("evidence"), v.literal("excel")),
    timestamp: v.number(),
  }).index("by_kind", ["kind"]),

  studentRoster: defineTable({
    className: v.string(),
    fullName: v.string(),
  }).index("by_class", ["className"])
    .index("by_name", ["fullName"])
    .searchIndex("search_fullName", {
      searchField: "fullName",
      filterFields: ["className"],
    }),

  settings: defineTable({
    key: v.string(),
    value: v.any(),
  }).index("by_key", ["key"]),

  classes: defineTable({
    name: v.string(),
  }).index("by_name", ["name"]),

  reportingPoints: defineTable({
    userId: v.id("users"),
    points: v.number(),
    totalReports: v.number(),
  }).index("by_userId", ["userId"])
    .index("by_points", ["points"]),

  shopItems: defineTable({
    name: v.string(),
    description: v.string(),
    price: v.number(),
    category: v.string(),
    isActive: v.boolean(),
    metadata: v.optional(v.any()), // For storing item-specific data
  }),

  userPurchases: defineTable({
    userId: v.id("users"),
    itemId: v.id("shopItems"),
    purchaseDate: v.number(),
    isActive: v.boolean(),
    customization: v.optional(v.any()), // For storing user customizations
  }).index("by_userId", ["userId"])
    .index("by_itemId", ["itemId"]),

  archiveJobs: defineTable({
    schoolYear: v.string(),
    status: v.union(
      v.literal("pending"),
      v.literal("processing"),
      v.literal("completed"),
      v.literal("failed")
    ),
    createdAt: v.number(),
    downloadUrl: v.optional(v.string()),
    errorMessage: v.optional(v.string()),
    totalViolations: v.optional(v.number()),
    totalEvidenceFiles: v.optional(v.number()),
  }).index("by_status", ["status"]),

};

export default defineSchema({
  ...applicationTables,
});
