/**
 * Puts the icons that several files share into one file. Left alone, each of them becomes a file
 * of some 300 bytes, and a window start asks for dozens of those one by one.
 */
export const iconChunk = {
  name: "icons",
  test: /[\\/]lucide-react[\\/]dist[\\/]esm[\\/]/,
  minShareCount: 2,
};
