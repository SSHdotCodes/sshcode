/* oxlint-disable react/no-array-index-key -- Table rows and columns have stable positions and may contain identical values. */
import { parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";
import { memo, useMemo } from "react";

import { useKeptScrollTop } from "~/hooks/useKeptScrollTop";
import { useKeptState } from "~/hooks/useKeptState";

import { FileSurfaceNotice } from "./fileSurfaceChrome";

/** With many more drawn, coming back to the tab would take a second. */
const MAX_ROWS = 5_000;
/** Rows are drawn in groups as somebody scrolls. An even number, for the stripes. */
const ROWS_IN_GROUP = 100;
/** How close to the last drawn row the next group is drawn. */
const DRAW_AHEAD_PX = 2_000;

const TableRows = memo(function TableRows(props: {
  readonly rows: ReadonlyArray<ReadonlyArray<string>>;
}) {
  return (
    <tbody>
      {props.rows.map((row, rowIndex) => (
        <tr key={rowIndex} className="even:bg-muted/30">
          {row.map((cell, columnIndex) => (
            <td
              key={columnIndex}
              className="max-w-80 border-b border-border/60 px-3 py-1.5 align-top whitespace-pre-wrap break-words tabular-nums"
            >
              {cell}
            </td>
          ))}
        </tr>
      ))}
    </tbody>
  );
});

/** A bounded, readable table for CSV and TSV text; the source view keeps every byte. */
export function DelimitedTablePreview(props: {
  readonly name: string;
  readonly text: string;
  readonly delimiter: "," | "\t";
  readonly placeKey: string | null;
}) {
  const keptScrollTop = useKeptScrollTop(props.placeKey);
  const { header, groups, truncated } = useMemo(() => {
    const table = parseDelimitedPreview(props.text, props.delimiter, MAX_ROWS);
    const groups: string[][][] = [];
    for (let row = 1; row < table.rows.length; row += ROWS_IN_GROUP)
      groups.push(table.rows.slice(row, row + ROWS_IN_GROUP));
    return { header: table.rows[0], groups, truncated: table.truncated };
  }, [props.text, props.delimiter]);
  // Kept like the scroll position, which needs the rows it was left at.
  const [drawn, setDrawn] = useKeptState(`table-rows:${props.placeKey}`, 2);
  const drawMore = ({ scrollHeight, scrollTop, clientHeight }: HTMLElement) => {
    if (drawn < groups.length && scrollHeight - scrollTop - clientHeight < DRAW_AHEAD_PX)
      setDrawn(drawn + 1);
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {truncated ? (
        <FileSurfaceNotice>
          Not everything fits in this table. Switch to source for the rest.
        </FileSurfaceNotice>
      ) : null}
      <div
        ref={keptScrollTop}
        className="min-h-0 flex-1 overflow-auto"
        onScroll={(event) => drawMore(event.currentTarget)}
      >
        <table
          className="min-w-full border-separate border-spacing-0 text-xs"
          aria-label={props.name}
        >
          {header ? (
            <thead className="sticky top-0 z-10">
              <tr>
                {header.map((cell, columnIndex) => (
                  <th
                    key={columnIndex}
                    scope="col"
                    className="max-w-80 border-b border-border bg-muted/60 px-3 py-1.5 text-left align-bottom font-medium whitespace-pre-wrap break-words backdrop-blur"
                  >
                    {cell}
                  </th>
                ))}
              </tr>
            </thead>
          ) : null}
          {groups.slice(0, drawn).map((rows, index) => (
            <TableRows key={index} rows={rows} />
          ))}
        </table>
      </div>
    </div>
  );
}
