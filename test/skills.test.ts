import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "vitest";

// The skills ship from skills/*/ through the skills CLI, which installs each one as a folder beside
// the others, so a link from one skill to another (../screenplay/SKILL.md) resolves once installed as
// it does here.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const skills = join(root, "skills");
const names = readdirSync(skills).filter((name) => existsSync(join(skills, name, "SKILL.md")));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const demoVideo = join(skills, "demo-video");

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });

// Markdown a skill's reader follows. A template's links point into the workspace it becomes.
const docs = files(skills).filter(
  (file) => file.endsWith(".md") && !relative(skills, file).split("/").includes("templates"),
);

// A heading's anchor as GitHub makes it: lowercase, punctuation dropped, spaces as hyphens.
const slug = (heading: string) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[`*_]/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s/g, "-");

const prose = (text: string) => text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");

const anchors = (file: string) => {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const [, heading] of prose(readFileSync(file, "utf8")).matchAll(/^#{1,6}\s+(.+)$/gm)) {
    const base = slug(heading!);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.add(n ? `${base}-${n}` : base);
  }
  return out;
};

const description = (name: string) =>
  /^description:\s*(.+)$/m.exec(readFileSync(join(skills, name, "SKILL.md"), "utf8"))?.[1] ?? "";

describe("skills", () => {
  it("are the four the README lists", () => {
    assert.deepStrictEqual(names.sort(), [
      "demo-video",
      "screenplay",
      "screenplay-look",
      "screenplay-scenarios",
    ]);
  });

  it("keep each description under the 1024 characters a skill loader reads", () => {
    for (const name of names) {
      const length = description(name).length;
      assert.isAbove(length, 0, `${name} has no description`);
      assert.isAtMost(length, 1024, `${name}'s description is ${length} characters`);
    }
  });

  it("link only to files and headings that exist", () => {
    const broken: string[] = [];
    for (const file of docs) {
      for (const [, target] of prose(readFileSync(file, "utf8")).matchAll(/\]\(([^)\s]+)\)/g)) {
        if (/^[a-z]+:/i.test(target!)) continue;
        const [path, anchor] = target!.split("#");
        const to = path ? join(dirname(file), decodeURIComponent(path)) : file;
        const where = `${relative(root, file)} → ${target}`;
        if (!existsSync(to)) broken.push(`${where}: no such file`);
        else if (anchor && to.endsWith(".md") && !anchors(to).has(anchor))
          broken.push(`${where}: no such heading`);
      }
    }
    assert.deepStrictEqual(broken, []);
  });
});

describe("the demo-video workspace template", () => {
  const template = JSON.parse(
    readFileSync(join(demoVideo, "templates/workspace/package.json"), "utf8"),
  );

  // The skill describes the newest screenplay, so a pin here would go stale at the next release. The
  // install step adds the newest, and each workspace's lockfile keeps it.
  it("leaves screenplay to the install step", () => {
    assert.notProperty(template.devDependencies, "screenplay-video");
    assert.notProperty(template.dependencies ?? {}, "screenplay-video");
  });

  it("needs the Node screenplay needs, and its setup reference says the same", () => {
    assert.strictEqual(template.engines.node, pkg.engines.node);
    const min = pkg.engines.node.replace(/^>=/, "");
    const setup = readFileSync(join(demoVideo, "references/setup.md"), "utf8");
    const named = [...setup.matchAll(/(?:Node|older than) (\d+\.\d+)/g)].map((m) => m[1]);
    assert.isNotEmpty(named);
    assert.deepStrictEqual([...new Set(named)], [min]);
  });
});
