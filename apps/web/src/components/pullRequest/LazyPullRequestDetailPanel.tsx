import { lazyWithPreload } from "../../lib/lazyWithPreload";
import { PullRequestDetailGhost } from "./PullRequestGhosts";

/** Loads in the full-size surface the panel already uses while its data loads. */
export const PullRequestDetailPanel = lazyWithPreload(
  () => import("./PullRequestDetailPanel").then((module) => module.PullRequestDetailPanel),
  () => <PullRequestDetailGhost />,
);
