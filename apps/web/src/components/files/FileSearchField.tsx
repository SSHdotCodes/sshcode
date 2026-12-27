import { InputGroup, InputGroupInput } from "~/components/ui/input-group";

export function FileSearchField(props: {
  ariaLabel: string;
  name: string;
  onBlur?: () => void;
  onClose: () => void;
  onOpen: () => void;
  onStep: (direction: 1 | -1) => void;
  onValueChange: (value: string) => void;
  value: string;
}) {
  return (
    <InputGroup variant="ghost" className="h-7 min-w-0 flex-1">
      <InputGroupInput
        type="search"
        name={props.name}
        size="sm"
        value={props.value}
        aria-label={props.ariaLabel}
        placeholder="Search files"
        spellCheck={false}
        onBlur={props.onBlur}
        onChange={(event) => props.onValueChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Escape") {
            if (props.value) {
              event.stopPropagation();
              event.preventDefault();
            }
            props.onClose();
            event.currentTarget.blur();
          } else if (props.value && event.key === "Enter") {
            event.preventDefault();
            props.onOpen();
          } else if (props.value && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            props.onStep(event.key === "ArrowDown" ? 1 : -1);
          }
        }}
      />
    </InputGroup>
  );
}
