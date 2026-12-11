// clonefile refuses to fall back to a physical copy. Each directory clone is
// atomic on APFS and keeps writes in the two worktrees independent.
#include <sys/clonefile.h>
#include <stdio.h>

int main(int argc, char **argv) {
  if (argc < 3 || argc % 2 == 0) return 2;
  for (int index = 1; index < argc; index += 2) {
    if (clonefile(argv[index], argv[index + 1], CLONE_NOFOLLOW) != 0) return 1;
    puts("cloned");
    fflush(stdout);
  }
  return 0;
}
