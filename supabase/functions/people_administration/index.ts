import { internalError, jsonResponse, readPayload } from "../_shared/http.ts";
import { withAuthorizedCaller } from "../_shared/serve.ts";
import { RATE_LIMIT_RESPONSE, takeRateLimitToken } from "../_shared/rate-limit.ts";
import type { ServiceClient } from "../_shared/service-client.ts";
import { buildDisplayNameMap } from "../_shared/display-names.ts";
import { appToday } from "../_shared/app-date.ts";
import { expiryForSave, isEmail, isIsoDateString, isMissingReference, isPersonName, isUuid, likeExact, MAX_NAME, overMaxLength } from "../_shared/validation.ts";
import { callerLevel, forgetCallerContexts, LEVEL_OWN, requirePermission, type AccessAction } from "../_shared/permissions.ts";
import { selectAllRows, selectForIds } from "../_shared/paging.ts";
import { accountDetails, changesOthersDelegate, inviteRefusal, normalizePersonDetails, normalizeSigning, touchesSigning } from "../_shared/person-rules.ts";
import { effectiveCountry, loadOrgLocale } from "../_shared/organisation-locale.ts";
import { adminEntry, logAdminEvent, type AdminEventInput } from "../_shared/admin-events.ts";
import { audited, auditedChange } from "../_shared/audit-guard.ts";
import { teamsByPerson } from "../_shared/person-teams.ts";
import { tellDirectory } from "../_shared/directory.ts";

// People
// A person and their login are one profiles row keyed by the auth user id,
// created by the on_auth_user_created trigger on invite. Sign-up is invite
// only, so every person has a login. Users write covers the roster; anything
// touching access (inviting, roles, expiry, disabling, MFA, deleting) also
// needs Users & Access Roles write, so a Users write never widens access.
const PEOPLE_ENTITY = "Users";
const ACCOUNT_ENTITY = "Users & Access Roles";

/** At least one role is mandatory: an account with no role can reach nothing. */
function cleanRoleIds(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  if (raw.some((id) => !isUuid(id))) return null;
  const ids = [...new Set(raw as string[])];
  return ids.length > 0 ? ids : null;
}

/**
 * Whether taking this login out of service would leave nobody with Users &
 * Access Roles write. Then nobody could put anyone back without a migration.
 * True means refuse.
 */
async function wouldStrandTheSystem(serviceClient: ServiceClient, userId: string): Promise<boolean> {
  const { data, error } = await serviceClient.rpc("other_active_administrators", { p_exclude_user: userId });
  // Fail closed: this is the one check whose failure can't be undone from the app.
  if (error) {
    console.error("other_active_administrators failed:", error.message ?? error);
    return true;
  }
  return (typeof data === "number" ? data : 0) < 1;
}

/** Whether a role set about to be written still grants administration. */
async function rolesKeepAdministrator(serviceClient: ServiceClient, roleIds: string[]): Promise<boolean> {
  const { data, error } = await serviceClient
    .from("access_role_permissions")
    .select("role_id, access_roles!inner(enabled)")
    .in("role_id", roleIds)
    .eq("entity", ACCOUNT_ENTITY)
    .gt("write_level", 0)
    .eq("access_roles.enabled", true)
    .limit(1);
  if (error) {
    console.error("rolesKeepAdministrator failed:", error.message ?? error);
    return false;
  }
  return (data ?? []).length > 0;
}

const LAST_ADMIN_ERROR =
  "This is the last administrator. Give somebody else Access Roles write first, or there will be nobody left who can restore access.";

const LAST_ADMIN_EXPIRY_ERROR =
  "This is the last administrator without an end date, so their access can't be given one. Give somebody else Access Roles write first, or there will be nobody left who can restore access.";

const KEPT_RECORDS_ERROR = "This person has created records that must be kept. Disable them instead.";

const NO_PERSON = "Person not found.";
const NO_SUCH_ROLE = "One of those access roles no longer exists.";

function namesFrom(payload: Record<string, unknown>): { firstName: string; lastName: string } | string {
  const firstName = typeof payload.firstName === "string" ? payload.firstName.trim() : "";
  const lastName = typeof payload.lastName === "string" ? payload.lastName.trim() : "";
  if (!firstName || !lastName) return "First and last name are required.";
  if (!isPersonName(firstName) || !isPersonName(lastName)) {
    return "Names can only contain letters, spaces, hyphens, apostrophes, and periods.";
  }
  if (overMaxLength(firstName, MAX_NAME) || overMaxLength(lastName, MAX_NAME)) return "Names are too long.";
  return { firstName, lastName };
}

/** An optional yyyy-MM-dd expiry: undefined means untouched, null means none. */
function expiryFrom(value: unknown): string | null | undefined | false {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  return isIsoDateString(value) ? value : false;
}

Deno.serve((request) =>
  withAuthorizedCaller(request, async ({ request, serviceClient, callerId }) => {
    // A change is checked against the caller's roles as they are now, not as this instance last read them,
    // so someone just demoted can't use the old rights to give themselves them back.
    if (request.method !== "GET") forgetCallerContexts();
    // One rate-limit token per mutating request.
    if (request.method !== "GET") {
      const allowed = await takeRateLimitToken(serviceClient, `people:${callerId}`, 40, 1);
      if (!allowed) return jsonResponse({ error: RATE_LIMIT_RESPONSE.error }, request, RATE_LIMIT_RESPONSE.status);
    }

    if (request.method === "GET") {
      const perm = await requirePermission(serviceClient, callerId, PEOPLE_ENTITY, "read");
      if (!perm.ok) return jsonResponse({ error: perm.error }, request, perm.status);

      // Own on Users is the self view: "my own person" can only mean me.
      // Paged, because an unranged read stops at 1,000.
      const { data: people, error } = await selectAllRows(() => {
        let query = serviceClient
          .from("profiles")
          .select("id, first_name, last_name, email, status, expires_at, created_at, created_by, phone, country_code, can_sign, signing_limit, delegate_id");
        if (perm.level === LEVEL_OWN) query = query.eq("id", callerId);
        return query.order("last_name").order("first_name").order("id");
      });
      if (error) return internalError(request, error);

      const ids = (people ?? []).map((p) => String(p.id));
      // Creators and delegates are both people; one name map covers them.
      const creatorIds = (people ?? [])
        .flatMap((p) => [p.created_by, p.delegate_id])
        .filter((id): id is string => typeof id === "string");
      // Roles, expiry and last sign-in go only to a reader of Users & Access Roles.
      const accountLevel = await callerLevel(serviceClient, callerId, ACCOUNT_ENTITY, "read");
      const [roleResult, displayNameById, teamResult] = await Promise.all([
        ids.length > 0 && accountLevel > 0
          ? selectForIds(ids, (chunk) => serviceClient.from("user_access_roles").select("user_id, role_id").in("user_id", chunk))
          : Promise.resolve({ data: [], error: null }),
        buildDisplayNameMap(serviceClient, creatorIds),
        // Each person's teams, as team_administration's `person` read gives one person's: everyone listed here is
        // someone that read would show the caller (all of Users, or only themselves).
        ids.length > 0
          ? selectForIds(ids, (chunk) => serviceClient.from("team_members").select("user_id, team_id, role, teams!inner(name)").in("user_id", chunk).order("id"))
          : Promise.resolve({ data: [], error: null }),
      ]);
      if (roleResult.error) return internalError(request, roleResult.error);
      if (teamResult.error) return internalError(request, teamResult.error, "teams");
      const teamsById = teamsByPerson(teamResult.data ?? []);

      // Last sign-in lives on the login, not the profile; asked for these people only.
      const lastSignInById = new Map<string, string>();
      // Never signed in and never confirmed: the invitation can be sent again.
      const invitePending = new Set<string>();
      const signIns = await selectForIds(ids, (chunk) => serviceClient.rpc("sign_ins_of", { p_users: chunk }).order("user_id"));
      if (signIns.error) return internalError(request, signIns.error, "last sign-in");
      for (const u of signIns.data) {
        if (typeof u.last_sign_in_at === "string") lastSignInById.set(String(u.user_id), u.last_sign_in_at);
        else if (u.confirmed !== true) invitePending.add(String(u.user_id));
      }

      const roleIdsByUser = new Map<string, string[]>();
      for (const row of roleResult.data ?? []) {
        if (typeof row.user_id !== "string" || typeof row.role_id !== "string") continue;
        roleIdsByUser.set(row.user_id, [...(roleIdsByUser.get(row.user_id) ?? []), row.role_id]);
      }

      return jsonResponse({
        people: (people ?? []).map((p) => ({
          id: String(p.id),
          firstName: typeof p.first_name === "string" ? p.first_name : "",
          lastName: typeof p.last_name === "string" ? p.last_name : "",
          email: typeof p.email === "string" ? p.email : "",
          status: p.status === "disabled" ? "disabled" : "active",
          ...accountDetails(accountLevel, {
            roleIds: roleIdsByUser.get(String(p.id)) ?? [],
            expiresAt: typeof p.expires_at === "string" ? p.expires_at : null,
            lastSignInAtUtc: lastSignInById.get(String(p.id)) ?? null,
          }),
          createdAtUtc: typeof p.created_at === "string" ? p.created_at : "",
          createdByDisplayName: typeof p.created_by === "string"
            ? (displayNameById.get(p.created_by) ?? "Unknown")
            : "Unknown",
          invitePending: invitePending.has(String(p.id)),
          // Their teams, by name; none for someone in no team yet.
          teams: teamsById.get(String(p.id)) ?? [],
          // What documents and approvals need.
          phone: typeof p.phone === "string" ? p.phone : "",
          countryCode: typeof p.country_code === "string" ? p.country_code : "",
          canSign: p.can_sign === true,
          signingLimit: p.signing_limit === null || p.signing_limit === undefined ? null : Number(p.signing_limit),
          delegateId: typeof p.delegate_id === "string" ? p.delegate_id : null,
          delegateName: typeof p.delegate_id === "string" ? (displayNameById.get(p.delegate_id) ?? "Unknown") : "",
        })),
      }, request);
    }

    const payload = await readPayload(request);
    const action = typeof payload.action === "string" ? payload.action.trim().toLowerCase() : "";

    // One table binds each mutation to its permission. `account` marks the
    // actions that also need Users & Access Roles write.
    const mutations: Record<string, { permission: AccessAction; account: boolean; run: () => Promise<Response> }> = {
      create: { permission: "write", account: true, run: () => handleCreate() },
      update: { permission: "write", account: false, run: () => handleUpdate() },
      set_disabled: { permission: "write", account: true, run: () => handleSetDisabled() },
      reset_mfa: { permission: "write", account: true, run: () => handleResetMfa() },
      resend_invite: { permission: "write", account: true, run: () => handleResendInvite() },
      delete: { permission: "delete", account: true, run: () => handleDelete() },
    };
    const mutation = Object.hasOwn(mutations, action) ? mutations[action] : undefined;
    if (!mutation) return jsonResponse({ error: `Unknown action: ${action}` }, request, 400);

    const perm = await requirePermission(serviceClient, callerId, PEOPLE_ENTITY, mutation.permission);
    if (!perm.ok) return jsonResponse({ error: perm.error }, request, perm.status);
    const selfOnly = perm.level === LEVEL_OWN;
    if (mutation.account) {
      const accountPerm = await requirePermission(serviceClient, callerId, ACCOUNT_ENTITY, "write");
      if (!accountPerm.ok) {
        return jsonResponse({ error: "Managing platform access needs Access Roles write." }, request, 403);
      }
    }

    // Lower case, as the caller's own id is, so "is this me?" can't be dodged with capitals.
    const personId = typeof payload.personId === "string" ? payload.personId.trim().toLowerCase() : "";
    if (action !== "create") {
      if (!isUuid(personId)) return jsonResponse({ error: "Invalid personId." }, request, 400);
      // Own: you may change yourself and nobody else.
      if (selfOnly && personId !== callerId) {
        return jsonResponse({ error: "You can only change your own profile." }, request, 403);
      }
    }

    /** The 404 for a person who isn't there, or null: the login API answers an unknown id with an error of its own. */
    async function noSuchPerson(): Promise<Response | null> {
      const { data, error } = await serviceClient.from("profiles").select("id").eq("id", personId).maybeSingle();
      if (error) return internalError(request, error, "read person");
      return data ? null : jsonResponse({ error: NO_PERSON }, request, 404);
    }

    /**
     * The working details and signing authority a payload carries, checked:
     * signing needs Users & Access Roles write, as does naming somebody
     * else's delegate, and a delegate must be another active person. Returns the columns to write, or the
     * refusal.
     */
    async function detailsUpdate(forPersonId: string | null): Promise<Record<string, unknown> | Response> {
      const details = normalizePersonDetails(payload, forPersonId);
      if ("error" in details) return jsonResponse({ error: details.error }, request, 400);
      // Locked to one country, the organisation's is the only one saved.
      if ("country_code" in details.value) {
        details.value.country_code = effectiveCountry(details.value.country_code ?? "", await loadOrgLocale(serviceClient));
      }
      const signing = normalizeSigning(payload);
      if ("error" in signing) return jsonResponse({ error: signing.error }, request, 400);
      if (touchesSigning(payload)) {
        const accountPerm = await requirePermission(serviceClient, callerId, ACCOUNT_ENTITY, "write");
        if (!accountPerm.ok) {
          return jsonResponse({ error: "Changing signing authority needs Access Roles write." }, request, 403);
        }
      }
      const { data: current, error: currentError } = forPersonId
        ? await serviceClient.from("profiles").select("delegate_id").eq("id", forPersonId).maybeSingle()
        : { data: null, error: null };
      if (currentError) return internalError(request, currentError, "read person");
      const delegate = details.value.delegate_id;
      if ("delegate_id" in details.value && changesOthersDelegate({
        callerId,
        personId: forPersonId,
        current: typeof current?.delegate_id === "string" ? current.delegate_id : null,
        next: delegate ?? null,
      })) {
        const accountPerm = await requirePermission(serviceClient, callerId, ACCOUNT_ENTITY, "write");
        if (!accountPerm.ok) {
          return jsonResponse({ error: "Changing someone else's approval delegate needs Access Roles write." }, request, 403);
        }
      }
      if (delegate) {
        const { data } = await serviceClient.from("profiles").select("id").eq("id", delegate).eq("status", "active").maybeSingle();
        if (!data) return jsonResponse({ error: "The delegate must be an active person." }, request, 400);
      }
      return { ...details.value, ...signing.value };
    }

    // Invite: GoTrue mails the link, the trigger creates the profile from the
    // metadata, then the login gets its roles. Nothing is left behind on failure.
    async function handleCreate(): Promise<Response> {
      const names = namesFrom(payload);
      if (typeof names === "string") return jsonResponse({ error: names }, request, 400);
      const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
      if (!isEmail(email) || overMaxLength(email, MAX_NAME)) {
        return jsonResponse({ error: "A valid email address is required." }, request, 400);
      }
      const roleIds = cleanRoleIds(payload.roleIds);
      if (!roleIds) return jsonResponse({ error: "Select at least one access role." }, request, 400);
      const expiresAt = expiryFrom(payload.expiresAt);
      if (expiresAt === false) return jsonResponse({ error: "expiresAt must be a yyyy-MM-dd date." }, request, 400);

      const extra = await detailsUpdate(null);
      if (extra instanceof Response) return extra;

      const { data: taken } = await serviceClient.from("profiles").select("id").ilike("email", likeExact(email)).maybeSingle();
      if (taken) return jsonResponse({ error: "A person with that email already exists." }, request, 409);

      // Their id is only known once the invitation has gone, so the line in the audit log has the name alone.
      const event: AdminEventInput = {
        actor: callerId,
        action: "person_invited",
        targetKind: "person",
        targetId: null,
        detail: { name: `${names.firstName} ${names.lastName}`, roleIds },
      };
      const failed = await auditedChange(serviceClient, request, event, async () => {
        const { data: invited, error: inviteError } = await serviceClient.auth.admin.inviteUserByEmail(email, {
          data: { first_name: names.firstName, last_name: names.lastName, created_by: callerId },
        });
        if (inviteError) {
          if (/already.*(registered|exists)/i.test(String(inviteError.message))) {
            return jsonResponse({ error: "A login with that email already exists." }, request, 409);
          }
          const refused = inviteRefusal(inviteError);
          if (refused) return jsonResponse({ error: refused.error }, request, refused.status);
          return internalError(request, inviteError);
        }
        const userId = typeof invited?.user?.id === "string" ? invited.user.id : "";
        if (!userId) return internalError(request, new Error("Invite returned no user id."));

        // Roles and details in one transaction, so a login is never left with no roles.
        const { data: saved, error: saveError } = await serviceClient.rpc("save_person", {
          p_user: userId,
          p_profile: { ...extra, ...(expiresAt === undefined ? {} : { expires_at: expiresAt }) },
          p_role_ids: roleIds,
          p_actor: callerId,
        });
        // Not saved also when the new login has no profile to save to: it is taken back either way.
        if (saveError || saved !== true) {
          await serviceClient.auth.admin.deleteUser(userId);
          if (isMissingReference(saveError)) return jsonResponse({ error: NO_SUCH_ROLE }, request, 400);
          return internalError(request, saveError ?? new Error("The invited login has no profile."));
        }
        event.targetId = userId;
        return null;
      });
      if (failed) return failed;
      // So the app finds this server when they type their email to accept.
      await tellDirectory({ add: [email] });
      return jsonResponse({ message: "Invite sent.", id: event.targetId }, request);
    }

    // Names and working details on any Users write; roles, expiry and
    // signing authority only with the account grant.
    async function handleUpdate(): Promise<Response> {
      const names = namesFrom(payload);
      if (typeof names === "string") return jsonResponse({ error: names }, request, 400);
      const extra = await detailsUpdate(personId);
      if (extra instanceof Response) return extra;
      const update: Record<string, unknown> = {
        first_name: names.firstName,
        last_name: names.lastName,
        ...extra,
      };

      const wantsRoles = payload.roleIds !== undefined;
      const expiresAt = expiryFrom(payload.expiresAt);
      if (expiresAt === false) return jsonResponse({ error: "expiresAt must be a yyyy-MM-dd date." }, request, 400);
      if (wantsRoles || expiresAt !== undefined) {
        const accountPerm = await requirePermission(serviceClient, callerId, ACCOUNT_ENTITY, "write");
        if (!accountPerm.ok) {
          return jsonResponse({ error: "Changing access roles or expiry needs Access Roles write." }, request, 403);
        }
      }

      const { data: current, error: currentError } = await serviceClient
        .from("profiles")
        .select("status")
        .eq("id", personId)
        .maybeSingle();
      if (currentError) return internalError(request, currentError);
      if (!current) return jsonResponse({ error: NO_PERSON }, request, 404);

      if (expiresAt !== undefined) {
        // A lapsed date sent back unchanged is dropped, or re-enabling would be
        // undone by the next hourly run.
        update.expires_at = expiryForSave(current.status === "disabled", expiresAt, appToday(new Date(), (await loadOrgLocale(serviceClient)).timeZone));
        // An administrator with an end date isn't counted as one who remains, so the last one can't be given one:
        // when it passed, nobody would be left who can restore access.
        if (typeof update.expires_at === "string" && (await wouldStrandTheSystem(serviceClient, personId))) {
          let roleIds = wantsRoles ? (cleanRoleIds(payload.roleIds) ?? []) : null;
          if (!roleIds) {
            const { data: held, error: heldError } = await serviceClient.from("user_access_roles").select("role_id").eq("user_id", personId);
            if (heldError) return internalError(request, heldError);
            roleIds = ((held ?? []) as Array<{ role_id: string }>).map((r) => r.role_id);
          }
          if (roleIds.length > 0 && (await rolesKeepAdministrator(serviceClient, roleIds))) {
            return jsonResponse({ error: LAST_ADMIN_EXPIRY_ERROR }, request, 400);
          }
        }
      }

      let roles: { from: string[]; to: string[] } | null = null;
      if (wantsRoles) {
        const roleIds = cleanRoleIds(payload.roleIds);
        if (!roleIds) return jsonResponse({ error: "Select at least one access role." }, request, 400);
        // Demoting the last administrator is refused; re-saving their roles is not.
        if (!(await rolesKeepAdministrator(serviceClient, roleIds)) && (await wouldStrandTheSystem(serviceClient, personId))) {
          return jsonResponse({ error: LAST_ADMIN_ERROR }, request, 400);
        }
        // The roles held until now, for the history.
        const { data: held } = await serviceClient.from("user_access_roles").select("role_id").eq("user_id", personId);
        roles = { from: ((held ?? []) as Array<{ role_id: string }>).map((r) => r.role_id).sort(), to: [...roleIds].sort() };
      }

      // Roles and details in one transaction: both are saved, or neither.
      const save = async (): Promise<Response | null> => {
        const { data: saved, error } = await serviceClient.rpc("save_person", {
          p_user: personId,
          p_profile: update,
          p_role_ids: roles ? roles.to : null,
          p_actor: callerId,
        });
        if (error) {
          if (isMissingReference(error)) return jsonResponse({ error: NO_SUCH_ROLE }, request, 400);
          return internalError(request, error);
        }
        return saved === true ? null : jsonResponse({ error: NO_PERSON }, request, 404);
      };
      // The form sends the roles on every save; only a change is history, and it is in the audit log before it is made.
      const event: AdminEventInput | null = roles && roles.from.join() !== roles.to.join()
        ? { actor: callerId, action: "person_roles_changed", targetKind: "person", targetId: personId, detail: roles, audited: true }
        : null;
      const failed = event ? await audited(serviceClient, request, adminEntry(event), save) : await save();
      if (failed) return failed;
      if (event) await logAdminEvent(serviceClient, event);
      return jsonResponse({ message: "Person updated." }, request);
    }

    // Disabling bans the login (GoTrue's ~100-year ban) and zeroes every
    // permission; enabling lifts the ban and clears a lapsed expiry.
    async function handleSetDisabled(): Promise<Response> {
      // Anything but true once meant "enable", so a slip in the request switched someone back on.
      if (typeof payload.isDisabled !== "boolean") return jsonResponse({ error: "isDisabled must be true or false." }, request, 400);
      const isDisabled = payload.isDisabled;
      if (isDisabled && personId === callerId) {
        return jsonResponse({ error: "You can't disable your own account." }, request, 400);
      }
      if (isDisabled && (await wouldStrandTheSystem(serviceClient, personId))) {
        return jsonResponse({ error: LAST_ADMIN_ERROR }, request, 400);
      }
      const missing = await noSuchPerson();
      if (missing) return missing;
      const failed = await auditedChange(serviceClient, request, {
        actor: callerId,
        action: isDisabled ? "person_disabled" : "person_enabled",
        targetKind: "person",
        targetId: personId,
      }, async () => {
        const { error: banError } = await serviceClient.auth.admin.updateUserById(personId, {
          ban_duration: isDisabled ? "876600h" : "none",
        });
        if (banError) return internalError(request, banError);
        const { error } = await serviceClient
          .from("profiles")
          .update(isDisabled
            ? { status: "disabled", updated_by: callerId }
            : { status: "active", expires_at: null, updated_by: callerId })
          .eq("id", personId);
        if (error) return internalError(request, error);
        if (!isDisabled) return null;
        // Their sessions and assistants are ended, not left asleep: enabled again, a stolen one would wake up too.
        const { error: endError } = await serviceClient.rpc("end_person_access", { p_user: personId });
        return endError ? internalError(request, endError, "end sessions") : null;
      });
      if (failed) return failed;
      return jsonResponse({ message: isDisabled ? "Person disabled." : "Person enabled." }, request);
    }

    // Someone who never took up their invitation gets it again. GoTrue sends a
    // fresh invite to a login that hasn't confirmed its email yet; one that has
    // is past this point and refused.
    async function handleResendInvite(): Promise<Response> {
      const missing = await noSuchPerson();
      if (missing) return missing;
      const { data: userData, error: getErr } = await serviceClient.auth.admin.getUserById(personId);
      if (getErr) return internalError(request, getErr);
      const user = userData?.user as { email?: string; email_confirmed_at?: string | null; last_sign_in_at?: string | null } | undefined;
      if (!user?.email) return jsonResponse({ error: NO_PERSON }, request, 404);
      if (user.last_sign_in_at || user.email_confirmed_at) {
        return jsonResponse({ error: "This person has already accepted their invitation." }, request, 400);
      }
      const { data: profile } = await serviceClient.from("profiles").select("status").eq("id", personId).maybeSingle();
      if (profile?.status !== "active") return jsonResponse({ error: "Enable this person before inviting them again." }, request, 400);
      const { error: inviteError } = await serviceClient.auth.admin.inviteUserByEmail(user.email);
      if (inviteError) {
        const refused = inviteRefusal(inviteError);
        if (refused) return jsonResponse({ error: refused.error }, request, refused.status);
        return internalError(request, inviteError);
      }
      await logAdminEvent(serviceClient, { actor: callerId, action: "invite_resent", targetKind: "person", targetId: personId });
      await tellDirectory({ add: [user.email] });
      return jsonResponse({ message: "Invitation sent again." }, request);
    }

    // A lost authenticator: remove every factor and end every session, so the
    // person signs in again and the MFA gate walks them through enrolment.
    async function handleResetMfa(): Promise<Response> {
      const missing = await noSuchPerson();
      if (missing) return missing;
      const { data: userData, error: getErr } = await serviceClient.auth.admin.getUserById(personId);
      if (getErr) return internalError(request, getErr);
      const factors = (userData?.user?.factors ?? []) as Array<{ id: string }>;
      const failed = await auditedChange(serviceClient, request, { actor: callerId, action: "person_mfa_reset", targetKind: "person", targetId: personId }, async () => {
        for (const factor of factors) {
          const { error: factorErr } = await serviceClient.auth.admin.mfa.deleteFactor({ id: factor.id, userId: personId });
          if (factorErr) return internalError(request, factorErr);
        }
        // The admin API only lists verified factors; a leftover unverified one would
        // block re-enrolment with a friendly-name clash.
        const { error: purgeErr } = await serviceClient.rpc("purge_unverified_mfa_factors", { target_user: personId });
        if (purgeErr) return internalError(request, purgeErr);
        // A session opened with the old authenticator would go on working, so they are all ended.
        const { error: sessionErr } = await serviceClient.rpc("end_sessions", { p_user: personId });
        return sessionErr ? internalError(request, sessionErr, "end sessions") : null;
      });
      if (failed) return failed;
      return jsonResponse({ message: "MFA reset. They are signed out everywhere and will register an authenticator when they next sign in." }, request);
    }

    // Deleting the login cascades the profile. created_by columns reference
    // auth.users ON DELETE RESTRICT, so someone who authored records can't be
    // deleted, and nor can someone in a file's history; disable them instead.
    async function handleDelete(): Promise<Response> {
      if (personId === callerId) {
        return jsonResponse({ error: "You can't delete your own account." }, request, 400);
      }
      const missing = await noSuchPerson();
      if (missing) return missing;
      if (await wouldStrandTheSystem(serviceClient, personId)) {
        return jsonResponse({ error: LAST_ADMIN_ERROR }, request, 400);
      }
      // Their files' history, uploads and decisions would lose who did them, so they are kept.
      const { data: worked, error: workedError } = await serviceClient.rpc("person_has_file_work", { p_user: personId });
      if (workedError) return internalError(request, workedError, "check file history");
      if (worked === true) return jsonResponse({ error: KEPT_RECORDS_ERROR }, request, 409);
      // Read before it goes: the history keeps the name, since the profile won't, and the directory forgets the email.
      const { data: leaving } = await serviceClient.from("profiles").select("full_name").eq("id", personId).maybeSingle();
      const { data: leavingUser } = await serviceClient.auth.admin.getUserById(personId);
      const failed = await auditedChange(serviceClient, request, {
        actor: callerId,
        action: "person_deleted",
        targetKind: "person",
        targetId: personId,
        detail: { name: leaving?.full_name ?? null },
      }, async () => {
        const { error } = await serviceClient.auth.admin.deleteUser(personId);
        if (!error) return null;
        return /foreign key|violates|database error|unexpected failure/i.test(String(error.message))
          ? jsonResponse({ error: KEPT_RECORDS_ERROR }, request, 409)
          : internalError(request, error);
      });
      if (failed) return failed;
      const leavingEmail = leavingUser?.user?.email;
      if (leavingEmail) await tellDirectory({ remove: [leavingEmail] });
      return jsonResponse({ message: "Person deleted." }, request);
    }

    return mutation.run();
  }));
