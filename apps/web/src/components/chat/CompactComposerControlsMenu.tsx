import type { ProviderDriverKind, ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts";
import { runtimeModeEnforcementLabel } from "@t3tools/shared/runtimeModeEnforcement";
import { memo, type ReactNode } from "react";
import { EllipsisIcon } from "lucide-react";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator as MenuDivider,
  MenuTrigger,
} from "../ui/menu";
import { ComposerControl, ComposerControlIcon } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import { commonRuntimeModeNotice } from "./runtimeModeConfig";
import { useComposerMenuState } from "./useComposerMenuState";

export const CompactComposerControlsMenu = memo(function CompactComposerControlsMenu(props: {
  interactionMode: ProviderInteractionMode;
  runtimeMode: RuntimeMode;
  providerDriver: ProviderDriverKind;
  runtimeModeOptions: ReadonlyArray<{
    readonly mode: RuntimeMode;
    readonly label: string;
    readonly description?: string;
  }>;
  showInteractionModeToggle: boolean;
  showRuntimeMode?: boolean;
  hasNonDefaultState?: boolean;
  traitsMenuContent?: ReactNode;
  size?: "sm" | "xs";
  /**
   * The resting strip keeps this menu mounted out of flow while every block
   * fits inline. Its portaled popup would outlive that transition, so an
   * open menu closes when its trigger hides.
   */
  hidden?: boolean;
  onToggleInteractionMode: () => void;
  onRuntimeModeChange: (mode: RuntimeMode) => void;
}) {
  const composerFloatingLayerProps = useComposerMenuProps();
  const size = props.size ?? "sm";
  const [open, setOpen] = useComposerMenuState(props.hidden);
  const showRuntimeMode = props.showRuntimeMode ?? true;
  const notice = commonRuntimeModeNotice(props.providerDriver);

  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger
        render={
          <ComposerControl
            size={size}
            className="shrink-0"
            aria-label="More composer controls"
            data-composer-overflow-non-default={props.hasNonDefaultState ? "true" : undefined}
            data-composer-shortcut={
              props.traitsMenuContent ? "composer.mode composer.effort" : "composer.mode"
            }
          />
        }
      >
        <ComposerControlIcon icon={EllipsisIcon} size={size} />
        {props.hasNonDefaultState ? (
          <span
            aria-hidden="true"
            data-composer-overflow-dot="true"
            className="pointer-events-none absolute top-1 right-1 size-1.5 rounded-full bg-primary"
          />
        ) : null}
      </MenuTrigger>
      <MenuPopup align="start" {...composerFloatingLayerProps}>
        {props.traitsMenuContent ? (
          <>
            {props.traitsMenuContent}
            {props.showInteractionModeToggle || showRuntimeMode ? <MenuDivider /> : null}
          </>
        ) : null}
        {props.showInteractionModeToggle ? (
          <>
            <div className="px-2 py-1.5 font-medium text-muted-foreground text-xs">Mode</div>
            <MenuRadioGroup
              value={props.interactionMode}
              onValueChange={(value) => {
                if (!value || value === props.interactionMode) return;
                props.onToggleInteractionMode();
              }}
            >
              <MenuRadioItem value="default">Chat</MenuRadioItem>
              <MenuRadioItem value="plan">Plan</MenuRadioItem>
            </MenuRadioGroup>
            {showRuntimeMode ? <MenuDivider /> : null}
          </>
        ) : null}
        {showRuntimeMode ? (
          <>
            <div className="px-2 py-1.5 font-medium text-muted-foreground text-xs">
              Access{notice && <span aria-hidden> · {notice}</span>}
            </div>
            <MenuRadioGroup
              value={props.runtimeMode}
              onValueChange={(value) => {
                if (!value || value === props.runtimeMode) return;
                props.onRuntimeModeChange(value as RuntimeMode);
              }}
            >
              {props.runtimeModeOptions.map((option) => (
                <MenuRadioItem key={option.mode} value={option.mode}>
                  <span className="flex flex-col">
                    {option.label}
                    {option.description ? (
                      <span className="max-w-56 text-pretty text-muted-foreground text-xs">
                        {option.description}
                      </span>
                    ) : null}
                    <span
                      className={
                        notice ? "sr-only" : "max-w-56 text-pretty text-muted-foreground text-xs"
                      }
                    >
                      {runtimeModeEnforcementLabel(props.providerDriver, option.mode)}
                    </span>
                  </span>
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
});
