import { describe, expect, it } from "vite-plus/test";

import type { ServerHarnessSkill } from "@xcode/contracts";

import { searchHarnessSkills } from "./harnessSkillSearch";

function makeSkill(input: Partial<ServerHarnessSkill> & Pick<ServerHarnessSkill, "name">) {
  return {
    path: `/tmp/${input.name}/SKILL.md`,
    enabled: true,
    ...input,
  } satisfies ServerHarnessSkill;
}

describe("searchHarnessSkills", () => {
  // regression: #12098 unicode currency symbols must work as skill aliases
  it.each(["$"])("searches skills with a %s prefix", (prefix) => {
    const skill = makeSkill({ name: "review" });
    expect(searchHarnessSkills([skill], `${prefix}review`)).toEqual([skill]);
  });

  it("uses fuzzy ranking for abbreviated queries", () => {
    const skills = [
      makeSkill({ name: "gh-fix-ci", displayName: "Gh Fix Ci" }),
      makeSkill({ name: "github", displayName: "Github" }),
      makeSkill({ name: "agent-browser", displayName: "Agent Browser" }),
    ];

    expect(searchHarnessSkills(skills, "gfc").map((skill) => skill.name)).toEqual(["gh-fix-ci"]);
  });

  it("matches decomposed and composed text alike", () => {
    const korean = makeSkill({ name: "hangul-review", displayName: "한글 리뷰".normalize("NFD") });
    const french = makeSkill({ name: "notes", description: "Résumé du café".normalize("NFD") });
    const composed = makeSkill({ name: "cafe-notes", displayName: "Café notes" });

    expect(searchHarnessSkills([korean, french], "한글")).toEqual([korean]);
    expect(searchHarnessSkills([korean, french], "café")).toEqual([french]);
    expect(searchHarnessSkills([composed], "café".normalize("NFD"))).toEqual([composed]);
  });
});
