import path from "node:path";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { readRepoFile, writeRepoFile } from "../repo-file.js";
import { taskWorktreePath } from "../worktree/manager.js";
import {
    ChildProcess,
    type ProcessResult,
    type ResourceLimit,
} from "../process.js";

export const DEFAULT_IMAGE = "afk-agent:base";
export const DEFAULT_DOCKERFILE = fileURLToPath(
    new URL("../../Dockerfile", import.meta.url),
);
export const DEFAULT_TIMEOUT = 10 * 60 * 1000;
export const DEFAULT_BUILD_TIMEOUT = 30 * 60 * 1000;
export const DEFAULT_MEMORY = "2g";
export const DEFAULT_CPUS = "2";
export const DEFAULT_PIDS_LIMIT = "512";

const MEMORY_PATTERN = /^\d+(\.\d+)?[bkmg]?$/i;
const CPUS_PATTERN = /^\d+(\.\d+)?$/;
const PIDS_PATTERN = /^[1-9]\d*$/;
const PIDS_STDERR_PATTERN =
    /pids|fork:|resource temporarily unavailable|can't create new thread|pthread_create/i;

const CLEANUP_TIMEOUT = 10_000;
const PROVIDER_KEY_ENV = [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    "GEMINI_API_KEY",
    "XAI_API_KEY",
];
const GIT_ENV = [
    "GIT_AUTHOR_NAME=afk-agent",
    "GIT_AUTHOR_EMAIL=afk-agent@localhost",
    "GIT_COMMITTER_NAME=afk-agent",
    "GIT_COMMITTER_EMAIL=afk-agent@localhost",
    "GIT_CONFIG_COUNT=1",
    "GIT_CONFIG_KEY_0=safe.directory",
    "GIT_CONFIG_VALUE_0=*",
];

export function sandboxRunUser(): string {
    const uid = process.getuid?.();
    const gid = process.getgid?.();

    return uid === undefined || gid === undefined ? "node" : `${uid}:${gid}`;
}

export function parseMemoryLimit(value: string): string {
    const normalized = value.trim();

    if (
        !MEMORY_PATTERN.test(normalized) ||
        !(Number.parseFloat(normalized) > 0)
    ) {
        throw new Error(
            "Memory must be a positive number with an optional b, k, m, or g unit.",
        );
    }

    return normalized;
}

export function parseCpusLimit(value: string): string {
    const normalized = value.trim();

    if (!CPUS_PATTERN.test(normalized) || !(Number(normalized) > 0)) {
        throw new Error("CPUs must be a positive number.");
    }

    return normalized;
}

export function parsePidsLimit(value: string): string {
    const normalized = value.trim();

    if (!PIDS_PATTERN.test(normalized)) {
        throw new Error("PIDs limit must be a positive integer.");
    }

    return normalized;
}

export type PrepareImageOptions = {
    imageName?: string;
    dockerfilePath?: string;
    buildContext?: string;
    timeout?: number;
    buildTimeout?: number;
};

export type SandboxCommandRunnerOptions = PrepareImageOptions & {
    repoPath: string;
    taskId: string;
    issueId: string;
    memory?: string;
    cpus?: string;
    pidsLimit?: string;
    build?: boolean;
    env?: NodeJS.ProcessEnv;
};

export type SandboxCommandRunner = {
    prepareImage: () => Promise<void>;
    runCommand: (
        command: string[],
        options?: { timeout?: number },
    ) => Promise<ProcessResult>;
};

export function sandboxContainerName(taskId: string): string {
    return `afk-${taskId}`;
}

type ContainerState = {
    OOMKilled?: boolean;
    ExitCode?: number;
};

async function inspectContainerState(
    containerName: string,
): Promise<ContainerState | null> {
    const result = await ChildProcess("docker", [
        "inspect",
        "--format",
        "{{json .State}}",
        containerName,
    ]);

    if (result.exitCode !== 0) {
        return null;
    }

    try {
        return JSON.parse(result.stdout) as ContainerState;
    } catch {
        return null;
    }
}

async function detectResourceLimit(
    containerName: string,
    result: ProcessResult,
    limits: { memory: string; pidsLimit: string },
): Promise<ResourceLimit | null> {
    const state = await inspectContainerState(containerName);

    if (state?.OOMKilled === true) {
        return {
            kind: "memory",
            value: limits.memory,
            message: `sandbox exceeded its memory limit (${limits.memory}); raise --memory to allow more`,
        };
    }

    if (PIDS_STDERR_PATTERN.test(result.stderr)) {
        return {
            kind: "pids",
            value: limits.pidsLimit,
            message: `sandbox exceeded its process limit (${limits.pidsLimit}); raise --pids-limit to allow more`,
        };
    }

    return null;
}

export async function prepareSandboxImage(
    options: PrepareImageOptions = {},
): Promise<void> {
    const imageName = options.imageName ?? DEFAULT_IMAGE;
    const dockerfilePath = options.dockerfilePath ?? DEFAULT_DOCKERFILE;
    const timeout = options.timeout ?? DEFAULT_TIMEOUT;
    const buildTimeout = options.buildTimeout ?? DEFAULT_BUILD_TIMEOUT;
    const buildContext = options.buildContext ?? path.dirname(dockerfilePath);
    const tracksDockerfile =
        imageName === DEFAULT_IMAGE && dockerfilePath === DEFAULT_DOCKERFILE;
    const contentHash = tracksDockerfile
        ? await dockerfileHash(dockerfilePath)
        : null;

    const inspected = await ChildProcess(
        "docker",
        tracksDockerfile
            ? [
                  "image",
                  "inspect",
                  "--format",
                  "{{json .Config.Labels}}",
                  imageName,
              ]
            : ["image", "inspect", imageName],
        { timeout },
    );

    if (inspected.exitCode === 0) {
        if (!tracksDockerfile) {
            return;
        }

        if (imageLabel(inspected.stdout, BASE_IMAGE_LABEL) === contentHash) {
            return;
        }
    } else {
        if (inspected.timedOut) {
            throw new Error(
                `Docker image inspection timed out: ${inspected.stderr}`,
            );
        }

        if (!inspected.stderr.includes("No such image")) {
            throw new Error(
                `Docker image inspection failed: ${inspected.stderr}`,
            );
        }
    }

    if (
        options.buildContext !== undefined &&
        options.buildContext !== path.dirname(dockerfilePath)
    ) {
        await ensureProjectBuildIgnore(dockerfilePath, options.buildContext);
    }

    const buildArgs = ["build", "-t", imageName, "-f", dockerfilePath];

    if (contentHash !== null) {
        buildArgs.push("--label", `${BASE_IMAGE_LABEL}=${contentHash}`);
    }

    buildArgs.push(buildContext);

    const build = await ChildProcess("docker", buildArgs, {
        timeout: buildTimeout,
    });

    if (build.timedOut) {
        throw new Error(
            `Docker image build timed out after ${buildTimeout}ms${build.stderr ? `: ${build.stderr}` : ""}`,
        );
    }

    if (build.exitCode !== 0) {
        throw new Error(`Docker image build failed: ${build.stderr}`);
    }
}

async function ensureProjectBuildIgnore(
    dockerfilePath: string,
    buildContext: string,
): Promise<void> {
    let rootContent = "";

    try {
        rootContent = await readRepoFile(
            path.join(buildContext, ".dockerignore"),
        );
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
        }
    }

    const alreadyExcluded = rootContent
        .split("\n")
        .some((line) => line.trim() === ".afk/" || line.trim() === ".afk");

    if (alreadyExcluded) {
        return;
    }

    const ignorePath = `${dockerfilePath}.dockerignore`;

    let existing: string | null = null;

    try {
        existing = await readRepoFile(ignorePath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
        }
    }

    const seen = new Set(rootContent.split("\n").map((line) => line.trim()));
    const extra: string[] = [];

    for (const line of (existing ?? "").split("\n")) {
        const trimmed = line.trim();

        if (trimmed !== "" && !seen.has(trimmed)) {
            seen.add(trimmed);
            extra.push(line);
        }
    }

    if (!seen.has(".afk/") && !seen.has(".afk")) {
        extra.push(".afk/");
    }

    const separator =
        rootContent.length === 0 || rootContent.endsWith("\n") ? "" : "\n";
    const addition = extra.length > 0 ? `${extra.join("\n")}\n` : "";
    const desired = `${rootContent}${separator}${addition}`;

    if (existing !== desired) {
        await writeRepoFile(ignorePath, desired);
    }
}

export const BASE_IMAGE_LABEL = "afk.base.dockerfile-hash";

export async function dockerfileHash(dockerfilePath: string): Promise<string> {
    const content = await readFile(dockerfilePath);

    return createHash("sha256").update(content).digest("hex").slice(0, 12);
}

function imageLabel(stdout: string, label: string): string | undefined {
    try {
        const labels = JSON.parse(stdout) as Record<string, string> | null;

        return labels?.[label];
    } catch {
        return undefined;
    }
}

export async function projectImageName(
    dockerfilePath: string,
): Promise<string> {
    const content = await readFile(dockerfilePath);
    const hash = createHash("sha256")
        .update(content)
        .digest("hex")
        .slice(0, 12);

    return `afk-agent:project-${hash}`;
}

export function createSandboxCommandRunner(
    options: SandboxCommandRunnerOptions,
): SandboxCommandRunner {
    if (!/^[a-zA-Z0-9_-]+$/.test(options.taskId)) {
        throw new Error("Invalid task ID");
    }

    if (!options.issueId.trim() || /[\r\n\0]/.test(options.issueId)) {
        throw new Error("Invalid issue ID");
    }

    const repoPath = path.resolve(options.repoPath);

    const worktreePath = taskWorktreePath(repoPath, options.taskId);

    const gitDir = path.resolve(repoPath, ".git");
    const imageName = options.imageName ?? DEFAULT_IMAGE;
    const buildImage = options.build ?? true;

    const dockerfilePath = options.dockerfilePath ?? DEFAULT_DOCKERFILE;

    const timeout = options.timeout ?? DEFAULT_TIMEOUT;
    const memory = parseMemoryLimit(options.memory ?? DEFAULT_MEMORY);
    const cpus = parseCpusLimit(options.cpus ?? DEFAULT_CPUS);
    const pidsLimit = parsePidsLimit(options.pidsLimit ?? DEFAULT_PIDS_LIMIT);
    const containerName = sandboxContainerName(options.taskId);
    const env = options.env ?? process.env;
    const providerEnv = PROVIDER_KEY_ENV.filter(
        (key) => env[key] !== undefined,
    ).flatMap((key) => ["-e", key]);

    async function removeContainer(): Promise<void> {
        const result = await ChildProcess(
            "docker",
            ["rm", "-f", containerName],
            { timeout: CLEANUP_TIMEOUT },
        );

        if (
            result.exitCode !== 0 &&
            !result.stderr.includes("No such container")
        ) {
            throw new Error(
                `Docker container removal failed: ${result.stderr}`,
            );
        }
    }

    async function prepareImage(): Promise<void> {
        if (!buildImage) {
            return;
        }

        await prepareSandboxImage({
            imageName,
            dockerfilePath,
            ...(options.dockerfilePath !== undefined
                ? { buildContext: repoPath }
                : {}),
            ...(options.buildTimeout !== undefined
                ? { buildTimeout: options.buildTimeout }
                : {}),
        });
    }

    function containerArgs(command: string[]): string[] {
        return [
            "run",
            "--name",
            containerName,
            "--memory",
            memory,
            "--cpus",
            cpus,
            "--pids-limit",
            pidsLimit,
            "--user",
            sandboxRunUser(),
            "-e",
            "HOME=/tmp",
            "-w",
            worktreePath,
            "-v",
            `${worktreePath}:${worktreePath}`,
            "-v",
            `${gitDir}:${gitDir}`,
            "-e",
            `AFK_TASK_ID=${options.taskId}`,
            "-e",
            `AFK_ISSUE_ID=${options.issueId}`,
            ...GIT_ENV.flatMap((value) => ["-e", value]),
            ...providerEnv,
            imageName,
            ...command,
        ];
    }

    async function runCommand(
        command: string[],
        runOptions: { timeout?: number } = {},
    ): Promise<ProcessResult> {
        await removeContainer();

        let result: ProcessResult | undefined;
        let executionError: unknown;
        let cleanupError: unknown;

        try {
            const runResult = await ChildProcess(
                "docker",
                containerArgs(command),
                { timeout: runOptions.timeout ?? timeout, env },
            );

            if (runResult.exitCode !== 0) {
                const resourceLimit = await detectResourceLimit(
                    containerName,
                    runResult,
                    { memory, pidsLimit },
                );

                result =
                    resourceLimit === null
                        ? runResult
                        : { ...runResult, resourceLimit };
            } else {
                result = runResult;
            }
        } catch (error) {
            executionError = error;
        } finally {
            try {
                await removeContainer();
            } catch (error) {
                cleanupError = error;
            }
        }

        if (executionError !== undefined) {
            throw executionError;
        }

        if (cleanupError !== undefined) {
            throw cleanupError;
        }

        return result!;
    }

    return {
        prepareImage,
        runCommand,
    };
}
