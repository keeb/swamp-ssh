// SSH helpers shared across extension models.
//
// Transport styles are selected via `connection.via`:
//   - "key"           plain ssh/scp using local agent + ~/.ssh keys (default)
//   - "tailscale"     `tailscale ssh` for exec/wait; piped `cat >` for upload
//   - "bastion"       ssh/scp with `-J user@bastion`
//   - "proxy-command" ssh/scp with `-o ProxyCommand=<cmd>` (e.g. AWS SSM)

export type SshVia = "key" | "tailscale" | "bastion" | "proxy-command";

export interface SshConnection {
  host: string;
  user: string;
  via?: SshVia;
  bastion?: string;
  proxyCommand?: string;
}

export interface SshInvocation {
  bin: string;
  args: string[];
}

export interface SshExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Options for a directory sync (`rsync`). */
export interface SyncOptions {
  /** rsync `--exclude` patterns, relative to the source dir. */
  excludes?: string[];
  /** Delete remote files that are gone locally (excluded paths are kept). */
  delete?: boolean;
}

// Deno is available at runtime in the swamp model host. Declared here so the
// type checker doesn't need --unstable for the namespace.
// deno-lint-ignore no-explicit-any
declare const Deno: any;

const STANDARD_SSH_OPTS: string[] = [
  "-o",
  "StrictHostKeyChecking=no",
  "-o",
  "UserKnownHostsFile=/dev/null",
  "-o",
  "ConnectTimeout=10",
];

export function isValidSshHost(host: unknown): boolean {
  if (!host) return false;
  if (typeof host !== "string") return false;
  if (host === "null" || host === "undefined") return false;
  return true;
}

export function transportOpts(connection: SshConnection): string[] {
  const via = connection.via ?? "key";
  const opts = [...STANDARD_SSH_OPTS];
  if (via === "bastion") {
    if (!connection.bastion) {
      throw new Error("via=bastion requires `bastion` (e.g. user@jump-host)");
    }
    opts.push("-J", connection.bastion);
  } else if (via === "proxy-command") {
    if (!connection.proxyCommand) {
      throw new Error("via=proxy-command requires `proxyCommand`");
    }
    opts.push("-o", `ProxyCommand=${connection.proxyCommand}`);
  }
  return opts;
}

/** Build the binary + argv that would be spawned for an exec call. Pure. */
export function buildExecInvocation(
  connection: SshConnection,
  command: string,
): SshInvocation {
  const via = connection.via ?? "key";
  const target = `${connection.user}@${connection.host}`;
  if (via === "tailscale") {
    return { bin: "tailscale", args: ["ssh", target, command] };
  }
  return {
    bin: "ssh",
    args: [...transportOpts(connection), target, command],
  };
}

/** Build the binary + argv that would be spawned for an upload. Pure. */
export function buildUploadInvocation(
  connection: SshConnection,
  source: string,
  dest: string,
): SshInvocation {
  const via = connection.via ?? "key";
  const target = `${connection.user}@${connection.host}`;
  if (via === "tailscale") {
    return {
      bin: "tailscale",
      args: ["ssh", target, `cat > ${shellQuote(dest)}`],
    };
  }
  return {
    bin: "scp",
    args: [...transportOpts(connection), source, `${target}:${dest}`],
  };
}

/**
 * Build the binary + argv for syncing a local directory's contents into a
 * remote directory with rsync over the connection's ssh transport. Pure.
 */
export function buildSyncInvocation(
  connection: SshConnection,
  source: string,
  dest: string,
  opts: SyncOptions = {},
): SshInvocation {
  if ((connection.via ?? "key") === "tailscale") {
    throw new Error(
      "syncDir needs an ssh transport (key, bastion, proxy-command); via=tailscale has no rsync channel",
    );
  }
  // rsync splits -e on whitespace but honours quotes, so quote any option
  // (e.g. a ProxyCommand) that contains spaces.
  const rsh = ["ssh", ...transportOpts(connection)]
    .map((a) => /[\s'"]/.test(a) ? shellQuote(a) : a)
    .join(" ");
  return {
    bin: "rsync",
    args: [
      "-az",
      ...(opts.delete ? ["--delete"] : []),
      "-e",
      rsh,
      ...(opts.excludes ?? []).flatMap((e) => ["--exclude", e]),
      `${source.replace(/\/+$/, "")}/`,
      `${connection.user}@${connection.host}:${dest.replace(/\/+$/, "")}/`,
    ],
  };
}

/**
 * Remote shell command that atomically writes stdin to `dest` with `mode`
 * (parent dir created; temp file is private until the final chmod+mv). Pure.
 */
export function buildWriteFileCommand(dest: string, mode: string): string {
  if (!/^[0-7]{3,4}$/.test(mode)) throw new Error(`invalid file mode: ${mode}`);
  const tmp = `${dest}.tmp-write`;
  return [
    `mkdir -p ${shellQuote(remoteDirname(dest))}`,
    `(umask 077 && cat > ${shellQuote(tmp)})`,
    `chmod ${mode} ${shellQuote(tmp)}`,
    `mv -f ${shellQuote(tmp)} ${shellQuote(dest)}`,
  ].join(" && ");
}

/** Parent directory of a remote POSIX path. Pure. */
export function remoteDirname(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const i = trimmed.lastIndexOf("/");
  if (i < 0) return ".";
  return i === 0 ? "/" : trimmed.slice(0, i);
}

async function run(
  bin: string,
  args: string[],
  stdin?: string,
): Promise<SshExecResult> {
  const cmd = new Deno.Command(bin, {
    args,
    stdin: stdin === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  });
  let result;
  if (stdin === undefined) {
    result = await cmd.output();
  } else {
    const child = cmd.spawn();
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(stdin));
    await writer.close();
    result = await child.output();
  }
  return {
    code: result.code,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

/** Run a remote command; never throws on a non-zero exit. `stdin` is piped. */
export function sshExecRaw(
  connection: SshConnection,
  command: string,
  stdin?: string,
): Promise<SshExecResult> {
  const { bin, args } = buildExecInvocation(connection, command);
  return run(bin, args, stdin);
}

/** Run a remote command; throws on a non-zero exit. `stdin` is piped. */
export async function sshExec(
  connection: SshConnection,
  command: string,
  stdin?: string,
): Promise<SshExecResult> {
  const result = await sshExecRaw(connection, command, stdin);
  if (result.code !== 0) {
    throw new Error(
      `SSH command failed (exit ${result.code}): ${result.stderr.slice(-500)}`,
    );
  }
  return result;
}

/** Sync a local directory's contents into a remote directory (rsync). */
export async function sshSync(
  connection: SshConnection,
  source: string,
  dest: string,
  opts: SyncOptions = {},
): Promise<string> {
  await sshExec(connection, `mkdir -p ${shellQuote(dest)}`);
  const { bin, args } = buildSyncInvocation(connection, source, dest, opts);
  const result = await run(bin, ["--stats", ...args]);
  if (result.code !== 0) {
    throw new Error(`rsync ${source} failed: ${result.stderr.slice(-500)}`);
  }
  return result.stdout;
}

/** Write `content` to a remote file over stdin — never via argv. */
export async function sshWriteFile(
  connection: SshConnection,
  dest: string,
  content: string,
  mode = "0600",
): Promise<void> {
  await sshExec(connection, buildWriteFileCommand(dest, mode), content);
}

/** Copy a local file to the remote host; the parent dir is created. */
export async function sshUpload(
  connection: SshConnection,
  source: string,
  dest: string,
): Promise<void> {
  await sshExec(connection, `mkdir -p ${shellQuote(remoteDirname(dest))}`);
  const { bin, args } = buildUploadInvocation(connection, source, dest);

  if ((connection.via ?? "key") === "tailscale") {
    // tailscale ssh has no scp counterpart — stream the file over stdin into
    // a remote `cat > dest`. Works for any reasonable size; not the right
    // tool for very large files (no resume, no progress).
    const file = await Deno.open(source, { read: true });
    try {
      const proc = new Deno.Command(bin, {
        args,
        stdin: "piped",
        stdout: "piped",
        stderr: "piped",
      }).spawn();
      await file.readable.pipeTo(proc.stdin);
      const result = await proc.output();
      if (result.code !== 0) {
        const err = new TextDecoder().decode(result.stderr);
        throw new Error(`tailscale upload failed: ${err}`);
      }
      return;
    } finally {
      try {
        file.close();
      } catch (_) { /* already closed by pipeTo */ }
    }
  }

  const result = await run(bin, args);
  if (result.code !== 0) throw new Error(`scp failed: ${result.stderr}`);
}

export async function waitForSsh(
  connection: SshConnection,
  timeoutSeconds = 60,
  pollInterval = 3,
): Promise<boolean> {
  const deadline = Date.now() + (timeoutSeconds * 1000);

  while (Date.now() < deadline) {
    const result = await sshExecRaw(connection, "echo ready");
    if (result.code === 0 && result.stdout.trim() === "ready") {
      return true;
    }
    await new Promise((r) => setTimeout(r, pollInterval * 1000));
  }

  return false;
}

/** POSIX single-quote a string for a remote shell. */
export function shellQuote(s: string): string {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}
