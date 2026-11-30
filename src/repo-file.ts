import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";

async function openRepoFile(
    filePath: string,
    flags: number,
): Promise<FileHandle> {
    try {
        return await open(filePath, flags | constants.O_NOFOLLOW);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ELOOP") {
            throw new Error(
                `Refusing to follow symlink at ${filePath}; replace it with a regular file inside the repository.`,
                { cause: error },
            );
        }
        throw error;
    }
}

export async function readRepoFile(filePath: string): Promise<string> {
    const handle = await openRepoFile(filePath, constants.O_RDONLY);

    try {
        return await handle.readFile("utf8");
    } finally {
        await handle.close();
    }
}

export async function writeRepoFile(
    filePath: string,
    content: string,
): Promise<void> {
    const handle = await openRepoFile(
        filePath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC,
    );

    try {
        await handle.writeFile(content);
    } finally {
        await handle.close();
    }
}
