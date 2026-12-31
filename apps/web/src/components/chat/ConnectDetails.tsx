import type { connectDetails } from "@t3tools/client-runtime/secret-request";

import { cn } from "~/lib/utils";

/** What a request for a saved key fixes, folded away under the question it belongs to. */
export function ConnectDetails(props: {
  readonly rows: ReturnType<typeof connectDetails>;
  /** Unfolded from the start, where the owner already asked to see it. */
  readonly open?: boolean;
}) {
  return (
    <details className="text-sm" open={props.open}>
      <summary className="w-fit cursor-pointer text-xs text-muted-foreground hover:text-foreground">
        Details
      </summary>
      <dl className="mt-2 divide-y divide-border/60 rounded-lg border border-border/60">
        {props.rows.map((row) => (
          <div key={row.id} className="px-3 py-2 text-xs">
            <dt className="text-muted-foreground">{row.label}</dt>
            <dd className={cn("mt-0.5 whitespace-pre-wrap wrap-anywhere", row.code && "font-mono")}>
              {row.detail}
            </dd>
          </div>
        ))}
      </dl>
    </details>
  );
}
