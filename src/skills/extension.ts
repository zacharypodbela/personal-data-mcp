import {
  SkillsExtension,
  skillEntry,
  type Skill,
  type SkillReadResult,
  type SkillSource
} from "@modelcontextprotocol/server/ext/skills";
import { parseSkillUri, renderSkillMarkdown } from "./render.js";
import type { SkillRow, SkillStore } from "./store.js";

async function rowToSkillEntry(row: SkillRow): Promise<Skill> {
  const markdown = renderSkillMarkdown(row);
  return skillEntry(row.name, { "SKILL.md": markdown });
}

export function createSkillSource(store: SkillStore): SkillSource {
  return {
    async list(): Promise<{ skills: Skill[]; nextCursor?: string }> {
      const rows = await store.listSkills();
      const skills = await Promise.all(rows.map((row) => rowToSkillEntry(row)));
      return { skills };
    },

    async get(uri: string): Promise<Skill | undefined> {
      const name = parseSkillUri(uri);
      if (!name) return undefined;
      const row = await store.getSkill(name);
      if (!row) return undefined;
      return rowToSkillEntry(row);
    },

    async read(uri: string): Promise<SkillReadResult | undefined> {
      const name = parseSkillUri(uri);
      if (!name) return undefined;
      const row = await store.getSkill(name);
      if (!row) return undefined;
      return {
        text: renderSkillMarkdown(row),
        mimeType: "text/markdown"
      };
    }
  };
}

export function createSkillsExtension(store: SkillStore): SkillsExtension {
  return new SkillsExtension({
    source: createSkillSource(store)
  });
}
