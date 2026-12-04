import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { member, organization } from "./auth-schema";

// ---------------------------------------------------------------------------
// Personal company for a new user.
//
// A first sign-in creates one company for the user, with the user as its
// admin, so every user always belongs to at least one company and the
// post-login step has something to offer. The company is named after the
// user ("Ali's Company"); the slug is derived from the user id, which is
// unique, so two users with the same name never collide.
//
// Idempotent: if the user already has a company (for example the hook ran
// twice), nothing is created again.
// ---------------------------------------------------------------------------

function slugFor(userId: string): string {
	return `personal-${userId.slice(0, 12)}`;
}

export async function ensurePersonalOrg(
	db: ReturnType<typeof drizzle>,
	user: { id: string; name: string | null; email: string },
): Promise<void> {
	const existing = await db
		.select({ id: member.id })
		.from(member)
		.where(eq(member.userId, user.id))
		.limit(1);
	if (existing.length > 0) return;

	const orgId = crypto.randomUUID();
	const name = user.name ? `${user.name}'s Company` : "My Company";
	await db.insert(organization).values({
		id: orgId,
		name,
		slug: slugFor(user.id),
		createdAt: new Date(),
	});
	await db.insert(member).values({
		id: crypto.randomUUID(),
		organizationId: orgId,
		userId: user.id,
		role: "admin",
		createdAt: new Date(),
	});
}

// Convenience wrapper for callers that hold the D1 binding, not a drizzle
// client.
export async function ensurePersonalOrgForDb(
	authDb: Env["AUTH_DB"],
	user: { id: string; name: string | null; email: string },
): Promise<void> {
	return ensurePersonalOrg(drizzle(authDb), user);
}
