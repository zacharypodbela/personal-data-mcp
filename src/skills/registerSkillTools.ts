import type { McpServer } from "@modelcontextprotocol/server";
import { skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { z } from "zod";
import { renderSkillMarkdown, skillUri } from "./render.js";
import type { SkillStore } from "./store.js";
import { errorResult, jsonResult } from "../tools/results.js";

/**
 * Output schemas (outputSchema) for the Agent Skills tools. Timestamps are ISO-8601 strings
 * (pg returns Date objects, which are JSON-normalized before being returned).
 */

const IsoTimestampSchema = z
  .string()
  .describe("ISO-8601 timestamp with milliseconds in UTC, e.g. '2026-12-20T19:16:00.000Z'");

const SkillDetailShape = {
  name: z.string().describe("Skill slug"),
  description: z.string().describe("Short description of when to use this skill"),
  frontmatter_extra: z
    .record(z.string(), z.unknown())
    .describe("Additional Agent Skills YAML frontmatter keys (empty object if none)"),
  body: z.string().describe("Markdown body of the skill (without YAML frontmatter)"),
  skill_md: z.string().describe("Canonical rendered SKILL.md (YAML frontmatter + body), identical to SEP-2640 resources/read"),
  uri: z.string().describe("SEP-2640 skill URI: skill://<name>/SKILL.md"),
  created_at: IsoTimestampSchema.describe("When the skill was created (ISO-8601 UTC)"),
  updated_at: IsoTimestampSchema.describe("When the skill was last updated (ISO-8601 UTC)")
};

export const ListSkillsOutputSchema = z.object({
  skills: z
    .array(
      z.object({
        name: z.string().describe("Skill slug"),
        description: z.string().describe("Short description of when to use this skill"),
        uri: z.string().describe("SEP-2640 skill URI: skill://<name>/SKILL.md"),
        updated_at: IsoTimestampSchema.describe("When the skill was last updated (ISO-8601 UTC)")
      })
    )
    .describe("All skills ordered by name, without bodies (progressive disclosure)")
});

export const GetSkillOutputSchema = z.object(SkillDetailShape);
export const InsertSkillOutputSchema = z
  .object(SkillDetailShape)
  .describe("The newly created skill");
export const UpdateSkillOutputSchema = z
  .object(SkillDetailShape)
  .describe("The skill after the update");

export const DeleteSkillOutputSchema = z.object({
  deleted: z.literal(true).describe("Always true on success"),
  name: z.string().describe("Slug of the deleted skill"),
  uri: z.string().describe("SEP-2640 skill URI of the deleted skill: skill://<name>/SKILL.md")
});

export function registerSkillTools(server: McpServer, store: SkillStore): void {
  // 1. list_skills
  server.registerTool(
    "list_skills",
    {
      description:
        "List all Agent Skills (progressive disclosure: name, description, uri, updated_at, omitting body). Use get_skill to read a skill's full instructions.",
      inputSchema: z.object({}),
      outputSchema: ListSkillsOutputSchema
    },
    async () => {
      try {
        const rows = await store.listSkills();
        return jsonResult({
          skills: rows.map((row) => ({
            name: row.name,
            description: row.description,
            uri: skillUri(row.name),
            updated_at: row.updated_at
          }))
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 2. get_skill
  server.registerTool(
    "get_skill",
    {
      description:
        "Fetch a single Agent Skill by name, including its full Markdown body, frontmatter_extra, rendered SKILL.md, and skill:// URI.",
      inputSchema: z.object({
        name: z.string().min(1).describe("Skill slug (e.g. 'book-haircut')")
      }),
      outputSchema: GetSkillOutputSchema
    },
    async ({ name }) => {
      try {
        const row = await store.getSkill(name);
        if (!row) {
          throw new Error(`Skill "${name}" not found.`);
        }
        return jsonResult({
          name: row.name,
          description: row.description,
          frontmatter_extra: row.frontmatter_extra,
          body: row.body,
          skill_md: renderSkillMarkdown(row),
          uri: skillUri(row.name),
          created_at: row.created_at,
          updated_at: row.updated_at
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 3. insert_skill
  server.registerTool(
    "insert_skill",
    {
      description:
        "Create a new single-file Agent Skill in skills.skills. Validates Agent Skills name/description rules, frontmatter, and SEP-2640 size limits. Errors if a skill with the same name already exists.",
      inputSchema: z.object({
        name: z
          .string()
          .min(1)
          .max(64)
          .describe("Lowercase alphanumeric hyphenated slug (1-64 chars, e.g. 'book-haircut')"),
        description: z
          .string()
          .min(1)
          .max(1024)
          .describe("Short description of when to use this skill (1-1024 chars)"),
        body: z.string().describe("Markdown body of the skill (without YAML frontmatter)"),
        frontmatter_extra: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Optional additional Agent Skills YAML frontmatter keys (e.g. license, compatibility, metadata, allowed-tools)")
      }),
      outputSchema: InsertSkillOutputSchema
    },
    async ({ name, description, body, frontmatter_extra }) => {
      try {
        // Validate against SEP-2640 skillEntry parser before persisting
        const rendered = renderSkillMarkdown({ name, description, body, frontmatter_extra });
        await skillEntry(name.trim(), { "SKILL.md": rendered });

        const created = await store.insertSkill({ name, description, body, frontmatter_extra });
        return jsonResult({
          name: created.name,
          description: created.description,
          frontmatter_extra: created.frontmatter_extra,
          body: created.body,
          skill_md: renderSkillMarkdown(created),
          uri: skillUri(created.name),
          created_at: created.created_at,
          updated_at: created.updated_at
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 4. update_skill
  server.registerTool(
    "update_skill",
    {
      description:
        "Partially update an existing Agent Skill in skills.skills (requires at least one of description, body, or frontmatter_extra). Previous versions are automatically preserved in audit.record_version.",
      inputSchema: z.object({
        name: z.string().min(1).describe("Existing skill slug to update"),
        description: z.string().min(1).max(1024).optional().describe("Updated description (1-1024 chars)"),
        body: z.string().optional().describe("Updated Markdown body (without YAML frontmatter)"),
        frontmatter_extra: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Replacement frontmatter_extra JSON object")
      }),
      outputSchema: UpdateSkillOutputSchema
    },
    async ({ name, description, body, frontmatter_extra }) => {
      try {
        if (
          description === undefined &&
          body === undefined &&
          frontmatter_extra === undefined
        ) {
          throw new Error(
            "update_skill requires at least one mutable field (description, body, or frontmatter_extra)."
          );
        }
        const existing = await store.getSkill(name);
        if (!existing) {
          throw new Error(`Skill "${name}" not found.`);
        }
        const candidate = {
          name: existing.name,
          description: description ?? existing.description,
          body: body ?? existing.body,
          frontmatter_extra: frontmatter_extra ?? existing.frontmatter_extra
        };
        const rendered = renderSkillMarkdown(candidate);
        await skillEntry(existing.name, { "SKILL.md": rendered });

        const updated = await store.updateSkill({ name, description, body, frontmatter_extra });
        return jsonResult({
          name: updated.name,
          description: updated.description,
          frontmatter_extra: updated.frontmatter_extra,
          body: updated.body,
          skill_md: renderSkillMarkdown(updated),
          uri: skillUri(updated.name),
          created_at: updated.created_at,
          updated_at: updated.updated_at
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 5. delete_skill
  server.registerTool(
    "delete_skill",
    {
      description:
        "Hard-delete an Agent Skill from skills.skills. The deleted row is preserved in audit.record_version (old_record) and can be inspected via query_sql and restored via insert_skill.",
      inputSchema: z.object({
        name: z.string().min(1).describe("Skill slug to delete")
      }),
      outputSchema: DeleteSkillOutputSchema
    },
    async ({ name }) => {
      try {
        const deleted = await store.deleteSkill(name);
        return jsonResult({
          deleted: true,
          name: deleted.name,
          uri: skillUri(deleted.name)
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}
