import { SKILL_LIMITS } from "@modelcontextprotocol/server/ext/skills";

export const SKILL_NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const MAX_SKILL_NAME_LEN = 64;
export const MAX_SKILL_DESCRIPTION_LEN = 1024;
export const MAX_SKILL_BYTES = SKILL_LIMITS.bytes;

export interface SkillContent {
  name: string;
  description: string;
  body: string;
  frontmatter_extra?: Record<string, unknown>;
}

export function validateSkillName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_SKILL_NAME_LEN) {
    throw new Error(`Invalid skill name "${name}": must be 1..${MAX_SKILL_NAME_LEN} characters.`);
  }
  if (!SKILL_NAME_RE.test(trimmed)) {
    throw new Error(
      `Invalid skill name "${name}": must be lowercase alphanumeric segments separated by single hyphens (^[a-z0-9]+(-[a-z0-9]+)*$).`,
    );
  }
  return trimmed;
}

export function validateSkillDescription(description: string): string {
  const trimmed = description.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_SKILL_DESCRIPTION_LEN) {
    throw new Error(
      `Invalid skill description: must be 1..${MAX_SKILL_DESCRIPTION_LEN} non-whitespace characters.`
    );
  }
  return trimmed;
}

export function validateFrontmatterExtra(extra: unknown): Record<string, unknown> {
  if (extra === undefined || extra === null) {
    return {};
  }
  if (typeof extra !== "object" || Array.isArray(extra)) {
    throw new Error("frontmatter_extra must be a plain JSON object.");
  }
  const obj = extra as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key === "name" || key === "description") {
      throw new Error(`frontmatter_extra must not override "${key}"; use the top-level field instead.`);
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(key)) {
      throw new Error(`Invalid frontmatter key "${key}": only letters, digits, underscores, and hyphens are allowed.`);
    }
  }
  return obj;
}

export function skillUri(name: string): string {
  const valid = validateSkillName(name);
  return `skill://${valid}/SKILL.md`;
}

export function parseSkillUri(uri: string): string | null {
  const match = /^skill:\/\/([a-z0-9]+(?:-[a-z0-9]+)*)\/SKILL\.md$/.exec(uri);
  if (!match) return null;
  const name = match[1];
  if (name.length > MAX_SKILL_NAME_LEN) return null;
  return name;
}

function yamlScalar(value: string | number | boolean | null): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  // Safe plain scalar if simple single-line identifier-like text without special YAML syntax
  if (
    value.length > 0 &&
    /^[A-Za-z0-9][A-Za-z0-9._/@ -]*$/.test(value) &&
    !/^(true|false|null|yes|no|on|off|~)$/i.test(value) &&
    !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) &&
    value === value.trim()
  ) {
    return value;
  }
  return JSON.stringify(value);
}

function emitYamlField(key: string, value: unknown, indent = 0): string[] {
  const pad = " ".repeat(indent);
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return [`${pad}${key}: ${yamlScalar(value)}`];
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${pad}${key}: []`];
    const lines = [`${pad}${key}:`];
    for (const item of value) {
      if (
        item === null ||
        typeof item === "string" ||
        typeof item === "number" ||
        typeof item === "boolean"
      ) {
        lines.push(`${pad}  - ${yamlScalar(item)}`);
      } else {
        lines.push(`${pad}  - ${JSON.stringify(item)}`);
      }
    }
    return lines;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    if (entries.length === 0) return [`${pad}${key}: {}`];
    const lines = [`${pad}${key}:`];
    for (const [k, v] of entries) {
      lines.push(...emitYamlField(k, v, indent + 2));
    }
    return lines;
  }
  return [];
}

/**
 * Deterministically renders canonical Agent Skills SKILL.md from Postgres columns.
 * Guarantees identical bytes across skills/list, skills/get, resources/read, and get_skill.
 */
export function renderSkillMarkdown(skill: SkillContent): string {
  const name = validateSkillName(skill.name);
  const description = validateSkillDescription(skill.description);
  const extra = validateFrontmatterExtra(skill.frontmatter_extra);

  const frontmatterLines: string[] = [
    "---",
    ...emitYamlField("name", name),
    ...emitYamlField("description", description)
  ];

  const sortedExtraKeys = Object.keys(extra)
    .filter((k) => extra[k] !== undefined)
    .sort((a, b) => a.localeCompare(b));
  for (const key of sortedExtraKeys) {
    frontmatterLines.push(...emitYamlField(key, extra[key]));
  }
  frontmatterLines.push("---");

  const normalizedBody = skill.body.replace(/\r\n/g, "\n");
  const trimmedLeading = normalizedBody.replace(/^\n+/, "");
  const rendered =
    trimmedLeading.length > 0
      ? `${frontmatterLines.join("\n")}\n\n${trimmedLeading.endsWith("\n") ? trimmedLeading : trimmedLeading + "\n"}`
      : `${frontmatterLines.join("\n")}\n`;

  const byteLen = Buffer.byteLength(rendered, "utf8");
  if (byteLen > MAX_SKILL_BYTES) {
    throw new Error(
      `Rendered SKILL.md exceeds SEP-2640 limit (${byteLen} bytes > ${MAX_SKILL_BYTES} bytes).`
    );
  }

  return rendered;
}
