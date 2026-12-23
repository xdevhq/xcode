import { formatHarnessSkillDisplayName } from "@xcode/shared/inlineSkills";
import type { ServerHarnessSkill } from "@xcode/contracts";
import {
  dedupeHarnessSkillsByName,
  isHarnessSkillUserInvocable,
  harnessSkillSearchText,
} from "@xcode/client-runtime/harnessSkills";
import {
  insertRankedSearchResult,
  normalizeSearchQuery,
  scoreQueryMatch,
} from "@xcode/shared/searchRanking";

export function scoreHarnessSkill(skill: ServerHarnessSkill, rawQuery: string): number | null {
  const query = harnessSkillSearchText(rawQuery);
  const normalizedName = harnessSkillSearchText(skill.name);
  const normalizedLabel = harnessSkillSearchText(formatHarnessSkillDisplayName(skill));
  const normalizedShortDescription = harnessSkillSearchText(skill.shortDescription);
  const normalizedDescription = harnessSkillSearchText(skill.description);
  const normalizedScope = harnessSkillSearchText(skill.scope);

  const scores = [
    scoreQueryMatch({
      value: normalizedName,
      query,
      exactBase: 0,
      prefixBase: 2,
      boundaryBase: 4,
      includesBase: 6,
      fuzzyBase: 100,
      boundaryMarkers: ["-", "_", "/"],
    }),
    scoreQueryMatch({
      value: normalizedLabel,
      query,
      exactBase: 1,
      prefixBase: 3,
      boundaryBase: 5,
      includesBase: 7,
      fuzzyBase: 110,
    }),
    scoreQueryMatch({
      value: normalizedShortDescription,
      query,
      exactBase: 20,
      prefixBase: 22,
      boundaryBase: 24,
      includesBase: 26,
    }),
    scoreQueryMatch({
      value: normalizedDescription,
      query,
      exactBase: 30,
      prefixBase: 32,
      boundaryBase: 34,
      includesBase: 36,
    }),
    scoreQueryMatch({
      value: normalizedScope,
      query,
      exactBase: 40,
      prefixBase: 42,
      includesBase: 44,
    }),
  ].filter((score): score is number => score !== null);

  if (scores.length === 0) {
    return null;
  }

  return Math.min(...scores);
}

export function searchHarnessSkills(
  skills: ReadonlyArray<ServerHarnessSkill>,
  query: string,
  limit = Number.POSITIVE_INFINITY,
): ServerHarnessSkill[] {
  const enabledSkills = dedupeHarnessSkillsByName(skills.filter(isHarnessSkillUserInvocable));
  const normalizedQuery = normalizeSearchQuery(query, { trimLeadingPattern: /^\p{Sc}+/u });

  if (!normalizedQuery) {
    return enabledSkills;
  }

  const ranked: Array<{
    item: ServerHarnessSkill;
    score: number;
    tieBreaker: string;
  }> = [];

  for (const skill of enabledSkills) {
    const score = scoreHarnessSkill(skill, normalizedQuery);
    if (score === null) {
      continue;
    }

    insertRankedSearchResult(
      ranked,
      {
        item: skill,
        score,
        tieBreaker: `${formatHarnessSkillDisplayName(skill).toLowerCase()}\u0000${skill.name}`,
      },
      limit,
    );
  }

  return ranked.map((entry) => entry.item);
}
