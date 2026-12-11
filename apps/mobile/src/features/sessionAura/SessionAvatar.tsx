import { Image } from "expo-image";
import { memo, useState } from "react";
import { StyleSheet, View } from "react-native";

/**
 * A chat's profile picture: its own image (a project logo found in its folder, or one the user
 * uploaded). Chats without one show their painting instead. The web's SessionAvatar.
 */
export const SessionAvatar = memo(function SessionAvatar({
  picture,
  size,
  dark,
}: {
  readonly picture: string;
  readonly size: number;
  readonly dark: boolean;
}) {
  const [wordmark, setWordmark] = useState<string | null>(null);
  const inset = wordmark === picture ? size * 0.06 : 0;
  return (
    <View
      accessible={false}
      style={[
        styles.tile,
        dark ? styles.dark : styles.light,
        inset > 0 && { backgroundColor: "#677384" },
        { width: size, height: size, borderRadius: size * 0.28 },
      ]}
    >
      <Image
        source={{ uri: picture }}
        recyclingKey={picture}
        style={[StyleSheet.absoluteFill, { top: inset, left: inset, right: inset, bottom: inset }]}
        contentFit="contain"
        onLoad={({ source: { width, height } }) =>
          setWordmark(Math.max(width, height) > 1.3 * Math.min(width, height) ? picture : null)
        }
        accessible={false}
      />
    </View>
  );
});

const styles = StyleSheet.create({
  tile: { overflow: "hidden", borderCurve: "continuous" },
  dark: {
    backgroundColor: "rgba(255, 255, 255, 0.04)",
    boxShadow: "inset 0 0 0 1px rgba(255, 255, 255, 0.1), 0 1px 3px rgba(0, 0, 0, 0.3)",
  },
  light: {
    backgroundColor: "rgba(0, 0, 0, 0.03)",
    boxShadow: "inset 0 0 0 1px rgba(0, 0, 0, 0.08), 0 1px 2px rgba(0, 0, 0, 0.08)",
  },
});
