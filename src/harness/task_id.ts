import { deriveTaskId, type GitHubIssue } from "../github/fetch_issues.js";
import { findRunForIssue } from "./run_record.js";

export type ResolveTaskIdInput = {
    repoPath: string;
    issue: GitHubIssue;
    backgroundChild: boolean;
    envTaskId: string | undefined;
};

export async function resolveTaskId({
    repoPath,
    issue,
    backgroundChild,
    envTaskId,
}: ResolveTaskIdInput): Promise<string> {
    if (backgroundChild && envTaskId !== undefined) {
        return envTaskId;
    }

    const existing = await findRunForIssue(repoPath, issue.number);

    return existing?.taskId ?? deriveTaskId(issue);
}
