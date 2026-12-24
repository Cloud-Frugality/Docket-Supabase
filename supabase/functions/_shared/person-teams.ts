// Each person's teams, for the people list's Teams column: the team_members rows with their team's name, grouped by
// person and sorted by name. Free of the database, so the tests run this file.

export type PersonTeam = { teamId: string; name: string; role: string };

type MemberRow = { user_id?: unknown; team_id?: unknown; role?: unknown; teams?: unknown };

/** The rows grouped by person; a row without a person, a team or its name is left out. */
export function teamsByPerson(rows: readonly MemberRow[]): Map<string, PersonTeam[]> {
  const byPerson = new Map<string, PersonTeam[]>();
  for (const row of rows) {
    // A joined row comes as an object, or as a list of one when the relation isn't known to be single.
    const team = Array.isArray(row.teams) ? row.teams[0] : row.teams;
    const name = team && typeof team === "object" ? (team as { name?: unknown }).name : undefined;
    if (typeof row.user_id !== "string" || typeof row.team_id !== "string" || typeof name !== "string") continue;
    const role = row.role === "team_admin" ? "team_admin" : "member";
    byPerson.set(row.user_id, [...(byPerson.get(row.user_id) ?? []), { teamId: row.team_id, name, role }]);
  }
  for (const teams of byPerson.values()) teams.sort((a, b) => a.name.localeCompare(b.name));
  return byPerson;
}
