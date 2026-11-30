import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
    access,
    mkdir,
    mkdtemp,
    readFile,
    rm,
    stat,
    symlink,
    utimes,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import path from "node:path";
import type { ProcessResult } from "../src/process.js";
import { ChildProcess } from "../src/process.js";
import {
    BASE_IMAGE_LABEL,
    createSandboxCommandRunner,
    DEFAULT_BUILD_TIMEOUT,
    DEFAULT_CPUS,
    DEFAULT_DOCKERFILE,
    DEFAULT_IMAGE,
    DEFAULT_MEMORY,
    DEFAULT_PIDS_LIMIT,
    dockerfileHash,
    prepareSandboxImage,
    projectImageName,
    sandboxRunUser,
} from "../src/agent/sandbox.js";

vi.mock("../src/process.js", () => ({
    ChildProcess: vi.fn(),
}));

const mockedChildProcess = vi.mocked(ChildProcess);

function result(overrides: Partial<ProcessResult> = {}): ProcessResult {
    return {
        stdout: "",
        stderr: "",
        exitCode: 0,
        signal: null,
        timedOut: false,
        outputTruncated: false,
        ...overrides,
    };
}

const options = {
    repoPath: "/repo",
    taskId: "task-1",
    issueId: "issue-9",
};

beforeEach(() => {
    mockedChildProcess.mockReset();
    mockedChildProcess.mockResolvedValue(result());
});

describe("createSandboxCommandRunner", () => {
    it("runs an arbitrary command with the Sandbox image and Worktree mounts", async () => {
        const runner = createSandboxCommandRunner({ ...options, env: {} });

        await runner.runCommand(["npm", "test"]);

        const worktree = "/repo/.afk/worktrees/task-1";

        expect(mockedChildProcess).toHaveBeenNthCalledWith(
            2,
            "docker",
            [
                "run",
                "--name",
                "afk-task-1",
                "--memory",
                DEFAULT_MEMORY,
                "--cpus",
                DEFAULT_CPUS,
                "--pids-limit",
                DEFAULT_PIDS_LIMIT,
                "--user",
                sandboxRunUser(),
                "-e",
                "HOME=/tmp",
                "-w",
                worktree,
                "-v",
                `${worktree}:${worktree}`,
                "-v",
                "/repo/.git:/repo/.git",
                "-e",
                "AFK_TASK_ID=task-1",
                "-e",
                "AFK_ISSUE_ID=issue-9",
                "-e",
                "GIT_AUTHOR_NAME=afk-agent",
                "-e",
                "GIT_AUTHOR_EMAIL=afk-agent@localhost",
                "-e",
                "GIT_COMMITTER_NAME=afk-agent",
                "-e",
                "GIT_COMMITTER_EMAIL=afk-agent@localhost",
                "-e",
                "GIT_CONFIG_COUNT=1",
                "-e",
                "GIT_CONFIG_KEY_0=safe.directory",
                "-e",
                "GIT_CONFIG_VALUE_0=*",
                DEFAULT_IMAGE,
                "npm",
                "test",
            ],
            { timeout: 600_000, env: {} },
        );
    });

    it("captures the exit code, stdout, and stderr", async () => {
        const expected = result({
            exitCode: 1,
            stdout: "out",
            stderr: "err",
        });
        mockedChildProcess
            .mockResolvedValueOnce(result())
            .mockResolvedValueOnce(expected)
            .mockResolvedValueOnce(result())
            .mockResolvedValueOnce(result());

        const runner = createSandboxCommandRunner(options);

        await expect(runner.runCommand(["npm", "test"])).resolves.toEqual(
            expected,
        );
    });

    it("honors the configured timeout for the command", async () => {
        const runner = createSandboxCommandRunner({
            ...options,
            timeout: 1_000,
            env: {},
        });

        await runner.runCommand(["npm", "test"]);

        expect(mockedChildProcess.mock.calls[1]?.[2]).toEqual({
            timeout: 1_000,
            env: {},
        });
    });

    it("reports a timed-out command as timed out", async () => {
        const timedOut = result({ exitCode: null, timedOut: true });
        mockedChildProcess
            .mockResolvedValueOnce(result())
            .mockResolvedValueOnce(timedOut);

        const runner = createSandboxCommandRunner(options);

        await expect(runner.runCommand(["npm", "test"])).resolves.toEqual(
            timedOut,
        );
    });

    it("removes the container before and after the command", async () => {
        const runner = createSandboxCommandRunner(options);

        await runner.runCommand(["npm", "test"]);

        expect(mockedChildProcess).toHaveBeenNthCalledWith(
            1,
            "docker",
            ["rm", "-f", "afk-task-1"],
            { timeout: 10_000 },
        );
        expect(mockedChildProcess).toHaveBeenNthCalledWith(
            3,
            "docker",
            ["rm", "-f", "afk-task-1"],
            { timeout: 10_000 },
        );
    });

    it("uses the configured image for the command", async () => {
        const runner = createSandboxCommandRunner({
            ...options,
            imageName: "project:1",
            env: {},
        });

        await runner.runCommand(["node", "--version"]);

        const runArgs = mockedChildProcess.mock.calls[1]?.[1] ?? [];

        expect(runArgs).toContain("project:1");
        expect(runArgs).not.toContain(DEFAULT_IMAGE);
    });

    it("detects a resource limit kill for the command", async () => {
        mockedChildProcess
            .mockResolvedValueOnce(result())
            .mockResolvedValueOnce(result({ exitCode: 137 }))
            .mockResolvedValueOnce(
                result({
                    stdout: JSON.stringify({ OOMKilled: true, ExitCode: 137 }),
                }),
            )
            .mockResolvedValueOnce(result());

        const runner = createSandboxCommandRunner(options);
        const runResult = await runner.runCommand(["npm", "test"]);

        expect(runResult.resourceLimit).toEqual({
            kind: "memory",
            value: "2g",
            message:
                "sandbox exceeded its memory limit (2g); raise --memory to allow more",
        });
    });

    it("rejects an invalid task id before running Docker", () => {
        expect(() =>
            createSandboxCommandRunner({ ...options, taskId: "../escape" }),
        ).toThrow("Invalid task ID");
        expect(mockedChildProcess).not.toHaveBeenCalled();
    });

    it("honors a per-command timeout override", async () => {
        const runner = createSandboxCommandRunner({
            ...options,
            timeout: 600_000,
            env: {},
        });

        await runner.runCommand(["npm", "test"], { timeout: 120_000 });

        expect(mockedChildProcess.mock.calls[1]?.[2]).toEqual({
            timeout: 120_000,
            env: {},
        });
    });

    it("prepares the Sandbox image from the package directory context", async () => {
        mockedChildProcess
            .mockResolvedValueOnce(
                result({ exitCode: 1, stderr: "No such image" }),
            )
            .mockResolvedValueOnce(result());

        const runner = createSandboxCommandRunner(options);
        const hash = await dockerfileHash(DEFAULT_DOCKERFILE);

        await runner.prepareImage();

        expect(mockedChildProcess).toHaveBeenNthCalledWith(
            2,
            "docker",
            [
                "build",
                "-t",
                DEFAULT_IMAGE,
                "-f",
                DEFAULT_DOCKERFILE,
                "--label",
                `${BASE_IMAGE_LABEL}=${hash}`,
                path.dirname(DEFAULT_DOCKERFILE),
            ],
            { timeout: DEFAULT_BUILD_TIMEOUT },
        );
    });

    it("prepares a project image from the repository root context", async () => {
        const repo = await mkdtemp(join(tmpdir(), "afk-runner-project-"));

        try {
            await mkdir(join(repo, ".afk"), { recursive: true });
            const dockerfile = join(repo, ".afk", "Dockerfile");
            await writeFile(dockerfile, "FROM afk-agent:base\n");
            mockedChildProcess
                .mockResolvedValueOnce(
                    result({ exitCode: 1, stderr: "No such image" }),
                )
                .mockResolvedValueOnce(result());

            const runner = createSandboxCommandRunner({
                ...options,
                repoPath: repo,
                imageName: "afk-agent:project-abc",
                dockerfilePath: dockerfile,
            });

            await runner.prepareImage();

            expect(mockedChildProcess).toHaveBeenNthCalledWith(
                2,
                "docker",
                [
                    "build",
                    "-t",
                    "afk-agent:project-abc",
                    "-f",
                    dockerfile,
                    repo,
                ],
                { timeout: DEFAULT_BUILD_TIMEOUT },
            );
        } finally {
            await rm(repo, { recursive: true, force: true });
        }
    });
});

describe("prepareSandboxImage", () => {
    it("builds the Sandbox image with a content-hash label when it is missing", async () => {
        mockedChildProcess
            .mockResolvedValueOnce(
                result({ exitCode: 1, stderr: "No such image" }),
            )
            .mockResolvedValueOnce(result());

        const hash = await dockerfileHash(DEFAULT_DOCKERFILE);

        await prepareSandboxImage();

        expect(mockedChildProcess).toHaveBeenNthCalledWith(
            2,
            "docker",
            [
                "build",
                "-t",
                DEFAULT_IMAGE,
                "-f",
                DEFAULT_DOCKERFILE,
                "--label",
                `${BASE_IMAGE_LABEL}=${hash}`,
                path.dirname(DEFAULT_DOCKERFILE),
            ],
            { timeout: DEFAULT_BUILD_TIMEOUT },
        );
    });

    it("skips the build when the cached hash matches the Dockerfile", async () => {
        const hash = await dockerfileHash(DEFAULT_DOCKERFILE);
        mockedChildProcess.mockResolvedValueOnce(
            result({ stdout: JSON.stringify({ [BASE_IMAGE_LABEL]: hash }) }),
        );

        await prepareSandboxImage();

        expect(mockedChildProcess).toHaveBeenCalledTimes(1);
    });

    it("rebuilds the Sandbox image when the cached hash is stale", async () => {
        mockedChildProcess
            .mockResolvedValueOnce(
                result({
                    stdout: JSON.stringify({ [BASE_IMAGE_LABEL]: "stale" }),
                }),
            )
            .mockResolvedValueOnce(result());

        await prepareSandboxImage();

        expect(mockedChildProcess).toHaveBeenNthCalledWith(
            2,
            "docker",
            expect.arrayContaining(["build", "--label"]),
            expect.anything(),
        );
    });

    it("does not rebuild a non-Sandbox image that already exists", async () => {
        await prepareSandboxImage({
            imageName: "afk-agent:project-abc",
            dockerfilePath: "/repo/.afk/Dockerfile",
        });

        expect(mockedChildProcess).toHaveBeenCalledTimes(1);
        expect(mockedChildProcess).toHaveBeenCalledWith(
            "docker",
            ["image", "inspect", "afk-agent:project-abc"],
            expect.anything(),
        );
    });

    it("builds a project Dockerfile from the repository root context", async () => {
        const repo = await mkdtemp(join(tmpdir(), "afk-prepare-project-"));

        try {
            await mkdir(join(repo, ".afk"), { recursive: true });
            const dockerfile = join(repo, ".afk", "Dockerfile");
            await writeFile(dockerfile, "FROM afk-agent:base\n");
            mockedChildProcess
                .mockResolvedValueOnce(
                    result({ exitCode: 1, stderr: "No such image" }),
                )
                .mockResolvedValueOnce(result());

            await prepareSandboxImage({
                imageName: "afk-agent:project-abc",
                dockerfilePath: dockerfile,
                buildContext: repo,
            });

            expect(mockedChildProcess).toHaveBeenNthCalledWith(
                2,
                "docker",
                [
                    "build",
                    "-t",
                    "afk-agent:project-abc",
                    "-f",
                    dockerfile,
                    repo,
                ],
                { timeout: DEFAULT_BUILD_TIMEOUT },
            );
        } finally {
            await rm(repo, { recursive: true, force: true });
        }
    });

    it("reports the build timeout duration when the build times out", async () => {
        mockedChildProcess
            .mockResolvedValueOnce(
                result({ exitCode: 1, stderr: "No such image" }),
            )
            .mockResolvedValueOnce(
                result({
                    exitCode: null,
                    timedOut: true,
                    stderr: "slow network",
                }),
            );

        await expect(
            prepareSandboxImage({
                imageName: "custom:1",
                dockerfilePath: "/repo/Dockerfile",
                buildTimeout: 1_234,
            }),
        ).rejects.toThrow("timed out after 1234ms: slow network");
    });
});

describe("prepareSandboxImage project build ignore", () => {
    const dirs: string[] = [];

    async function makeProject(): Promise<{
        repo: string;
        dockerfile: string;
    }> {
        const repo = await mkdtemp(join(tmpdir(), "afk-ignore-"));
        dirs.push(repo);
        await mkdir(join(repo, ".afk"), { recursive: true });
        const dockerfile = join(repo, ".afk", "Dockerfile");
        await writeFile(dockerfile, "FROM afk-agent:base\n");
        return { repo, dockerfile };
    }

    function mockBuild(): void {
        mockedChildProcess
            .mockResolvedValueOnce(
                result({ exitCode: 1, stderr: "No such image" }),
            )
            .mockResolvedValueOnce(result());
    }

    afterEach(async () => {
        await Promise.all(
            dirs
                .splice(0)
                .map((dir) => rm(dir, { recursive: true, force: true })),
        );
    });

    it("excludes .afk/ from the project build context", async () => {
        const { repo, dockerfile } = await makeProject();
        mockBuild();

        await prepareSandboxImage({
            imageName: "afk-agent:project-abc",
            dockerfilePath: dockerfile,
            buildContext: repo,
        });

        await expect(
            readFile(`${dockerfile}.dockerignore`, "utf8"),
        ).resolves.toBe(".afk/\n");
    });

    it("preserves the repository .dockerignore in the per-Dockerfile ignore file", async () => {
        const { repo, dockerfile } = await makeProject();
        await writeFile(join(repo, ".dockerignore"), "node_modules\n.git\n");
        mockBuild();

        await prepareSandboxImage({
            imageName: "afk-agent:project-abc",
            dockerfilePath: dockerfile,
            buildContext: repo,
        });

        await expect(
            readFile(`${dockerfile}.dockerignore`, "utf8"),
        ).resolves.toBe("node_modules\n.git\n.afk/\n");

        const noNewline = await makeProject();
        await writeFile(join(noNewline.repo, ".dockerignore"), "node_modules");
        mockBuild();

        await prepareSandboxImage({
            imageName: "afk-agent:project-abc",
            dockerfilePath: noNewline.dockerfile,
            buildContext: noNewline.repo,
        });

        await expect(
            readFile(`${noNewline.dockerfile}.dockerignore`, "utf8"),
        ).resolves.toBe("node_modules\n.afk/\n");
    });

    it("writes no per-Dockerfile ignore file when the root .dockerignore already excludes .afk/", async () => {
        const { repo, dockerfile } = await makeProject();
        await writeFile(join(repo, ".dockerignore"), "node_modules\n.afk/\n");
        mockBuild();

        await prepareSandboxImage({
            imageName: "afk-agent:project-abc",
            dockerfilePath: dockerfile,
            buildContext: repo,
        });

        await expect(access(`${dockerfile}.dockerignore`)).rejects.toThrow(
            /ENOENT/,
        );

        const bare = await makeProject();
        await writeFile(join(bare.repo, ".dockerignore"), "  .afk  \n");
        mockBuild();

        await prepareSandboxImage({
            imageName: "afk-agent:project-abc",
            dockerfilePath: bare.dockerfile,
            buildContext: bare.repo,
        });

        await expect(access(`${bare.dockerfile}.dockerignore`)).rejects.toThrow(
            /ENOENT/,
        );
    });

    it("does not rewrite an unchanged per-Dockerfile ignore file", async () => {
        const { repo, dockerfile } = await makeProject();
        mockBuild();

        await prepareSandboxImage({
            imageName: "afk-agent:project-abc",
            dockerfilePath: dockerfile,
            buildContext: repo,
        });

        const ignorePath = `${dockerfile}.dockerignore`;
        const old = new Date("2020-01-01T00:00:00Z");
        await utimes(ignorePath, old, old);
        mockBuild();

        await prepareSandboxImage({
            imageName: "afk-agent:project-abc",
            dockerfilePath: dockerfile,
            buildContext: repo,
        });

        const stats = await stat(ignorePath);
        expect(stats.mtimeMs).toBe(old.getTime());
    });

    it("preserves existing per-Dockerfile exclusions when adding .afk/", async () => {
        const { repo, dockerfile } = await makeProject();
        await writeFile(join(repo, ".dockerignore"), "node_modules\n");
        await writeFile(`${dockerfile}.dockerignore`, ".env\nsecrets/\n");
        mockBuild();

        await prepareSandboxImage({
            imageName: "afk-agent:project-abc",
            dockerfilePath: dockerfile,
            buildContext: repo,
        });

        const ignorePath = `${dockerfile}.dockerignore`;

        await expect(readFile(ignorePath, "utf8")).resolves.toBe(
            "node_modules\n.env\nsecrets/\n.afk/\n",
        );

        const old = new Date("2020-01-01T00:00:00Z");
        await utimes(ignorePath, old, old);
        mockBuild();

        await prepareSandboxImage({
            imageName: "afk-agent:project-abc",
            dockerfilePath: dockerfile,
            buildContext: repo,
        });

        const stats = await stat(ignorePath);
        expect(stats.mtimeMs).toBe(old.getTime());
    });

    it("refuses to write through a symlinked per-Dockerfile ignore file", async () => {
        const { repo, dockerfile } = await makeProject();
        const outside = await mkdtemp(join(tmpdir(), "afk-ignore-target-"));
        dirs.push(outside);
        const target = join(outside, "host-file");
        await writeFile(target, "host content\n");
        await symlink(target, `${dockerfile}.dockerignore`);
        mockBuild();

        await expect(
            prepareSandboxImage({
                imageName: "afk-agent:project-abc",
                dockerfilePath: dockerfile,
                buildContext: repo,
            }),
        ).rejects.toThrow(/symlink/);

        await expect(readFile(target, "utf8")).resolves.toBe("host content\n");
    });

    it("refuses to read a symlinked root .dockerignore", async () => {
        const { repo, dockerfile } = await makeProject();
        const outside = await mkdtemp(join(tmpdir(), "afk-ignore-root-"));
        dirs.push(outside);
        const target = join(outside, "host-file");
        await writeFile(target, ".env\n");
        await symlink(target, join(repo, ".dockerignore"));
        mockBuild();

        await expect(
            prepareSandboxImage({
                imageName: "afk-agent:project-abc",
                dockerfilePath: dockerfile,
                buildContext: repo,
            }),
        ).rejects.toThrow(/symlink/);

        await expect(access(`${dockerfile}.dockerignore`)).rejects.toThrow(
            /ENOENT/,
        );
    });

    it("writes no per-Dockerfile ignore file for the Sandbox image", async () => {
        mockBuild();

        await prepareSandboxImage();

        await expect(
            access(`${DEFAULT_DOCKERFILE}.dockerignore`),
        ).rejects.toThrow(/ENOENT/);
    });
});

describe("projectImageName", () => {
    const dirs: string[] = [];

    async function makeDockerfile(content: string): Promise<string> {
        const dir = await mkdtemp(join(tmpdir(), "afk-project-"));
        dirs.push(dir);
        const file = join(dir, "Dockerfile");
        await writeFile(file, content);
        return file;
    }

    afterEach(async () => {
        await Promise.all(
            dirs
                .splice(0)
                .map((dir) => rm(dir, { recursive: true, force: true })),
        );
    });

    it("tags the Project image with a hash of the Dockerfile content", async () => {
        const file = await makeDockerfile("FROM afk-agent:base\n");

        await expect(projectImageName(file)).resolves.toBe(
            "afk-agent:project-f9e16c444785",
        );
    });

    it("reuses the tag for unchanged content and rebuilds when it changes", async () => {
        const file = await makeDockerfile("FROM afk-agent:base\n");
        const first = await projectImageName(file);

        await writeFile(file, "FROM afk-agent:base\n");
        await expect(projectImageName(file)).resolves.toBe(first);

        await writeFile(file, "FROM afk-agent:base\nRUN echo hi\n");
        await expect(projectImageName(file)).resolves.toBe(
            "afk-agent:project-19c058f3dfa0",
        );
    });
});
