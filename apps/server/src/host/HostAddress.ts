import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

/** Where an externally managed `xcode-host` listens (`XCODEAPP_HELPER_URL`). */
export interface HostAddress {
  readonly url: string;
  /** What `net.connect({ path })` takes: a socket path or `\\.\pipe\<name>`. */
  readonly path: string;
  readonly kind: "unix" | "pipe";
}

const UNIX_PREFIX = "ws+unix://";
const PIPE_PREFIX = "ws+pipe://./pipe/";

/** Mirrors `Address::parse` in native/xcode-host/src/transport.rs. */
export function parseHostAddress(url: string): HostAddress | string {
  if (url.startsWith(UNIX_PREFIX)) {
    const path = url.slice(UNIX_PREFIX.length);
    if (!path.startsWith("/")) return `${url}: the socket path must be absolute`;
    if (path.includes(":")) return `${url}: the socket path cannot contain ':'`;
    return { url, path, kind: "unix" };
  }
  if (url.startsWith(PIPE_PREFIX)) {
    const name = url.slice(PIPE_PREFIX.length);
    if (name.length === 0 || /[/\\:]/.test(name)) return `${url}: invalid pipe name`;
    return { url, path: `\\\\.\\pipe\\${name}`, kind: "pipe" };
  }
  return `${url}: expected ws+unix:///absolute/path.sock or ws+pipe://./pipe/<name>`;
}

/** The socket folder must exist and be changeable only by this user, as the helper requires. */
export const checkHostAddress = Effect.fn("host.checkHostAddress")(function* (
  address: HostAddress,
  platform: NodeJS.Platform,
  uid: number | undefined,
) {
  if (address.kind === "pipe") {
    return platform === "win32"
      ? undefined
      : `${address.url}: named pipes are only available on Windows`;
  }
  if (platform === "win32") return `${address.url}: use a ws+pipe:// address on Windows`;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = path.dirname(address.path);
  const info = yield* fileSystem.stat(folder).pipe(Effect.option);
  if (Option.isNone(info) || info.value.type !== "Directory") {
    return `${address.url}: the folder ${folder} does not exist`;
  }
  const owner = Option.getOrUndefined(info.value.uid);
  if (uid !== undefined && owner !== uid) {
    return `${address.url}: the folder ${folder} is not owned by this user`;
  }
  if ((info.value.mode & 0o022) !== 0) {
    return `${address.url}: the folder ${folder} is writable by other users`;
  }
  return undefined;
});
