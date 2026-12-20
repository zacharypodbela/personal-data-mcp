import type { DatabasePools } from "../db.js";
import {
  renderSkillMarkdown,
  validateFrontmatterExtra,
  validateSkillDescription,
  validateSkillName
} from "./render.js";

export interface SkillRow {
  name: string;
  description: string;
  body: string;
  frontmatter_extra: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface InsertSkillInput {
  name: string;
  description: string;
  body: string;
  frontmatter_extra?: Record<string, unknown>;
}

export interface UpdateSkillInput {
  name: string;
  description?: string;
  body?: string;
  frontmatter_extra?: Record<string, unknown>;
}

export interface SkillStore {
  listSkills(): Promise<SkillRow[]>;
  getSkill(name: string): Promise<SkillRow | undefined>;
  insertSkill(input: InsertSkillInput): Promise<SkillRow>;
  updateSkill(input: UpdateSkillInput): Promise<SkillRow>;
  deleteSkill(name: string): Promise<SkillRow>;
}

export class PostgresSkillStore implements SkillStore {
  constructor(private readonly db: DatabasePools) {}

  async listSkills(): Promise<SkillRow[]> {
    const res = await this.db.roPool.query<SkillRow>(
      `SELECT name, description, body, frontmatter_extra, created_at, updated_at
       FROM skills.skills
       ORDER BY name ASC`
    );
    return res.rows;
  }

  async getSkill(name: string): Promise<SkillRow | undefined> {
    const validName = validateSkillName(name);
    const res = await this.db.roPool.query<SkillRow>(
      `SELECT name, description, body, frontmatter_extra, created_at, updated_at
       FROM skills.skills
       WHERE name = $1`,
      [validName]
    );
    return res.rows[0];
  }

  async insertSkill(input: InsertSkillInput): Promise<SkillRow> {
    const name = validateSkillName(input.name);
    const description = validateSkillDescription(input.description);
    const frontmatterExtra = validateFrontmatterExtra(input.frontmatter_extra);
    // Validate full SKILL.md rendering & size limit before writing
    renderSkillMarkdown({ name, description, body: input.body, frontmatter_extra: frontmatterExtra });

    const res = await this.db.rwPool.query<SkillRow>(
      `INSERT INTO skills.skills (name, description, body, frontmatter_extra)
       VALUES ($1, $2, $3, $4::jsonb)
       RETURNING name, description, body, frontmatter_extra, created_at, updated_at`,
      [name, description, input.body, JSON.stringify(frontmatterExtra)]
    );
    return res.rows[0];
  }

  async updateSkill(input: UpdateSkillInput): Promise<SkillRow> {
    const name = validateSkillName(input.name);
    if (
      input.description === undefined &&
      input.body === undefined &&
      input.frontmatter_extra === undefined
    ) {
      throw new Error("update_skill requires at least one mutable field (description, body, or frontmatter_extra).");
    }

    const existing = await this.getSkill(name);
    if (!existing) {
      throw new Error(`Skill "${name}" not found.`);
    }

    const nextDescription =
      input.description !== undefined
        ? validateSkillDescription(input.description)
        : existing.description;
    const nextBody = input.body !== undefined ? input.body : existing.body;
    const nextExtra =
      input.frontmatter_extra !== undefined
        ? validateFrontmatterExtra(input.frontmatter_extra)
        : existing.frontmatter_extra;

    // Validate full rendered SKILL.md before writing
    renderSkillMarkdown({
      name,
      description: nextDescription,
      body: nextBody,
      frontmatter_extra: nextExtra
    });

    const res = await this.db.rwPool.query<SkillRow>(
      `UPDATE skills.skills
       SET description = $2,
           body = $3,
           frontmatter_extra = $4::jsonb,
           updated_at = now()
       WHERE name = $1
       RETURNING name, description, body, frontmatter_extra, created_at, updated_at`,
      [name, nextDescription, nextBody, JSON.stringify(nextExtra)]
    );
    if (!res.rows[0]) {
      throw new Error(`Skill "${name}" not found.`);
    }
    return res.rows[0];
  }

  async deleteSkill(name: string): Promise<SkillRow> {
    const validName = validateSkillName(name);
    const res = await this.db.rwPool.query<SkillRow>(
      `DELETE FROM skills.skills
       WHERE name = $1
       RETURNING name, description, body, frontmatter_extra, created_at, updated_at`,
      [validName]
    );
    if (!res.rows[0]) {
      throw new Error(`Skill "${validName}" not found.`);
    }
    return res.rows[0];
  }
}

export class InMemorySkillStore implements SkillStore {
  private readonly rows = new Map<string, SkillRow>();

  async listSkills(): Promise<SkillRow[]> {
    return Array.from(this.rows.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  async getSkill(name: string): Promise<SkillRow | undefined> {
    const validName = validateSkillName(name);
    const row = this.rows.get(validName);
    return row ? { ...row, frontmatter_extra: { ...row.frontmatter_extra } } : undefined;
  }

  async insertSkill(input: InsertSkillInput): Promise<SkillRow> {
    const name = validateSkillName(input.name);
    if (this.rows.has(name)) {
      throw new Error(`Skill "${name}" already exists.`);
    }
    const description = validateSkillDescription(input.description);
    const frontmatterExtra = validateFrontmatterExtra(input.frontmatter_extra);
    renderSkillMarkdown({ name, description, body: input.body, frontmatter_extra: frontmatterExtra });

    const now = new Date();
    const row: SkillRow = {
      name,
      description,
      body: input.body,
      frontmatter_extra: { ...frontmatterExtra },
      created_at: now,
      updated_at: now
    };
    this.rows.set(name, row);
    return { ...row, frontmatter_extra: { ...row.frontmatter_extra } };
  }

  async updateSkill(input: UpdateSkillInput): Promise<SkillRow> {
    const name = validateSkillName(input.name);
    if (
      input.description === undefined &&
      input.body === undefined &&
      input.frontmatter_extra === undefined
    ) {
      throw new Error("update_skill requires at least one mutable field (description, body, or frontmatter_extra).");
    }
    const existing = this.rows.get(name);
    if (!existing) {
      throw new Error(`Skill "${name}" not found.`);
    }
    const nextDescription =
      input.description !== undefined
        ? validateSkillDescription(input.description)
        : existing.description;
    const nextBody = input.body !== undefined ? input.body : existing.body;
    const nextExtra =
      input.frontmatter_extra !== undefined
        ? validateFrontmatterExtra(input.frontmatter_extra)
        : existing.frontmatter_extra;

    renderSkillMarkdown({
      name,
      description: nextDescription,
      body: nextBody,
      frontmatter_extra: nextExtra
    });

    const updated: SkillRow = {
      ...existing,
      description: nextDescription,
      body: nextBody,
      frontmatter_extra: { ...nextExtra },
      updated_at: new Date()
    };
    this.rows.set(name, updated);
    return { ...updated, frontmatter_extra: { ...updated.frontmatter_extra } };
  }

  async deleteSkill(name: string): Promise<SkillRow> {
    const validName = validateSkillName(name);
    const existing = this.rows.get(validName);
    if (!existing) {
      throw new Error(`Skill "${validName}" not found.`);
    }
    this.rows.delete(validName);
    return existing;
  }
}
