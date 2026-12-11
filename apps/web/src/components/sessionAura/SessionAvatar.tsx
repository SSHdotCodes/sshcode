import { memo } from "react";

/**
 * A chat's profile picture: its own image (a project logo found in its folder, or one the
 * user uploaded). Chats without one show no picture at all; nothing is made up for them.
 */
export const SessionAvatar = memo(function SessionAvatar({
  picture,
  size,
  className,
}: {
  readonly picture: string;
  readonly size: number;
  readonly className?: string;
}) {
  return (
    <span
      aria-hidden
      data-session-avatar=""
      className={className}
      style={{ width: size, height: size }}
    >
      <img
        key={picture}
        alt=""
        src={picture}
        draggable={false}
        onLoad={({ currentTarget: image }) => {
          const { naturalWidth: w, naturalHeight: h } = image;
          image.toggleAttribute("data-wordmark", Math.max(w, h) > 1.3 * Math.min(w, h));
        }}
      />
    </span>
  );
});
