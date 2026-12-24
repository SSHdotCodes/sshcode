import type { ComponentPropsWithRef } from "react";

/** A small grey word beside a model's name, such as Preview or Auto. It never carries state. */
export function QuietTag(props: Omit<ComponentPropsWithRef<"span">, "className">) {
  return (
    <span
      {...props}
      className="inline-flex h-4 shrink-0 items-center rounded-sm border border-border px-1 text-3xs font-medium leading-none text-muted-foreground"
    />
  );
}
