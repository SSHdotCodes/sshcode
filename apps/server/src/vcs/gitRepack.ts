/**
 * What `git worktree add` says when another Git command repacked the repository under it: the pack
 * it had just looked up is gone, though everything in it is in the new one. Git takes the folder
 * away again and has run no hook by then, and a second run finds the new pack.
 */
export const STOPPED_AT_REPACK = /fatal: unable to read tree \([0-9a-f]{40,64}\)\s*$/;
