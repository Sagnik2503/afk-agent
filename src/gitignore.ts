import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export async function ensureGitignoreEntry(
    repoPath: string,
    entry: string,
): Promise<void> {
    const filePath = path.join(repoPath, ".gitignore");

    let content: string;

    try {
        content = await readFile(filePath, "utf8");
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

    await writeFile(filePath, `${content}${separator}${entry}\n`);
}
