import { v } from "convex/values";
import { mutation, query, internalMutation, MutationCtx } from "./_generated/server";
import { getUserId } from "./lib/auth";
import { Id } from "./_generated/dataModel";

export async function addReportingPointsHelper(
  ctx: MutationCtx,
  userId: Id<"users">,
  points: number
): Promise<void> {
  const existing = await ctx.db
    .query("reportingPoints")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .unique();

  if (existing) {
    await ctx.db.patch(existing._id, {
      points: existing.points + points,
      totalReports: existing.totalReports + 1,
    });
  } else {
    await ctx.db.insert("reportingPoints", {
      userId,
      points,
      totalReports: 1,
    });
  }
}

// Add points for successful violation report (public mutation)
export const addReportingPoints = mutation({
  args: { 
    points: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const userId = await getUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }

    await addReportingPointsHelper(ctx, userId, args.points);
    return null;
  },
});

// Add points for successful violation report (internal)
export const addReportingPointsInternal = internalMutation({
  args: { 
    userId: v.id("users"),
    points: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await addReportingPointsHelper(ctx, args.userId, args.points);
    return null;
  },
});

// Remove points when violation is deleted (internal)
export const removeReportingPointsInternal = internalMutation({
  args: { 
    userId: v.id("users"),
    points: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("reportingPoints")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .unique();

    if (existing) {
      const newPoints = Math.max(0, existing.points - args.points);
      const newTotalReports = Math.max(0, existing.totalReports - 1);
      
      await ctx.db.patch(existing._id, {
        points: newPoints,
        totalReports: newTotalReports,
      });
    }
    return null;
  },
});

// Get leaderboard of reporting points
export const getReportingLeaderboard = query({
  args: {
    limit: v.optional(v.number()),
  },
  returns: v.array(v.object({
    userId: v.id("users"),
    fullName: v.string(),
    className: v.string(),
    points: v.number(),
    totalReports: v.number(),
    rank: v.number(),
  })),
  handler: async (ctx, args) => {
    const limit = args.limit || 50;
    
    const reportingPoints = await ctx.db
      .query("reportingPoints")
      .withIndex("by_points")
      .order("desc")
      .take(limit);

    if (reportingPoints.length === 0) return [];

    // Optimization: Batch fetch all profiles in one go
    const userIds = reportingPoints.map(rp => rp.userId);
    const profiles = await Promise.all(
      userIds.map(userId => 
        ctx.db.query("userProfiles").withIndex("by_userId", q => q.eq("userId", userId)).unique()
      )
    );

    const profileMap = new Map();
    profiles.forEach(p => {
      if (p) profileMap.set(p.userId, p);
    });

    const results = [];
    for (let i = 0; i < reportingPoints.length; i++) {
      const rp = reportingPoints[i];
      const userProfile = profileMap.get(rp.userId);

      if (userProfile) {
        results.push({
          userId: rp.userId,
          fullName: userProfile.fullName,
          className: userProfile.className,
          points: rp.points,
          totalReports: rp.totalReports,
          rank: i + 1,
        });
      }
    }

    return results;
  },
});

// Get current user's reporting points
export const getMyReportingPoints = query({
  args: {},
  returns: v.union(
    v.object({
      points: v.number(),
      totalReports: v.number(),
      rank: v.number(),
    }),
    v.null()
  ),
  handler: async (ctx) => {
    const userId = await getUserId(ctx);
    if (!userId) return null;

    const myPoints = await ctx.db
      .query("reportingPoints")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .unique();

    if (!myPoints) {
      return {
        points: 0,
        totalReports: 0,
        rank: 0,
      };
    }

    // Calculate rank by counting users with higher points
    const higherPointsCount = await ctx.db
      .query("reportingPoints")
      .withIndex("by_points", (q) => q.gt("points", myPoints.points))
      .collect();

    return {
      points: myPoints.points,
      totalReports: myPoints.totalReports,
      rank: higherPointsCount.length + 1,
    };
  },
});
