import {
  type ChangeEvent,
  type KeyboardEvent,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

/**
 * Buffer text input locally so keystrokes don't cause a settings-wide
 * re-render (and optionally a server RPC round-trip) on every character.
 * `onCommit` fires on blur, on Enter and when the field goes away.
 *
 * The field follows the upstream `value` until something is typed. From then
 * on an external push (e.g. an optimistic settings update from the user's own
 * commit, or a reset to defaults) doesn't clobber the edit, and an edit is the
 * only thing that is committed: a field that only had the focus must not put
 * its older value back over what another window saved meanwhile.
 *
 * Returns a bag of props that should be spread onto an `<Input>`:
 *
 *   const bag = useCommitOnBlur(instance.displayName ?? "", (next) => {...});
 *   <Input {...bag} placeholder="e.g. Work" />
 */
export function useCommitOnBlur<
  Element extends HTMLInputElement | HTMLTextAreaElement = HTMLInputElement,
>(value: string, onCommit: (next: string) => void) {
  const [draft, setDraft] = useState<string | null>(null);
  const typedRef = useRef<string | null>(null);
  const saveTyped = useEffectEvent(() => {
    const next = typedRef.current;
    typedRef.current = null;
    if (next !== null && next !== value) onCommit(next);
  });
  // No blur reaches a field that goes away with its page, as the shortcut for Back makes it do.
  useEffect(() => () => saveTyped(), []);

  return {
    value: draft ?? value,
    onChange: (event: ChangeEvent<Element>) => {
      typedRef.current = event.target.value;
      setDraft(event.target.value);
    },
    onBlur: () => {
      typedRef.current = null;
      setDraft(null);
      if (draft !== null && draft !== value) {
        onCommit(draft);
      }
    },
    onKeyDown: (event: KeyboardEvent<Element>) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter") {
        event.preventDefault();
        event.currentTarget.blur();
      }
    },
  };
}
