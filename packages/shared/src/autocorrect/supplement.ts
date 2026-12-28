// American English spellings missing from SymSpell's base dictionary,
// derived from SCOWL varcon.txt (level <= 50, Copyright 2000-2018 Kevin Atkinson,
// MIT-like permissive license; see apps/web/public/autocorrect/SCOWL-LICENSE).
// Frequencies are inherited from each word's British counterpart in SymSpell.
const SCOWL_US_ENGLISH_RAW = `
theater 34095301
favorite 24206461
catalog 21424300
labor 21288089
favorites 19713139
jewelry 17763741
chili 14372798
centers 13910645
analyzes 9976066
colors 8701943
harbor 7744494
modeling 6535752
traveling 6271787
traveler 5928308
canceled 5573318
aluminum 5178887
humor 4821851
offense 4775626
travelers 4311775
counseling 4167817
colored 3867584
mom 3764100
neighborhood 3616133
councilor 3537961
theaters 3518346
honors 3471334
neighbors 3378230
analyze 3294441
math 3231878
armor 2813708
offenses 2795612
catalogs 2639071
kilometers 2626210
acknowledgments 2605073
enrollment 2321704
traveled 2294125
analyzed 2166678
councilors 2027884
labeling 1928800
neighboring 1910742
specialty 1878029
endeavor 1863290
neighbor 1858872
sulfur 1852248
liters 1773654
behavioral 1713933
whiskey 1677493
centered 1607604
colorful 1563266
analyzing 1522577
orthopedic 1510178
fibers 1357736
rumors 1319120
whiz 1281900
behaviors 1221081
tumor 1194461
saber 1189329
honored 1174505
molding 1070332
practicing 1043343
cozy 1021452
laborer 952092
modeled 943298
jewelers 942988
rumor 940471
favors 935345
specter 908782
vapor 891492
eon 887034
louver 878086
molded 843811
pediatric 825984
marvelous 816789
neighborhoods 803588
plow 797262
coloring 794518
watercolor 777961
caliber 758866
anesthesia 757394
tumors 748269
fulfillment 742294
artifacts 739689
practiced 720812
parlor 719479
sabers 715329
miter 714477
totaling 713845
orthopedics 696128
canceling 684137
sulfate 675595
endeavors 674513
moms 671177
luster 653026
odor 648137
worshiped 638710
molds 630674
kilometer 628740
defenses 622425
analyzer 617269
counselors 614582
flavored 605932
specialties 605519
diarrhea 592800
armored 581611
scepter 553865
ruble 538678
amphitheater 537609
splendor 534238
worshiping 517494
laborers 509306
installment 503732
airplane 493334
fueled 491974
mustache 490460
leukemia 472992
moldings 461939
unrivaled 444018
skeptical 443760
pajamas 438435
harbors 429896
cataloging 427666
dialing 418855
gynecology 398882
worshipers 394587
pediatrics 393295
cataloged 392569
fiberglass 389884
snorkeling 377985
anesthetic 377846
enrollments 375459
favorably 373973
artifact 367334
totaled 364316
installments 364107
anemia 354533
vigor 335480
leveling 330541
signaled 323343
unfavorable 312640
grays 310921
fagot 310229
woolen 309955
skepticism 299191
ardor 297836
maneuver 297065
ocher 293192
hematology 290468
centimeters 284952
leveled 282471
fulfills 274518
savor 268503
modeler 268420
labors 262114
watercolors 261793
calking 255731
valor 252201
libelous 249180
somber 246150
calk 245944
airplanes 240645
savory 238344
chaperons 237955
sulfide 235774
willful 235573
endeavored 235327
favoring 234940
maneuvers 233531
tunneling 233360
analyzers 231311
glycerin 226682
rumored 226291
mollusks 225972
hemorrhage 223295
fecal 222700
armory 221465
marshaling 221456
omelet 221383
pretense 219902
fueling 219873
feces 219830
estrogen 214735
rigor 214573
arbor 212376
remodeling 210584
jeweler 207341
medalist 204958
naught 204395
hemoglobin 200421
refueling 196843
odors 196553
meager 196347
honoring 196007
whiskeys 190996
channeled 185268
plowing 184902
parlors 180471
laboring 179751
sepulcher 178819
edema 178570
willfully 178531
paralyzed 178491
enameled 174147
chilies 171508
plowed 170814
millimeters 164263
etiology 163514
salable 160195
anesthetics 157855
vapors 157676
colorless 154977
modelers 153768
sulfuric 152943
phony 148042
endeavoring 147669
jeweled 147190
channeling 146012
plowshares 145839
paneled 144959
centerpiece 144835
worshiper 144102
unequaled 143126
licorice 142908
spiraling 141997
fagots 141328
paleontology 139354
checkered 138735
equaled 135163
paneling 133841
epicenter 133169
skillfully 132498
labored 132375
gynecological 131922
accouterments 131110
esophagus 122673
fervor 122635
skeptics 122336
unraveling 121406
pajama 121118
millimeter 120999
rubles 119978
molder 118755
furor 118622
grueling 117504
hemophilia 115597
dishonor 113265
maneuvering 112259
skeptic 109871
molders 107203
clamor 106614
grayed 105613
enamored 105202
demeanor 104247
carburetor 103304
anesthetists 103208
flavoring 103171
unlabeled 102192
pediatrician 101669
grayish 100473
multicolored 99473
beveled 97761
dialed 95483
trialed 93908
catalyzed 93521
eons 92070
centimeter 92064
marveled 90872
levelers 90500
marshaled 89725
gynecologists 87801
anesthetist 87734
gonorrhea 87715
defenseless 87564
harboring 87518
mustaches 86663
mollusk 85858
misbehavior 85852
panelists 85008
livable 84834
medalists 84240
lackluster 80893
smoldering 80371
revelers 80313
draftsman 80264
toweling 79913
anesthesiology 79895
succor 79075
counseled 78553
moldy 76000
molt 75151
gynecologist 74881
plows 73743
candor 73456
dishonored 72863
dueling 72171
fiberboard 71746
tricolor 69546
omelets 69420
fogy 69046
humors 69020
saviors 68310
trialing 66388
remodeled 65367
mackintoshes 64182
asshole 63382
centering 63006
disheveled 63006
rigors 62907
peddler 62771
septicemia 62543
unraveled 62527
hemorrhoids 62481
equaling 62194
cesium 60967
flavorings 60752
marvelously 59013
tidbit 58804
naughts 58601
odorless 58592
cataloger 58049
specters 57879
abridgment 57411
plowman 57076
humored 56858
discolored 56460
harbored 56156
dentin 55938
quarreling 55197
leveler 54957
pedaling 54704
graying 54646
sulfides 54401
barreled 53745
louvers 53449
pediatricians 53277
unsavory 53055
penciled 52776
spirea 52675
favoritism 52431
pretenses 52426
reveling 51007
catalyze 50464
prized 50318
quarreled 49670
gibes 49492
neighborly 48250
savors 47139
goiter 47012
clamoring 46886
swiveling 46796
anesthetized 46346
reprized 45710
maneuverability 44858
molting 44463
shriveled 44113
lupines 44028
colorings 43945
anemic 43795
honorably 43669
distill 43074
splendors 43028
kindergartners 43006
tranquilizers 42607
numskull 41925
carburetors 40609
savored 40513
marveling 40479
sulfates 40177
dishonorable 39974
initialed 39632
estrogens 39413
savoring 39361
unfavorably 39229
nitroglycerin 38862
calks 38587
rivaled 38295
tidbits 38224
pedestrianized 36906
reveled 35561
flutist 35344
panelist 34572
misdemeanor 33861
catalyzes 33608
stenciling 33498
chiseled 33473
enameling 33433
prizing 33021
arbors 32837
shoveling 32100
preterit 31229
misdemeanors 31210
centerpieces 31133
disfavored 31030
balk 31004
paralyzing 30978
epaulets 30040
rivaling 29913
virtuosi 29616
woolens 29592
maneuvered 29422
behooves 29188
sulfurous 29139
aggrandized 29067
rancor 28110
assholes 27945
catalogers 27636
spiraled 27595
paralyze 27553
appall 27269
distills 27267
signaler 26697
coloreds 26581
armorer 25659
milliliters 25569
calked 25390
sepulchers 24787
hemorrhages 24626
moldering 24473
funneled 24448
savories 23472
centerfold 23328
colorfully 23296
armors 23038
victualing 22979
draftsmen 22576
tunneled 22177
checkbook 21913
cruelest 21560
paleontologists 20955
catalyzing 20826
maneuverable 20723
yodeling 20722
disfavor 20448
milliliter 19810
humorless 19690
sniveling 19669
paralyzes 19664
enrolls 19572
caftans 19490
imperiled 19443
neighborliness 18976
barreling 18585
pummeled 18441
airfoil 18291
bedeviled 18131
graveled 18124
reconnoiter 17932
coziness 17912
stenciled 17868
grayness 17298
swiveled 16252
drafty 16236
discolor 16207
shoveled 15781
sceptered 15705
hemorrhaging 15612
mitered 15512
centerfolds 15157
hemophiliacs 14880
deputizing 14879
amphitheaters 14862
relabeling 14692
parceled 14594
pedaled 14398
deputize 14388
burkas 14364
clamored 13897
pummeling 13794
willfulness 13692
impaneled 13524
funneling 13486
behooved 13452
calibers 13442
refueled 13305
dialyzed 13256
armoring 13250
balked 13034
saltpeter 13000
smolder 12995
anesthesiologist 12941
grayer 12777
enthrall 12770
accouterment 12733
`;

export const SCOWL_US_ENGLISH_ENTRIES: ReadonlyArray<readonly [string, number]> =
  SCOWL_US_ENGLISH_RAW.trim()
    .split("\n")
    .map((line) => {
      const sp = line.indexOf(" ");
      return [line.slice(0, sp), Number(line.slice(sp + 1))] as const;
    });

export const SCOWL_US_ENGLISH_SET: ReadonlySet<string> = new Set(
  SCOWL_US_ENGLISH_ENTRIES.map(([word]) => word),
);

// Curated unambiguous developer, infrastructure, AI, and casual terms that should
// never be rewritten into unrelated English words (e.g. "vite" -> "vote").
// Kept out of SymSpell edit targets so ordinary typos are not rewritten into jargon.
export const DEV_TECH_SUPPLEMENT_WORDS: ReadonlySet<string> = new Set([
  "acp",
  "afaik",
  "agentic",
  "agy",
  "ansible",
  "api",
  "ascii",
  "asdf",
  "async",
  "autocorrect",
  "autosave",
  "aws",
  "bazel",
  "bigint",
  "brotli",
  "btw",
  "caddy",
  "cdn",
  "cli",
  "clickhouse",
  "cloudflare",
  "cmake",
  "codegen",
  "codex",
  "conda",
  "config",
  "configs",
  "coreml",
  "cors",
  "cpu",
  "cron",
  "csp",
  "csrf",
  "css",
  "cuda",
  "cve",
  "ddos",
  "debounce",
  "debounced",
  "deepseek",
  "deno",
  "dev",
  "direnv",
  "dns",
  "dropdown",
  "duckdb",
  "env",
  "envs",
  "eof",
  "esbuild",
  "eslint",
  "excalidraw",
  "fastify",
  "ffmpeg",
  "fyi",
  "fzf",
  "gcp",
  "gguf",
  "gpu",
  "gradle",
  "graphql",
  "grok",
  "grpc",
  "gui",
  "haproxy",
  "hashmap",
  "heroku",
  "hetzner",
  "hmr",
  "homebrew",
  "hono",
  "html",
  "htmx",
  "huggingface",
  "idk",
  "idc",
  "imho",
  "imo",
  "ios",
  "ipados",
  "ipc",
  "jotai",
  "json",
  "jsonc",
  "jsx",
  "jwt",
  "katex",
  "keyof",
  "kimi",
  "kms",
  "kubectl",
  "kubernetes",
  "lgtm",
  "libsql",
  "linter",
  "linting",
  "llm",
  "llms",
  "llvm",
  "lmao",
  "localhost",
  "lockfile",
  "lockfiles",
  "logits",
  "lol",
  "lsp",
  "lucide",
  "macos",
  "mariadb",
  "mcp",
  "memoize",
  "memoized",
  "mlx",
  "mongodb",
  "monorepo",
  "mtls",
  "mutex",
  "mypy",
  "mysql",
  "nats",
  "navbar",
  "netlify",
  "nextjs",
  "ngl",
  "nginx",
  "nixos",
  "npm",
  "npx",
  "nullish",
  "nuxt",
  "nvm",
  "nvme",
  "oauth",
  "oidc",
  "ollama",
  "onnx",
  "orbstack",
  "otel",
  "oxfmt",
  "oxlint",
  "passwd",
  "pkill",
  "pnpm",
  "podman",
  "polyfill",
  "polyfills",
  "postcss",
  "postgres",
  "postgresql",
  "preact",
  "prefill",
  "printf",
  "prisma",
  "prosemirror",
  "protobuf",
  "pty",
  "pulumi",
  "pytest",
  "pytorch",
  "qemu",
  "qwen",
  "rabbitmq",
  "rbac",
  "readonly",
  "rebase",
  "rebased",
  "rebasing",
  "redis",
  "reflog",
  "repo",
  "repos",
  "reranker",
  "rerender",
  "rerenders",
  "ripgrep",
  "rolldown",
  "rpc",
  "rsync",
  "rustc",
  "safetensors",
  "saml",
  "sandboxed",
  "sbom",
  "scrollbar",
  "scss",
  "sdk",
  "semver",
  "shadcn",
  "sinon",
  "sourcemap",
  "sourcemaps",
  "spdx",
  "sql",
  "sqlite",
  "ssd",
  "ssg",
  "sshcode",
  "ssr",
  "stderr",
  "stdin",
  "stdout",
  "struct",
  "structs",
  "subagents",
  "supabase",
  "sveltekit",
  "swiftui",
  "systemd",
  "tailscale",
  "tanstack",
  "tbh",
  "textarea",
  "tiptap",
  "tls",
  "tmux",
  "tokenizer",
  "toml",
  "tooltip",
  "tooltips",
  "traefik",
  "transpile",
  "transpiled",
  "trie",
  "trpc",
  "tsc",
  "tsgo",
  "tsx",
  "tty",
  "typecheck",
  "typechecked",
  "typechecking",
  "typeof",
  "unmerged",
  "unpushed",
  "unstaged",
  "untracked",
  "upsert",
  "upserts",
  "valibot",
  "venv",
  "vercel",
  "viewport",
  "vite",
  "vitest",
  "vllm",
  "vpc",
  "vpn",
  "vram",
  "waf",
  "wasm",
  "webgpu",
  "webhook",
  "webhooks",
  "webkit",
  "webpack",
  "websocket",
  "websockets",
  "wget",
  "wireguard",
  "worktree",
  "worktrees",
  "wsl",
  "xcode",
  "xss",
  "yaml",
  "zod",
  "zsh",
  "zstd",
  "zustand",
]);

// High-frequency unambiguous developer/AI terms that are also safe correction targets
// when the user makes a typo (e.g. "copdex" -> "codex", "gdok" -> "grok").
export const COMMON_TECH_TARGET_ENTRIES: ReadonlyArray<readonly [string, number]> = [
  ["claude", 25_000_000],
  ["codex", 25_000_000],
  ["config", 35_000_000],
  ["configs", 15_000_000],
  ["github", 50_000_000],
  ["grok", 25_000_000],
  ["iphone", 45_000_000],
  ["localhost", 25_000_000],
  ["macos", 25_000_000],
  ["pnpm", 15_000_000],
  ["repo", 30_000_000],
  ["repos", 18_000_000],
  ["sqlite", 20_000_000],
  ["sshcode", 15_000_000],
  ["subagent", 15_000_000],
  ["subagents", 15_000_000],
  ["tailscale", 20_000_000],
  ["tmux", 15_000_000],
  ["vite", 20_000_000],
  ["webgpu", 15_000_000],
  ["worktree", 15_000_000],
  ["worktrees", 15_000_000],
];

/**
 * Words the English list has because the web uses them, but that German, French, Spanish, Dutch,
 * Italian, Portuguese, Swedish or Polish use at least twenty times as often as English does. One
 * of them near a word says nothing about the language of the text.
 */
export const SHARED_WITH_OTHER_LANGUAGES: ReadonlySet<string> = new Set(
  (
    "al ale att aus auto aux barn ben bent bin bis bon bra casa che chi chose co com comment " +
    "como con dan dat de del dell della dem den der die dig din dir doe dom dos dove encore " +
    "era est fare favor grand han hans hat hay heel hon la las lat les lite los mag mai male " +
    "mann maria marie mas med mia min mon nam non nos och ont pan par para pas per plus pod " +
    "pour que sam sans sem ser sig sin solo som soy sta sur tag tan tempo ter till ton tot " +
    "una van var vet"
  ).split(" "),
);
