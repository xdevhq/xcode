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
  it.each(["$", "€", "£", "¥", "₹", "₩", "₿", "𑿝"])(
    "searches skills with a %s prefix",
    (prefix) => {
      const skill = makeSkill({ name: "review" });
      expect(searchHarnessSkills([skill], `${prefix}review`)).toEqual([skill]);
    },
  );

  it("uses fuzzy ranking for abbreviated queries", () => {
    const skills = [
      makeSkill({ name: "gh-fix-ci", displayName: "Gh Fix Ci" }),
      makeSkill({ name: "github", displayName: "Github" }),
      makeSkill({ name: "agent-browser", displayName: "Agent Browser" }),
    ];

    expect(searchHarnessSkills(skills, "gfc").map((skill) => skill.name)).toEqual(["gh-fix-ci"]);
  });

  it("returns the first enabled definition for each skill name", () => {
    const skills = [
      makeSkill({ name: "branch-audit", path: "/Users/matt/.codex/skills/branch-audit/SKILL.md" }),
      makeSkill({ name: "browser" }),
      makeSkill({ name: "branch-audit", path: "/Users/matt/.agents/skills/branch-audit/SKILL.md" }),
    ];

    expect(searchHarnessSkills(skills, "").map((skill) => skill.path)).toEqual([
      "/Users/matt/.codex/skills/branch-audit/SKILL.md",
      "/tmp/browser/SKILL.md",
    ]);
  });
});
