import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitHubIssue } from "../src/github/fetch_issues.js";
import { saveRunRecord, type RunRecord } from "../src/harness/run_record.js";
import { resolveTaskId } from "../src/harness/task_id.js";

const repos: string[] = [];

async function makeRepo(): Promise<string> {
    const repo = await mkdtemp(join(tmpdir(), "afk-agent-task-id-"));
    repos.push(repo);
    return repo;
}

function issue(overrides: Partial<GitHubIssue> = {}): GitHubIssue {
    return {
        number: 142,
        owner: "acme",
        repo: "widgets",
        title: "Add a slug helper",
        body: "",
        url: "https://github.com/acme/widgets/issues/142",
        ...overrides,
    };
}

function record(
    repoPath: string,
    overrides: Partial<RunRecord> = {},
): RunRecord {
    const now = new Date().toISOString();
    return {
        taskId: "issue-142-add-a-slug-helper",
        issueId: "142",
        issueNumber: 142,
        repoPath,
        branchName: "afk/issue-142-add-a-slug-helper",
        state: "succeeded",
        phase: "finished",
        attempts: 1,
        pid: 2_000_000_000,
        startedAt: now,
        updatedAt: now,
        finishedAt: now,
        logPath: "",
        report: null,
        sync: null,
        error: null,
        ...overrides,
    };
}

afterEach(async () => {
    await Promise.all(
        repos
            .splice(0)
            .map((repo) => rm(repo, { recursive: true, force: true })),
    );
});

describe("resolveTaskId", () => {
    it("derives the title slug when there is no record", async () => {
        const repoPath = await makeRepo();

        await expect(
            resolveTaskId({
                repoPath,
                issue: issue(),
                backgroundChild: false,
                envTaskId: undefined,
            }),
        ).resolves.toBe("issue-142-add-a-slug-helper");
    });

    it("reuses the stored task id after the issue title changes", async () => {
        const repoPath = await makeRepo();
        await saveRunRecord(
            record(repoPath, {
                taskId: "issue-142-old-title",
                branchName: "afk/issue-142-old-title",
            }),
        );

        await expect(
            resolveTaskId({
                repoPath,
                issue: issue({ title: "A completely new title" }),
                backgroundChild: false,
                envTaskId: undefined,
            }),
        ).resolves.toBe("issue-142-old-title");
    });

    it("uses AFK_TASK_ID for a background child", async () => {
        const repoPath = await makeRepo();
        await saveRunRecord(
            record(repoPath, {
                taskId: "issue-142-old-title",
                branchName: "afk/issue-142-old-title",
            }),
        );

        await expect(
            resolveTaskId({
                repoPath,
                issue: issue(),
                backgroundChild: true,
                envTaskId: "issue-142-from-env",
            }),
        ).resolves.toBe("issue-142-from-env");
    });

    it("falls back to the record then the title slug for a background child without AFK_TASK_ID", async () => {
        const repoPath = await makeRepo();

        await expect(
            resolveTaskId({
                repoPath,
                issue: issue(),
                backgroundChild: true,
                envTaskId: undefined,
            }),
        ).resolves.toBe("issue-142-add-a-slug-helper");

        await saveRunRecord(
            record(repoPath, {
                taskId: "issue-142-old-title",
                branchName: "afk/issue-142-old-title",
            }),
        );

        await expect(
            resolveTaskId({
                repoPath,
                issue: issue({ title: "Renamed" }),
                backgroundChild: true,
                envTaskId: undefined,
            }),
        ).resolves.toBe("issue-142-old-title");
    });
});
