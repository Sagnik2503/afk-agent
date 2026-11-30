import path from "node:path";
import { readRepoFile, writeRepoFile } from "./repo-file.js";

export async function ensureGitignoreEntry(
    repoPath: string,
    entry: string,
): Promise<void> {
    const filePath = path.join(repoPath, ".gitignore");

    let content: string;

    try {
        content = await readRepoFile(filePath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
        }
        content = "";
    }

    const normalized = entry.replace(/\/$/, "");
    const present = content
        .split("\n")
        .some((line) => line.trim() === entry || line.trim() === normalized);

    if (present) {
        return;
    }

    const separator =
        content.length === 0 || content.endsWith("\n") ? "" : "\n";

    await writeRepoFile(filePath, `${content}${separator}${entry}\n`);
}
