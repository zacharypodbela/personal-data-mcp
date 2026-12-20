import crypto from "node:crypto";
import { describe, it, expect } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import {
  SKILLS_EXTENSION_ID,
  SKILLS_GET_METHOD,
  SKILLS_LIST_METHOD,
  skillEntry
} from "@modelcontextprotocol/server/ext/skills";
import { z } from "zod";
import { createMcpServerInstance } from "../../src/app.js";
import { parseBoolEnv, type AppConfig } from "../../src/config.js";
import type { DatabasePools } from "../../src/db.js";
import { runMigrations } from "../../src/migrate.js";
import {
  parseSkillUri,
  renderSkillMarkdown,
  skillUri,
  validateFrontmatterExtra,
  validateSkillDescription,
  validateSkillName
} from "../../src/skills/render.js";
import { InMemorySkillStore } from "../../src/skills/store.js";

function makeBaseConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 8080,
    databaseUrl: "postgres://unused",
    databaseReadonlyUrl: "postgres://unused",
    publicBaseUrl: "https://example.fly.dev",
    oauthSigningSecret: "test-signing-secret",
    pgPoolMaxRw: 4,
    pgPoolMaxRo: 3,
    queryStatementTimeoutMs: 10000,
    queryDefaultRowLimit: 500,
    queryMaxRowLimit: 5000,
    enableSkills: false,
    ...overrides
  };
}

function makeFakeDb(): DatabasePools {
  const pool = {
    query: async () => ({ rows: [], rowCount: 0, fields: [] }),
    connect: async () => ({
      query: async () => ({ rows: [], rowCount: 0, fields: [] }),
      release: () => {}
    })
  };
  return {
    rwPool: pool as unknown as DatabasePools["rwPool"],
    roPool: pool as unknown as DatabasePools["roPool"],
    checkHealth: async () => {},
    close: async () => {}
  };
}

async function connectClient(enableSkills: boolean, store = new InMemorySkillStore()) {
  const server = createMcpServerInstance(makeBaseConfig({ enableSkills }), makeFakeDb(), store);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, client, store };
}

describe("parseBoolEnv", () => {
  it("defaults to false when unset or empty", () => {
    expect(parseBoolEnv(undefined)).toBe(false);
    expect(parseBoolEnv("")).toBe(false);
    expect(parseBoolEnv("   ")).toBe(false);
  });

  it("parses true/false and 1/0 case-insensitively", () => {
    expect(parseBoolEnv("true")).toBe(true);
    expect(parseBoolEnv("TRUE")).toBe(true);
    expect(parseBoolEnv("1")).toBe(true);
    expect(parseBoolEnv("false")).toBe(false);
    expect(parseBoolEnv("0")).toBe(false);
  });

  it("throws on invalid boolean strings", () => {
    expect(() => parseBoolEnv("yes")).toThrow(/Invalid boolean/);
  });
});

describe("Skill rendering & validation", () => {
  it("validates Agent Skills slug rules", () => {
    expect(validateSkillName("book-haircut")).toBe("book-haircut");
    expect(validateSkillName("a")).toBe("a");
    expect(() => validateSkillName("")).toThrow();
    expect(() => validateSkillName("Book-Haircut")).toThrow();
    expect(() => validateSkillName("-leading")).toThrow();
    expect(() => validateSkillName("trailing-")).toThrow();
    expect(() => validateSkillName("double--hyphen")).toThrow();
    expect(() => validateSkillName("a".repeat(65))).toThrow();
  });

  it("validates descriptions and frontmatter_extra", () => {
    expect(validateSkillDescription("Book a haircut at Hair & Co.")).toBe("Book a haircut at Hair & Co.");
    expect(() => validateSkillDescription("   ")).toThrow();
    expect(() => validateSkillDescription("x".repeat(1025))).toThrow();

    expect(validateFrontmatterExtra(undefined)).toEqual({});
    expect(() => validateFrontmatterExtra({ name: "other" })).toThrow(/must not override/);
    expect(() => validateFrontmatterExtra({ description: "other" })).toThrow(/must not override/);
    expect(() => validateFrontmatterExtra(["not", "an", "object"])).toThrow(/plain JSON object/);
  });

  it("parses and builds canonical skill:// URIs", () => {
    expect(skillUri("book-haircut")).toBe("skill://book-haircut/SKILL.md");
    expect(parseSkillUri("skill://book-haircut/SKILL.md")).toBe("book-haircut");
    expect(parseSkillUri("skill://book-haircut/other.md")).toBeNull();
    expect(parseSkillUri("https://example.com/SKILL.md")).toBeNull();
  });

  it("renders deterministic SKILL.md that passes SDK v2 skillEntry validation", async () => {
    const md = renderSkillMarkdown({
      name: "book-haircut",
      description: "Book a haircut: handles dates, quotes \"like this\", and colons.",
      body: "# Haircut\n\nCall the salon.",
      frontmatter_extra: {
        license: "MIT",
        metadata: { author: "zach", version: "1.0" }
      }
    });

    const entry = await skillEntry("book-haircut", { "SKILL.md": md });
    expect(entry.uri).toBe("skill://book-haircut/SKILL.md");
    expect(entry.frontmatter.name).toBe("book-haircut");
    expect(entry.frontmatter.description).toBe(
      'Book a haircut: handles dates, quotes "like this", and colons.'
    );
    expect(entry.resources).toHaveLength(1);
    const expectedDigest = `sha256:${crypto.createHash("sha256").update(md, "utf8").digest("hex")}`;
    expect(entry.resources[0].digest).toBe(expectedDigest);
    expect(entry.resources[0].size).toBe(Buffer.byteLength(md, "utf8"));
  });
});

describe("Optional add-on gating (ENABLE_SKILLS)", () => {
  it("exposes only the 8 core tools and NO skills extension when ENABLE_SKILLS=false", async () => {
    const { client, server } = await connectClient(false);
    try {
      const caps = client.getServerCapabilities();
      expect((caps as Record<string, unknown>)?.extensions).toBeUndefined();

      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toHaveLength(8);
      expect(names).not.toContain("list_skills");
      expect(names).not.toContain("get_skill");
      expect(names).not.toContain("insert_skill");
      expect(names).not.toContain("update_skill");
      expect(names).not.toContain("delete_skill");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("exposes 13 tools and SEP-2640 capability when ENABLE_SKILLS=true", async () => {
    const { client, server } = await connectClient(true);
    try {
      const caps = client.getServerCapabilities() as {
        resources?: Record<string, unknown>;
        extensions?: Record<string, unknown>;
      };
      expect(caps?.resources).toBeDefined();
      expect(caps?.extensions?.[SKILLS_EXTENSION_ID]).toBeDefined();

      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toHaveLength(13);
      expect(names).toEqual(
        expect.arrayContaining([
          "list_skills",
          "get_skill",
          "insert_skill",
          "update_skill",
          "delete_skill"
        ])
      );
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("runs core migrations only when enableSkills=false and adds skills migrations when enableSkills=true", async () => {
    const silent = { log: () => {} };

    const sqlOff: string[] = [];
    const appliedOff = await runMigrations(
      { query: async (sql) => { sqlOff.push(sql); } },
      { enableSkills: false, logger: silent }
    );
    expect(appliedOff).toEqual([
      "001_audit.sql",
      "002_mcp_auth.sql",
      "003_roles_and_privileges.sql"
    ]);
    expect(sqlOff.some((s) => s.includes("CREATE SCHEMA IF NOT EXISTS skills"))).toBe(false);

    const sqlOn: string[] = [];
    const appliedOn = await runMigrations(
      { query: async (sql) => { sqlOn.push(sql); } },
      { enableSkills: true, logger: silent }
    );
    expect(appliedOn).toEqual([
      "001_audit.sql",
      "002_mcp_auth.sql",
      "003_roles_and_privileges.sql",
      "skills/001_skills.sql"
    ]);
    expect(sqlOn.some((s) => s.includes("CREATE SCHEMA IF NOT EXISTS skills"))).toBe(true);
    expect(sqlOn.some((s) => s.includes("audit.enable_tracking('skills.skills'::regclass)"))).toBe(true);
  });
});

describe("Skills CRUD tools + SEP-2640 wire protocol parity", () => {
  it("supports insert, progressive list, get, update, SEP-2640 list/get/read parity, and hard delete", async () => {
    const { client, server } = await connectClient(true);
    try {
      // 1. Insert skill
      const insRes = await client.callTool({
        name: "insert_skill",
        arguments: {
          name: "book-haircut",
          description: "Book a haircut for Zachary",
          body: "# Steps\n\n1. Check calendar.\n2. Book slot."
        }
      });
      expect(insRes.isError).toBeFalsy();
      const inserted = JSON.parse((insRes.content as Array<{ text: string }>)[0].text);
      expect(inserted.name).toBe("book-haircut");
      expect(inserted.uri).toBe("skill://book-haircut/SKILL.md");

      // Duplicate insert fails
      const dupRes = await client.callTool({
        name: "insert_skill",
        arguments: {
          name: "book-haircut",
          description: "Duplicate",
          body: "Body"
        }
      });
      expect(dupRes.isError).toBe(true);

      // 2. list_skills omits body (progressive disclosure)
      const listRes = await client.callTool({ name: "list_skills", arguments: {} });
      const listed = JSON.parse((listRes.content as Array<{ text: string }>)[0].text);
      expect(listed.skills).toHaveLength(1);
      expect(listed.skills[0].name).toBe("book-haircut");
      expect(listed.skills[0].description).toBe("Book a haircut for Zachary");
      expect(listed.skills[0].body).toBeUndefined();

      // 3. get_skill returns full body & skill_md
      const getRes = await client.callTool({ name: "get_skill", arguments: { name: "book-haircut" } });
      const fetched = JSON.parse((getRes.content as Array<{ text: string }>)[0].text);
      expect(fetched.body).toContain("Check calendar.");
      expect(fetched.skill_md).toContain("name: book-haircut");

      // 4. SEP-2640 skills/list, skills/get, and resources/read parity
      const sepList = await client.request(
        { method: SKILLS_LIST_METHOD, params: {} },
        z.any()
      );
      expect(sepList.skills).toHaveLength(1);
      const listedSkill = sepList.skills[0];
      expect(listedSkill.uri).toBe("skill://book-haircut/SKILL.md");

      const sepGet = await client.request(
        { method: SKILLS_GET_METHOD, params: { uri: "skill://book-haircut/SKILL.md" } },
        z.any()
      );
      expect(sepGet.skill.uri).toBe("skill://book-haircut/SKILL.md");

      const readRes = await client.readResource({ uri: "skill://book-haircut/SKILL.md" });
      expect(readRes.contents).toHaveLength(1);
      const textContent = (readRes.contents[0] as { text: string }).text;
      const digest = `sha256:${crypto.createHash("sha256").update(textContent, "utf8").digest("hex")}`;
      expect(listedSkill.resources[0].digest).toBe(digest);
      expect(listedSkill.resources[0].size).toBe(Buffer.byteLength(textContent, "utf8"));
      expect(textContent).toBe(fetched.skill_md);

      // 5. update_skill (partial update + rejects empty update)
      const emptyUpdate = await client.callTool({
        name: "update_skill",
        arguments: { name: "book-haircut" }
      });
      expect(emptyUpdate.isError).toBe(true);

      const updRes = await client.callTool({
        name: "update_skill",
        arguments: {
          name: "book-haircut",
          description: "Book a haircut for Zachary (updated)"
        }
      });
      expect(updRes.isError).toBeFalsy();
      const updated = JSON.parse((updRes.content as Array<{ text: string }>)[0].text);
      expect(updated.description).toBe("Book a haircut for Zachary (updated)");
      expect(updated.body).toContain("Check calendar.");

      // 6. delete_skill (hard delete) removes from tools + SEP-2640 and allows reuse of name
      const delRes = await client.callTool({
        name: "delete_skill",
        arguments: { name: "book-haircut" }
      });
      expect(delRes.isError).toBeFalsy();
      const deleted = JSON.parse((delRes.content as Array<{ text: string }>)[0].text);
      expect(deleted.deleted).toBe(true);

      const listAfter = await client.callTool({ name: "list_skills", arguments: {} });
      expect(JSON.parse((listAfter.content as Array<{ text: string }>)[0].text).skills).toHaveLength(0);

      const sepListAfter = await client.request(
        { method: SKILLS_LIST_METHOD, params: {} },
        z.any()
      );
      expect(sepListAfter.skills).toHaveLength(0);

      // Re-inserting same name works after hard delete
      const reIns = await client.callTool({
        name: "insert_skill",
        arguments: {
          name: "book-haircut",
          description: "Restored haircut skill",
          body: "# Restored"
        }
      });
      expect(reIns.isError).toBeFalsy();
    } finally {
      await client.close();
      await server.close();
    }
  });
});
