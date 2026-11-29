import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureGitignoreEntry } from "../src/gitignore.js";

const repos: string[] = [];

async function makeRepo(): Promise<string> {
    const repo = await mkdtemp(join(tmpdir(), "afk-agent-gitignore-"));
    repos.push(repo);
    return repo;
}

function gitignorePath(repoPath: string): string {
    return join(repoPath, ".gitignore");
}

afterEach(async () => {
    await Promise.all(
        repos
            .splice(0)
            .map((repo) => rm(repo, { recursive: true, force: true })),
    );
});

describe("ensureGitignoreEntry", () => {
    it("creates a .gitignore with the entry when missing", async () => {
        const repoPath = await makeRepo();

        await ensureGitignoreEntry(repoPath, ".afk/");

        expect(await readFile(gitignorePath(repoPath), "utf8")).toBe(".afk/\n");
    });

    it("appends the entry while preserving existing content", async () => {
        const repoPath = await makeRepo();
        await writeFile(gitignorePath(repoPath), "node_modules/\ndist/\n");

        await ensureGitignoreEntry(repoPath, ".afk/");

        expect(await readFile(gitignorePath(repoPath), "utf8")).toBe(
            "node_modules/\ndist/\n.afk/\n",
        );
    });

    it("adds a newline before appending when the file lacks one", async () => {
        const repoPath = await makeRepo();
        await writeFile(gitignorePath(repoPath), "node_modules/");

        await ensureGitignoreEntry(repoPath, ".afk/");

        expect(await readFile(gitignorePath(repoPath), "utf8")).toBe(
            "node_modules/\n.afk/\n",
        );
    });

    it("is idempotent", async () => {
        const repoPath = await makeRepo();

        await ensureGitignoreEntry(repoPath, ".afk/");
        await ensureGitignoreEntry(repoPath, ".afk/");

        expect(await readFile(gitignorePath(repoPath), "utf8")).toBe(".afk/\n");
    });

    it("does not duplicate an existing .afk/ line", async () => {
        const repoPath = await makeRepo();
        await writeFile(gitignorePath(repoPath), "node_modules/\n.afk/\n");

        await ensureGitignoreEntry(repoPath, ".afk/");

        expect(await readFile(gitignorePath(repoPath), "utf8")).toBe(
            "node_modules/\n.afk/\n",
        );
    });

    it("does not duplicate an existing .afk line", async () => {
        const repoPath = await makeRepo();
        await writeFile(gitignorePath(repoPath), "node_modules/\n.afk\n");

        await ensureGitignoreEntry(repoPath, ".afk/");

        expect(await readFile(gitignorePath(repoPath), "utf8")).toBe(
            "node_modules/\n.afk\n",
        );
    });
});
