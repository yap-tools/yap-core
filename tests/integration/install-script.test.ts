/**
 * scripts/install.sh, run the way it is used (piped into a shell) against stub
 * `uname`, `node` and `npm` in a temp HOME. PATH holds only the stubs and the
 * few tools they call, so nothing on the machine running the tests is found.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = readFileSync(resolve(import.meta.dirname, "../../scripts/install.sh"), "utf8");
const RELEASES = "https://github.com/yap-tools/yap-core/releases";
const LATEST = `${RELEASES}/latest/download/yap-cli.tgz`;

// `npm prefix -g` answers $STUB_PREFIX; `npm install` records its arguments and
// leaves a `yap` in the prefix it was told to use.
const NPM_STUB = `#!/bin/sh
if [ "$1" = prefix ]; then echo "$STUB_PREFIX"; exit 0; fi
echo "$*" >> "$STUB_LOG"
[ -z "\${STUB_NPM_FAILS:-}" ] || { echo "npm error 404" >&2; exit 1; }
echo "added 1 package in 1s"
prefix=$STUB_PREFIX
while [ $# -gt 0 ]; do
  if [ "$1" = --prefix ]; then prefix=$2; fi
  shift
done
mkdir -p "$prefix/bin"
printf '#!/bin/sh\\necho 9.8.7\\n' > "$prefix/bin/yap"
chmod +x "$prefix/bin/yap"
if [ -z "\${STUB_NO_PACKAGE:-}" ]; then
  mkdir -p "$prefix/lib/node_modules/yap-cli/dist"
  echo '{"commit":"abc1234"}' > "$prefix/lib/node_modules/yap-cli/dist/build-info.json"
fi
`;

const isRoot = process.getuid?.() === 0;

describe.skipIf(process.platform === "win32")("scripts/install.sh", () => {
  let root: string;
  let home: string;
  let stubs: string;
  let prefix: string;
  let log: string;

  function stub(name: string, body: string): void {
    writeFileSync(join(stubs, name), body, { mode: 0o755 });
  }

  const node = (version: string) => stub("node", `#!/bin/sh\necho ${version}\n`);
  /** A node that answers --version as 22 and runs anything else with the real node. */
  const realNode = () =>
    stub("node", `#!/bin/sh\nif [ "$1" = --version ]; then echo v22.11.0; else exec "${process.execPath}" "$@"; fi\n`);
  const recorded = () =>
    JSON.parse(readFileSync(join(prefix, "lib", "node_modules", "yap-cli", "dist", "build-info.json"), "utf8"));
  const system = (name: string) => stub("uname", `#!/bin/sh\necho ${name}\n`);

  function install(env: Record<string, string> = {}, opts: { shell?: string; script?: string } = {}) {
    const res = spawnSync(opts.shell ?? "/bin/sh", [], {
      input: opts.script ?? SCRIPT,
      cwd: root,
      encoding: "utf8",
      env: {
        HOME: home,
        PATH: `${stubs}:${join(root, "tools")}`,
        SHELL: "/bin/bash",
        STUB_PREFIX: prefix,
        STUB_LOG: log,
        ...env,
      },
    });
    const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
    return { code: res.status, stdout: res.stdout, stderr: res.stderr, calls };
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "yap-install-sh-"));
    home = join(root, "home");
    stubs = join(root, "stubs");
    prefix = join(root, "global");
    log = join(root, "npm.log");
    for (const dir of [home, stubs, prefix, join(root, "tools")]) mkdirSync(dir);
    for (const tool of ["mkdir", "chmod", "sed"]) symlinkSync(`/bin/${tool}`, join(root, "tools", tool));
    system("Linux");
    node("v22.11.0");
    stub("npm", NPM_STUB);
  });

  afterEach(() => {
    chmodSync(prefix, 0o755);
    rmSync(root, { recursive: true, force: true });
  });

  it("parses as POSIX sh", () => {
    const res = spawnSync("/bin/sh", ["-n"], { input: SCRIPT, encoding: "utf8" });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
  });

  it("runs nothing when the download is cut off anywhere", () => {
    const lines = SCRIPT.trimEnd().split("\n");
    for (let n = 1; n < lines.length; n++) {
      const res = install({}, { script: lines.slice(0, n).join("\n") });
      expect(res.calls, `cut after line ${n}`).toEqual([]);
      expect(res.stdout, `cut after line ${n}`).toBe("");
    }
  });

  it.each(["Linux", "Darwin"])("installs the latest release into a writable global prefix (%s)", (os) => {
    system(os);
    const res = install({ PATH: `${stubs}:${join(root, "tools")}:${prefix}/bin` });
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
    expect(res.calls).toHaveLength(1);
    expect(res.calls[0]).toMatch(/^install -g /);
    expect(res.calls[0]).toContain(LATEST);
    expect(res.calls[0]).not.toContain("--prefix");
    expect(res.stdout).toContain("9.8.7");
    expect(res.stdout).toContain("yap create my-yap");
    expect(res.stdout).not.toContain("export PATH");
    expect(res.stdout).not.toContain("added 1 package");
    expect(res.stdout).not.toContain("\u001b");
  });

  it("works piped into bash", () => {
    const res = install({}, { shell: "/bin/bash" });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("yap create my-yap");
  });

  it("stops on any other system with the manual command", () => {
    system("MINGW64_NT-10.0");
    const res = install();
    expect(res.code).toBe(1);
    expect(res.stderr.trim().split("\n")).toHaveLength(1);
    expect(res.stderr).toContain(`npm install -g ${LATEST}`);
    expect(res.calls).toEqual([]);
  });

  it("stops and says how to get Node 22 when there is no node", () => {
    rmSync(join(stubs, "node"));
    const res = install();
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Node 22");
    expect(res.stderr).toContain("https://nodejs.org");
    expect(res.stderr).toContain("nvm");
    expect(res.stderr).toContain("NodeSource");
    expect(res.calls).toEqual([]);
  });

  it("offers Homebrew on macOS", () => {
    system("Darwin");
    rmSync(join(stubs, "node"));
    expect(install().stderr).toContain("brew install node@22");
  });

  it.each(["v20.19.0", "v8.17.0", "garbage"])("refuses node %s", (version) => {
    node(version);
    const res = install();
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(version);
    expect(res.calls).toEqual([]);
  });

  it("accepts a newer major", () => {
    node("v24.1.0");
    expect(install().code).toBe(0);
  });

  it("stops when npm is missing", () => {
    rmSync(join(stubs, "npm"));
    const res = install();
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("npm");
  });

  it("pins a tag with YAP_VERSION", () => {
    const res = install({ YAP_VERSION: "v0.10.0" });
    expect(res.code).toBe(0);
    expect(res.calls[0]).toContain(`${RELEASES}/download/v0.10.0/yap-cli.tgz`);
  });

  it("reads a bare version number as its tag", () => {
    const res = install({ YAP_VERSION: "0.10.0" });
    expect(res.calls[0]).toContain(`${RELEASES}/download/v0.10.0/yap-cli.tgz`);
  });

  it.each(['v1.0.0"x', "v1 0", ""])("refuses YAP_VERSION=%j before installing anything", (version) => {
    const res = install({ YAP_VERSION: version });
    if (version === "") return expect(res.code).toBe(0); // unset: the latest release
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("release tag");
    expect(res.calls).toEqual([]);
  });

  it("installs the edge build of main with YAP_REF=main", () => {
    const res = install({ YAP_REF: "main" });
    expect(res.code).toBe(0);
    expect(res.calls[0]).toContain(`${RELEASES}/download/edge/yap-cli.tgz`);
  });

  it("refuses any other YAP_REF, and YAP_REF with YAP_VERSION", () => {
    const other = install({ YAP_REF: "feature-x" });
    expect(other.code).toBe(1);
    expect(other.stderr).toContain("only main has a rolling build");
    expect(other.calls).toEqual([]);
    const both = install({ YAP_REF: "main", YAP_VERSION: "v0.10.0" });
    expect(both.code).toBe(1);
    expect(both.stderr).toContain("not both");
    expect(both.calls).toEqual([]);
  });

  it.each([
    [{}, { kind: "release" }],
    [{ YAP_VERSION: "v0.10.0" }, { kind: "release", version: "v0.10.0" }],
    [{ YAP_VERSION: "0.10.0" }, { kind: "release", version: "v0.10.0" }],
    [{ YAP_REF: "main" }, { kind: "edge" }],
  ])("records what %o tracks in the installed build info, keeping its commit", (env, source) => {
    realNode();
    const res = install(env);
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
    expect(recorded()).toEqual({ commit: "abc1234", source });
  });

  it("fails a pinned install whose pin cannot be recorded", () => {
    realNode();
    const res = install({ YAP_VERSION: "v0.10.0", STUB_NO_PACKAGE: "1" });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("could not record");
  });

  describe.skipIf(isRoot)("with a global prefix the user cannot write", () => {
    it("installs into ~/.local and prints the PATH line", () => {
      chmodSync(prefix, 0o555);
      const res = install();
      expect(res.stderr).toBe("");
      expect(res.code).toBe(0);
      expect(res.calls[0]).toContain(`--prefix ${home}/.local`);
      expect(res.stdout).toContain('export PATH="$HOME/.local/bin:$PATH"');
      expect(res.stdout).toContain("~/.bashrc");
      expect(res.stdout).toContain("9.8.7");
      expect(existsSync(join(home, ".bashrc"))).toBe(false);
    });

    it("prints no PATH line when ~/.local/bin is already on PATH", () => {
      chmodSync(prefix, 0o555);
      const res = install({ PATH: `${stubs}:${join(root, "tools")}:${home}/.local/bin` });
      expect(res.code).toBe(0);
      expect(res.stdout).not.toContain("export PATH");
    });

    it("looks at lib/node_modules, where npm writes", () => {
      mkdirSync(join(prefix, "lib", "node_modules"), { recursive: true });
      chmodSync(join(prefix, "lib", "node_modules"), 0o555);
      const res = install();
      chmodSync(join(prefix, "lib", "node_modules"), 0o755);
      expect(res.calls[0]).toContain(`--prefix ${home}/.local`);
    });

    it("treats a directory it cannot enter as not writable", () => {
      mkdirSync(join(prefix, "bin"), { mode: 0o666 });
      const res = install();
      chmodSync(join(prefix, "bin"), 0o755);
      expect(res.calls[0]).toContain(`--prefix ${home}/.local`);
    });

    it.each([
      ["Linux", "/usr/bin/zsh", "~/.zshrc", 'export PATH="$HOME/.local/bin:$PATH"'],
      ["Darwin", "/bin/bash", "~/.bash_profile", 'export PATH="$HOME/.local/bin:$PATH"'],
      ["Linux", "/usr/bin/fish", "~/.config/fish/config.fish", 'fish_add_path "$HOME/.local/bin"'],
      ["Linux", "/bin/dash", "~/.profile", 'export PATH="$HOME/.local/bin:$PATH"'],
    ])("names the profile for %s %s", (os, shell, profile, line) => {
      system(os);
      chmodSync(prefix, 0o555);
      const res = install({ SHELL: shell });
      expect(res.stdout).toContain(profile);
      expect(res.stdout).toContain(line);
    });
  });

  it("installs where YAP_INSTALL_PREFIX says, relative paths included", () => {
    const res = install({ YAP_INSTALL_PREFIX: "tools-here/" });
    expect(res.code).toBe(0);
    expect(res.calls[0]).toMatch(new RegExp(`--prefix \\S*${root.split("/").pop()}/tools-here `));
    expect(res.stdout).toMatch(/export PATH="\S+\/tools-here\/bin:\$PATH"/);
  });

  it("prints a PATH line that a shell reads back literally", () => {
    const res = install({ YAP_INSTALL_PREFIX: `${root}/a $(x) \`y\` "z"` });
    expect(res.code).toBe(0);
    const line = res.stdout.split("\n").find((l) => l.startsWith("  export PATH="))!;
    const read = spawnSync("/bin/sh", ["-c", `PATH=/nowhere; ${line}; printf %s "$PATH"`], { encoding: "utf8" });
    expect(read.stdout).toBe(`${root}/a $(x) \`y\` "z"/bin:/nowhere`);
  });

  it("keeps a macOS bash user on the ~/.profile they already have", () => {
    system("Darwin");
    writeFileSync(join(home, ".profile"), "");
    const res = install({ YAP_INSTALL_PREFIX: join(home, "tools") });
    expect(res.stdout).toContain("Add this line to ~/.profile,");
    expect(res.stdout).toContain('export PATH="$HOME/tools/bin:$PATH"');
  });

  it("says when another yap on PATH comes first", () => {
    const other = join(root, "other");
    mkdirSync(other);
    writeFileSync(join(other, "yap"), "#!/bin/sh\necho 0.0.1\n", { mode: 0o755 });
    const res = install({ PATH: `${stubs}:${join(root, "tools")}:${other}:${prefix}/bin` });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(`${other}/yap`);
    expect(res.stdout).toContain("9.8.7");
  });

  it("fails when npm does", () => {
    const res = install({ STUB_NPM_FAILS: "1" });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("npm error 404");
    expect(res.stdout).not.toContain("yap create");
  });
});
